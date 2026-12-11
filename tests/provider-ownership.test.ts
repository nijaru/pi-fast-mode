import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream, InMemoryCredentialStore,
	type AssistantMessage, type Model, type Provider, type StreamOptions,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionFactory, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import piFastMode, { STATUS_KEY } from "../extensions/index.ts";
import { CONFIG_BASENAME, writeConfig, type ConfigFile } from "../extensions/config.ts";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const model: Model<"openai-codex-responses"> = {
	id: "gpt-6-luna", name: "Luna", api: "openai-codex-responses", provider: "openai-codex",
	baseUrl: CODEX_BASE_URL, input: ["text"], reasoning: true,
	contextWindow: 272_000, maxTokens: 32_000,
	cost: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
};
const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };
const cleanups: Array<() => void> = [];
const fixtureSessionIds = new WeakMap<ModelRuntime, string>();
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function response(text: string) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant", content: [{ type: "text", text }], api: model.api,
		provider: model.provider, model: model.id, stopReason: "stop", timestamp: 0,
		usage: {
			input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_500_000,
			cost: { input: 7, output: 10, cacheRead: 0, cacheWrite: 0, total: 17 },
		},
	};
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
	return stream;
}

async function fixture(
	factories: ExtensionFactory[], config: boolean | ConfigFile = false,
	setup?: (runtime: ModelRuntime) => void, selectedModel: Model<"openai-codex-responses" | "openai-responses"> = model,
	sharedRuntime?: ModelRuntime,
) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-fast-ownership-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	writeConfig(join(cwd, ".pi", "extensions", CONFIG_BASENAME), {
		persistState: false, ...(typeof config === "boolean" ? { active: config } : config),
	});
	const credentials = new InMemoryCredentialStore();
	const token = `e30.${Buffer.from(JSON.stringify({
		"https://api.openai.com/auth": { chatgpt_account_id: "test" },
	})).toString("base64url")}.sig`;
	await credentials.modify(selectedModel.provider, async () => ({
		type: "oauth", access: token, refresh: "test", expires: Date.now() + 3_600_000,
	}));
	const runtime = sharedRuntime ?? await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	setup?.(runtime);
	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", transport: "sse" }, { projectTrusted: true });
	const loader = new DefaultResourceLoader({
		cwd, agentDir: join(cwd, "agent"), settingsManager, extensionFactories: factories,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await loader.reload();
	expect(loader.getExtensions().errors).toEqual([]);
	const { session } = await createAgentSession({
		cwd, agentDir: join(cwd, "agent"), resourceLoader: loader, modelRuntime: runtime,
		model: selectedModel, settingsManager, sessionManager: SessionManager.inMemory(cwd), noTools: "all",
	});
	cleanups.push(() => session.dispose());
	const statuses = new Map<string, string | undefined>();
	const notices: string[] = [];
	const errors: unknown[] = [];
	await session.bindExtensions({
		uiContext: {
			setStatus: (key: string, value: string | undefined) => { statuses.set(key, value); },
			notify: (message: string) => { notices.push(message); },
		} as ExtensionUIContext,
		onError: error => { errors.push(error); },
	});
	fixtureSessionIds.set(runtime, session.sessionId);
	return { session, runtime, credentials, registry: new ModelRegistry(runtime), statuses, notices, errors };
}

/** A native owner with receiver-sensitive methods and header-only auth. */
function nativeProvider() {
	const catalog = [model];
	const calls: StreamOptions[] = [];
	const owner: Provider = {
		id: model.provider,
		get name() { return `Native ${this.getModels().length}`; },
		auth: { apiKey: {
			name: "Workload identity",
			login: async () => ({ type: "api_key", key: "unused" }),
			check: async () => ({ type: "api_key", source: "workload identity" }),
			resolve: async () => ({
				auth: { headers: { Authorization: "workload" }, baseUrl: "https://native.invalid" },
				env: { NATIVE_ENV: "preserved" }, source: "workload identity",
			}),
		}, oauth: {
			name: "Native OAuth",
			login: async () => ({ type: "oauth", access: "unused", refresh: "unused", expires: Infinity }),
			refresh: async credential => credential,
			toAuth: async () => ({ headers: { Authorization: "workload" }, baseUrl: "https://native.invalid" }),
		} },
		getModels() { expect(this).toBe(owner); return catalog; },
		getAllModels() { expect(this).toBe(owner); return catalog; },
		refreshModels: async function () { expect(this).toBe(owner); },
		filterModels: function (models) { expect(this).toBe(owner); return models; },
		stream: function (request, _context, options) {
			expect(this).toBe(owner);
			expect(request.baseUrl).toBe("https://native.invalid");
			calls.push(options ?? {});
			return response("native full");
		},
		streamSimple: function (_model, _context, options) {
			expect(this).toBe(owner);
			calls.push(options ?? {});
			return response("native simple");
		},
		fetchDeferred: function () { expect(this).toBe(owner); return response("deferred"); },
		cancelDeferred: async function () { expect(this).toBe(owner); },
	};
	return { owner, catalog, calls };
}

/** The real stock API serializes requests; only the HTTP boundary is replaced. */
async function stockRequest(runtime: ModelRuntime, full = false, requestModel: Model<"openai-codex-responses" | "openai-responses"> = model, overrides: StreamOptions = {}, reportedTier?: string) {
	let body: Record<string, unknown> | undefined;
	let headers = new Headers();
	let url: string | undefined;
	const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
		url = input instanceof Request ? input.url : String(input);
		headers = new Headers(init?.headers);
		return new Response(`data: ${JSON.stringify({
			type: "response.completed", response: {
				id: "resp_test", status: "completed", output: [], service_tier: reportedTier ?? body?.service_tier ?? "default",
				usage: { input_tokens: 1_000_000, output_tokens: 500_000, total_tokens: 1_500_000 },
			},
		})}\n\n`, { headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof globalThis.fetch;
	const options = {
		fetch, transport: "sse" as const, sessionId: fixtureSessionIds.get(runtime),
		...(full ? { reasoningEffort: "high" as const } : { reasoning: "high" as const }),
		onPayload(payload: unknown) { body = payload as Record<string, unknown>; },
		...overrides,
	};
	const stream = full ? runtime.stream(requestModel, context, options) : runtime.streamSimple(requestModel, context, options);
	const result = await stream.result();
	expect(result.errorMessage).toBeUndefined();
	expect(result.stopReason).toBe("stop");
	return { body, headers, result, url };
}

describe("ModelRuntime provider ownership", () => {
	test.each([false, true])("shared runtime isolates session policy and releases only the final lease (first disposed=%s)", async disposeFirst => {
		const a = await fixture([piFastMode], true);
		const stream = a.registry.getRegisteredProviderConfig(model.provider)?.streamSimple;
		const b = await fixture([piFastMode], false, undefined, model, a.runtime);
		expect(stream).toBeDefined();
		expect(b.registry.getRegisteredProviderConfig(model.provider)?.streamSimple).toBe(stream);
		const request = (sessionId?: string) => stockRequest(a.runtime, false, model, { sessionId });
		const priority = async (sessionId?: string) => (await request(sessionId)).body?.service_tier;
		expect(await priority(a.session.sessionId)).toBe("priority");
		expect(await priority(b.session.sessionId)).toBeUndefined();
		expect(await priority()).toBeUndefined();
		await b.session.prompt("/fast on");
		expect(await priority(b.session.sessionId)).toBe("priority");
		const [disposed, remaining] = disposeFirst ? [a, b] : [b, a];
		disposed.session.dispose();
		expect(await priority(disposed.session.sessionId)).toBeUndefined();
		expect(await priority(remaining.session.sessionId)).toBe("priority");
		remaining.session.dispose();
		expect(a.registry.getRegisteredProviderConfig(model.provider)).toBeUndefined();
		expect([...a.errors, ...b.errors]).toEqual([]);
	});

	test.each(["existing", "before", "after"])("preserves a native owner (%s registration), even while /fast is off", async order => {
		const native = nativeProvider();
		const register: ExtensionFactory = pi => { pi.registerProvider(native.owner); };
		const f = await fixture(
			order === "existing" ? [piFastMode] : order === "before" ? [register, piFastMode] : [piFastMode, register],
			false,
			order === "existing" ? runtime => { runtime.registerNativeProvider(native.owner); } : undefined,
		);
		expect(f.runtime.getRegisteredNativeProvider(model.provider)).toBe(native.owner);
		expect(f.runtime.getProvider(model.provider)).toBe(native.owner);
		await f.credentials.delete(model.provider);
		expect((await f.runtime.stream(model, context).result()).content).toEqual([{ type: "text", text: "native full" }]);
		expect((await f.runtime.streamSimple(model, context).result()).usage.cost.total).toBe(17);
		expect(native.calls[0]?.headers).toEqual({ Authorization: "workload" });
		expect(native.calls[0]?.env).toEqual({ NATIVE_ENV: "preserved" });
		await f.session.prompt("/fast on");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		expect(f.runtime.getRegisteredNativeProvider(model.provider)).toBe(native.owner);
		native.catalog.push({ ...model, id: "dynamic" });
		await f.runtime.refresh({ allowNetwork: false, providers: [model.provider] });
		expect(f.runtime.getModel(model.provider, "dynamic")?.id).toBe("dynamic");
		const handle = { provider: model.provider, modelId: model.id, api: model.api, id: "test" };
		expect((await f.runtime.fetchDeferred(model, handle)).content).toEqual([{ type: "text", text: "deferred" }]);
		await f.runtime.cancelDeferred(model, handle);
		f.session.dispose();
		expect(f.runtime.getRegisteredNativeProvider(model.provider)).toBe(native.owner);
		expect(f.errors).toEqual([]);
	});

	test.each(["before", "after"])("does not replace a legacy stream registered %s loading", async order => {
		const streamSimple = () => response("legacy");
		const register: ExtensionFactory = pi => {
			pi.registerProvider(model.provider, { api: model.api, apiKey: "legacy-key", streamSimple });
		};
		const f = await fixture(order === "before" ? [register, piFastMode] : [piFastMode, register]);
		expect(f.registry.getRegisteredProviderConfig(model.provider)?.streamSimple).toBe(streamSimple);
		expect((await f.runtime.stream(model, context).result()).usage.cost.total).toBe(17);
		expect((await f.runtime.streamSimple(model, context).result()).content).toEqual([{ type: "text", text: "legacy" }]);
		await f.session.prompt("/fast on");
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.errors).toEqual([]);
	});

	test("standard Codex tiers/prices both entry points only while on and restores on SDK dispose", async () => {
		const f = await fixture([piFastMode]);
		const initial = await stockRequest(f.runtime, true);
		expect(initial.body?.service_tier).toBeUndefined();
		expect(initial.result.usage.cost.total).toBeCloseTo(0.8);
		await f.session.prompt("/fast on");
		for (const full of [false, true]) {
			const { body, result } = await stockRequest(f.runtime, full);
			expect(body?.service_tier).toBe("priority");
			if (full) expect(body?.reasoning).toEqual({ effort: "high", summary: "auto" });
			expect(result.usage.cost.total).toBeCloseTo(2);
			expect(result.usage.input).toBe(1_000_000);
		}
		expect(f.statuses.get(STATUS_KEY)).toBe("· ⚡FAST");
		await f.session.prompt("/fast off");
		const inactive = await stockRequest(f.runtime, true);
		expect(inactive.body?.service_tier).toBeUndefined();
		expect(inactive.result.usage.cost.total).toBeCloseTo(0.8);
		expect(inactive.body?.reasoning).toEqual({ effort: "high", summary: "auto" });
		await f.session.prompt("/fast on");
		f.session.dispose(); // No session_shutdown event on this SDK path.
		expect(f.registry.getRegisteredProviderConfig(model.provider)).toBeUndefined();
		expect((await stockRequest(f.runtime, true)).body?.service_tier).toBeUndefined();
		expect(f.errors).toEqual([]);
	});

	test("OpenAI subscription tiers both entry points without changing API-key requests", async () => {
		const openai: Model<"openai-responses"> = {
			...model, provider: "openai", api: "openai-responses", id: "gpt-6.1-sol",
			baseUrl: "https://api.openai.com/v1",
		};
		const f = await fixture([piFastMode], true, undefined, openai);
		for (const full of [false, true]) {
			const { body, result, headers } = await stockRequest(f.runtime, full, openai);
			expect(body?.service_tier).toBe("priority");
			expect(body?.reasoning).toEqual({ effort: "high", summary: "auto" });
			expect(body?.max_output_tokens).toBeUndefined();
			expect(headers.get("authorization")).toStartWith("Bearer e30.");
			expect(result.usage.cost.total).toBeCloseTo(2);
		}
		expect(f.statuses.get(STATUS_KEY)).toBe("· ⚡FAST");
		let observedTier: string | undefined;
		const downgraded = await stockRequest(f.runtime, true, openai, {
			onProviderStreamEvent(event) {
				observedTier = (event as { response?: { service_tier?: string } }).response?.service_tier;
			},
		}, "default");
		expect(observedTier).toBe("default");
		expect(downgraded.body?.service_tier).toBe("priority");
		expect(downgraded.result.usage.cost.total).toBeCloseTo(0.8);
		for (const overrides of [{ apiKey: "sk-runtime-key" }, { headers: { Authorization: "Bearer sk-header-key" } }]) {
			const { body, result } = await stockRequest(f.runtime, true, openai, overrides);
			expect(body?.service_tier).toBeUndefined();
			expect(result.usage.cost.total).toBeCloseTo(0.8);
		}
		const proxy = { ...openai, baseUrl: "https://proxy.invalid/v1" };
		expect((await stockRequest(f.runtime, true, proxy)).body?.service_tier).toBeUndefined();
		await f.credentials.modify("openai", async () => ({ type: "api_key", key: "sk-configured" }));
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.notices.at(-1)).toContain("unavailable");
		expect((await stockRequest(f.runtime, true, openai)).body?.service_tier).toBeUndefined();
		f.session.dispose();
		expect(f.registry.getRegisteredProviderConfig("openai")).toBeUndefined();
		expect(f.registry.getRegisteredProviderConfig("openai-codex")).toBeUndefined();
		expect(f.errors).toEqual([]);
	});

	test.each([
		["openai", "openai-responses", "https://api.openai.com/v1", "gpt-6.2-sol"],
		["openai-codex", "openai-codex-responses", CODEX_BASE_URL, "gpt-6.2-sol"],
		["openai", "openai-responses", "https://api.openai.com/v1", "gpt-6.3-astra"],
		["openai-codex", "openai-codex-responses", CODEX_BASE_URL, "gpt-6.3-astra"],
	] as const)("2× included-quota rate on %s (%s, %s, %s)", async (provider, api, baseUrl, id) => {
		const selectedModel = { ...model, id, provider, api, baseUrl };
		const f = await fixture([piFastMode], true, undefined, selectedModel);
		const { body, result } = await stockRequest(f.runtime, false, selectedModel);
		expect(body?.model).toBe(id);
		expect(body?.service_tier).toBe("priority");
		expect(result.usage.cost.total).toBeCloseTo(1.6);
		expect(f.errors).toEqual([]);
	});

	test.each(["https://proxy.invalid/backend-api", "https://chatgpt.com/backend-api/custom"])(
		"GPT-6.2 Codex leaves custom requests untiered and unrepriced (%s)", async baseUrl => {
			const selected = { ...model, id: "gpt-6.2-sol", baseUrl };
			const f = await fixture([piFastMode], {
				active: true, multipliers: { "openai-codex/gpt-6.2-sol": 3 },
			}, undefined, selected);
			for (const full of [false, true]) {
				const { url, body, result } = await stockRequest(f.runtime, full, selected);
				expect(url).toBe(`${baseUrl}/codex/responses`);
				expect(body?.model).toBe("gpt-6.2-sol");
				expect(body?.service_tier).toBeUndefined();
				expect(body?.reasoning).toEqual({ effort: "high", summary: "auto" });
				expect(result.usage.cost.total).toBeCloseTo(0.8);
			}
			expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
			await f.session.prompt("/fast status");
			expect(f.notices.at(-1)).toContain("stock ChatGPT Codex endpoint");
			// The selected proxy does not prevent a different dispatch from using Fast.
			const stock = await stockRequest(f.runtime, false, { ...selected, baseUrl: `${CODEX_BASE_URL}/codex/responses/` });
			expect(stock.url).toBe(`${CODEX_BASE_URL}/codex/responses`);
			expect(stock.body?.service_tier).toBe("priority");
			expect(stock.result.usage.cost.total).toBeCloseTo(2.4);
			f.session.dispose();
			expect(f.registry.getRegisteredProviderConfig(model.provider)).toBeUndefined();
			expect(f.errors).toEqual([]);
		},
	);

	test("OpenAI API-key calls retain stock option shaping and context limits", async () => {
		const openai: Model<"openai-responses"> = {
			...model, provider: "openai", api: "openai-responses", id: "gpt-6.1-sol",
			baseUrl: "https://api.openai.com/v1", contextWindow: 8192,
		};
		const stock = await fixture([], false, undefined, openai);
		const overlaid = await fixture([piFastMode], false, undefined, openai);
		for (const f of [stock, overlaid]) {
			await f.credentials.modify("openai", async () => ({ type: "api_key", key: "sk-test" }));
		}
		for (const full of [false, true]) {
			for (const overrides of [{ sessionId: "comparison" }, { sessionId: "comparison", maxTokens: 32_000 }]) {
				const baseline = await stockRequest(stock.runtime, full, openai, overrides);
				const actual = await stockRequest(overlaid.runtime, full, openai, overrides);
				if (!full) {
					expect(baseline.body?.max_output_tokens).toBeGreaterThan(0);
					expect(baseline.body?.max_output_tokens).toBeLessThan(8192);
				}
				expect(actual.body).toEqual(baseline.body);
			}
		}
	});

	test("an OpenAI stream conflict leaves that owner intact without disabling Codex", async () => {
		const custom = () => response("custom OpenAI");
		const f = await fixture([pi => {
			pi.registerProvider("openai", { api: "openai-responses", streamSimple: custom });
		}, piFastMode], true);
		expect(f.registry.getRegisteredProviderConfig("openai")?.streamSimple).toBe(custom);
		expect((await stockRequest(f.runtime)).body?.service_tier).toBe("priority");
		// Codex's "default" response label does not override its requested tier.
		const legacy = await stockRequest(f.runtime, false, model, {}, "default");
		expect(legacy.body?.service_tier).toBe("priority");
		expect(legacy.result.usage.cost.total).toBeCloseTo(2);
		f.session.dispose();
		expect(f.registry.getRegisteredProviderConfig("openai")?.streamSimple).toBe(custom);
		expect(f.registry.getRegisteredProviderConfig("openai-codex")).toBeUndefined();
	});

	test.each([
		["included-quota", 2.5], ["credits", 2],
	] as const)("%s pricing precedes independent usage adjustments and survives session accounting", async (billingBasis, multiplier) => {
		let body: Record<string, unknown> | undefined;
		const beforeAdjustment: number[] = [];
		const adjustUsage: ExtensionFactory = pi => {
			pi.on("message_end", event => {
				if (event.message.role !== "assistant") return;
				const { cost } = event.message.usage;
				beforeAdjustment.push(cost.total);
				for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) cost[key] *= 1.3;
			});
		};
		const f = await fixture([piFastMode, adjustUsage], { active: true, billingBasis });
		const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
			expect(String(input)).toBe(`${CODEX_BASE_URL}/codex/responses`);
			const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
			body = JSON.parse(new TextDecoder().decode(
				new Headers(init?.headers).get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(bytes) : bytes,
			)) as Record<string, unknown>;
			return new Response(`data: ${JSON.stringify({
				type: "response.completed", response: {
					id: "resp_basis", status: "completed", output: [], service_tier: "priority",
					usage: { input_tokens: 1_000_000, output_tokens: 500_000, total_tokens: 1_500_000 },
				},
			})}\n\n`, { headers: { "content-type": "text/event-stream" } });
		};
		const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(mockFetch, { preconnect: globalThis.fetch.preconnect }),
		);
		try {
			await f.session.prompt("hello");
		} finally {
			fetchMock.mockRestore();
		}
		expect(body?.model).toBe("gpt-6-luna");
		expect(body?.service_tier).toBe("priority");
		expect(beforeAdjustment).toHaveLength(1);
		expect(beforeAdjustment[0]).toBeCloseTo(0.8 * multiplier);
		const message = f.session.messages.findLast(message => message.role === "assistant");
		expect(message?.role).toBe("assistant");
		if (message?.role !== "assistant") throw new Error("Missing assistant result");
		expect(message.usage.cost.total).toBeCloseTo(0.8 * multiplier * 1.3);
		expect(message.usage.input).toBe(1_000_000);
		await f.session.prompt("/fast status");
		expect(f.session.getSessionStats().cost).toBeCloseTo(0.8 * multiplier * 1.3);
		expect(f.statuses.get(STATUS_KEY)).toBe("· ⚡FAST");
		expect(f.notices.at(-1)).toBe("Fast mode on.");
		expect(f.errors).toEqual([]);
	});

	test("eligibility follows the dispatched Codex model, not the selected model", async () => {
		const f = await fixture([piFastMode], true, undefined, { ...model, id: "non-listed" });
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect((await stockRequest(f.runtime)).body?.service_tier).toBe("priority");
		expect(f.errors).toEqual([]);
	});

	test("static legacy configuration and later metadata changes survive activation and cleanup", async () => {
		const original = {
			api: model.api, apiKey: "configured", name: "Static Codex",
			headers: { "x-provider": "preserved" },
			models: [{ ...model, headers: { "x-model": "preserved" } }],
		};
		const f = await fixture([pi => { pi.registerProvider(model.provider, original); }, piFastMode]);
		await f.session.prompt("/fast on");
		const { body, headers } = await stockRequest(f.runtime, true);
		expect(body?.service_tier).toBe("priority");
		expect(headers.get("x-provider")).toBe("preserved");
		expect(headers.get("x-model")).toBe("preserved");
		f.runtime.registerProvider(model.provider, { name: "Updated Codex" });
		await f.session.prompt("/fast off");
		expect(f.registry.getRegisteredProviderConfig(model.provider)).toMatchObject({ ...original, name: "Updated Codex" });
		const inactive = await stockRequest(f.runtime, true);
		expect(inactive.body?.service_tier).toBeUndefined();
		expect(inactive.result.usage.cost.total).toBeCloseTo(0.8);
		await f.session.prompt("/fast on");
		f.session.dispose();
		expect(f.registry.getRegisteredProviderConfig(model.provider)).toEqual({ ...original, name: "Updated Codex" });
		expect(f.errors).toEqual([]);
	});

	test("an active startup leaves mutable legacy catalogs alone", async () => {
		let generation = 0;
		const refreshModels = async () => [{ ...model, name: `Catalog ${++generation}` }];
		const f = await fixture([
			pi => { pi.registerProvider(model.provider, { api: model.api, refreshModels }); }, piFastMode,
		], true);
		const registered = f.registry.getRegisteredProviderConfig(model.provider);
		expect(registered?.refreshModels).toBe(refreshModels);
		expect(registered?.streamSimple).toBeUndefined();
		await f.runtime.refresh({ allowNetwork: false, providers: [model.provider] });
		expect(f.runtime.getModel(model.provider, model.id)?.name).toMatch(/^Catalog /);
		await f.session.prompt("/fast status");
		expect(f.registry.getRegisteredProviderConfig(model.provider)).toBe(registered);
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.errors).toEqual([]);
	});

	test("an active startup reports a queued native owner instead of claiming priority", async () => {
		const native = nativeProvider();
		const f = await fixture([piFastMode, pi => { pi.registerProvider(native.owner); }], true);
		expect(f.registry.getRegisteredNativeProvider(model.provider)).toBe(native.owner);
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		expect(f.errors).toEqual([]);
	});

	test("a native replacement before a real agent turn clears the fast footer", async () => {
		const native = nativeProvider();
		const f = await fixture([piFastMode, pi => {
			pi.on("before_agent_start", () => { pi.registerProvider(native.owner); });
		}], true);
		await f.session.prompt("hello");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.registry.getRegisteredNativeProvider(model.provider)).toBe(native.owner);
		expect(f.session.getLastAssistantText()).toBe("native simple");
		expect(f.errors).toEqual([]);
	});

	test("changing the legacy API deactivates the handler without erasing the successor", async () => {
		const f = await fixture([piFastMode], true);
		f.runtime.registerProvider(model.provider, { api: "openai-responses" });
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		expect((await stockRequest(f.runtime, true)).body?.service_tier).toBeUndefined();
		f.session.dispose();
		expect(f.registry.getRegisteredProviderConfig(model.provider)?.api).toBe("openai-responses");
		expect(f.errors).toEqual([]);
	});

	test("a late native replacement is not reclaimed and status reports the conflict", async () => {
		const f = await fixture([piFastMode], true);
		const native = nativeProvider();
		f.runtime.registerNativeProvider(native.owner);
		await f.credentials.delete(model.provider);
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		expect((await f.runtime.streamSimple(model, context).result()).usage.cost.total).toBe(17);
		f.session.dispose();
		expect(f.runtime.getRegisteredNativeProvider(model.provider)).toBe(native.owner);
		expect(f.errors).toEqual([]);
	});

	test("a temporary ownership conflict retains the overlay for recovery and disposal", async () => {
		const f = await fixture([piFastMode], true);
		const original = f.registry.getRegisteredProviderConfig(model.provider)!;
		const temporary: NonNullable<typeof original.streamSimple> = (request, transcript, options) =>
			original.streamSimple!(request, transcript, options);
		f.runtime.registerProvider(model.provider, { api: model.api, streamSimple: temporary });
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect((await stockRequest(f.runtime)).body?.service_tier).toBeUndefined();
		f.runtime.registerProvider(model.provider, { api: model.api, streamSimple: original.streamSimple });
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBe("· ⚡FAST");
		expect(f.notices.at(-1)).toBe("Fast mode on.");
		const recovered = await stockRequest(f.runtime);
		expect(recovered.body?.service_tier).toBe("priority");
		expect(recovered.result.usage.cost.total).toBeCloseTo(2);
		f.session.dispose();
		expect(f.registry.getRegisteredProviderConfig(model.provider)).toBeUndefined();
		expect((await stockRequest(f.runtime)).body?.service_tier).toBeUndefined();
		expect(f.errors).toEqual([]);
	});

	test.each([
		["shutdown", "fast-first"], ["dispose", "fast-first"],
		["shutdown", "observer-first"], ["dispose", "observer-first"],
	] as const)("cooperates with the marked observer through toggles and %s (%s)", async (lifecycle, order) => {
		const baseline = { name: "Configured Codex", headers: { "x-config": "preserved" } };
		const f = await fixture([pi => { pi.registerProvider(model.provider, baseline); }, piFastMode]);
		const delegate = f.registry.getRegisteredProviderConfig(model.provider)!.streamSimple!;
		let observed = 0;
		let released = 0;
		const observer: typeof delegate = (request, transcript, options) => delegate(request, transcript, {
			...options, onPayload: async (payload, requestModel) => {
				observed += 1;
				return await options?.onPayload?.(payload, requestModel) ?? payload;
			},
		});
		const release = () => {
			if (f.registry.getRegisteredProviderConfig(model.provider)?.streamSimple !== observer) return;
			released += 1;
			f.runtime.registerProvider(model.provider, { api: model.api, streamSimple: delegate });
		};
		Object.defineProperty(observer, Symbol.for("@nijaru/pi-provider-compaction/stream-observer"), {
			value: { delegate, release },
		});
		f.runtime.registerProvider(model.provider, { api: model.api, streamSimple: observer });

		// Compaction must be able to observe ordinary requests before /fast on.
		const initial = await stockRequest(f.runtime);
		expect(initial.body?.service_tier).toBeUndefined();
		expect(initial.result.usage.cost.total).toBeCloseTo(0.8);
		expect(observed).toBe(1);
		await f.session.prompt("/fast on");
		for (const full of [false, true]) {
			const { body, result } = await stockRequest(f.runtime, full);
			expect(body?.service_tier).toBe("priority");
			expect(result.usage.cost.total).toBeCloseTo(2);
			expect(result.usage.input).toBe(1_000_000);
		}
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBe("· ⚡FAST");
		expect(f.notices.at(-1)).toBe("Fast mode on.");
		await f.session.prompt("/fast off");
		const inactive = await stockRequest(f.runtime);
		expect(inactive.body?.service_tier).toBeUndefined();
		expect(inactive.result.usage.cost.total).toBeCloseTo(0.8);
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		await f.session.prompt("/fast on");
		const activeAgain = await stockRequest(f.runtime);
		expect(activeAgain.body?.service_tier).toBe("priority");
		expect(activeAgain.result.usage.cost.total).toBeCloseTo(2);
		expect(f.statuses.get(STATUS_KEY)).toBe("· ⚡FAST");
		expect(observed).toBe(5);
		expect(released).toBe(0);
		expect(f.registry.getRegisteredProviderConfig(model.provider)?.streamSimple).toBe(observer);

		f.runtime.registerProvider(model.provider, { name: "Later metadata" });
		if (order === "observer-first") release();
		if (lifecycle === "shutdown") {
			await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		}
		f.session.dispose(); // Also proves cleanup is idempotent after shutdown.
		expect(released).toBe(1);
		expect(f.registry.getRegisteredProviderConfig(model.provider)).toEqual({ ...baseline, name: "Later metadata" });
		const retired = await stockRequest(f.runtime);
		expect(retired.body?.service_tier).toBeUndefined();
		expect(retired.result.usage.cost.total).toBeCloseTo(0.8);
		expect(observed).toBe(5);
		expect(f.errors).toEqual([]);
	});

	test.each(["unmarked", "different delegate"])("a %s legacy observer fails closed without being overwritten", async marker => {
		const f = await fixture([piFastMode], true);
		const previous = f.registry.getRegisteredProviderConfig(model.provider)!;
		let observed = false;
		const observer: NonNullable<typeof previous.streamSimple> = (request, transcript, options) =>
			previous.streamSimple!(request, transcript, {
				...options, onPayload: async (payload, requestModel) => {
					observed = true;
					return await options?.onPayload?.(payload, requestModel) ?? payload;
				},
			});
		let released = false;
		if (marker === "different delegate") {
			Object.defineProperty(observer, Symbol.for("@nijaru/pi-provider-compaction/stream-observer"), {
				value: { delegate: previous.streamSimple!.bind(undefined), release() { released = true; } },
			});
		}
		f.runtime.registerProvider(model.provider, { api: model.api, streamSimple: observer });
		const { body, result } = await stockRequest(f.runtime);
		expect(observed).toBe(true);
		expect(body?.service_tier).toBeUndefined();
		expect(result.usage.cost.total).toBeCloseTo(0.8);
		await f.session.prompt("/fast status");
		expect(f.statuses.get(STATUS_KEY)).toBeUndefined();
		expect(f.notices.at(-1)).toContain("inactive: another provider or stream owns");
		f.session.dispose();
		expect(f.registry.getRegisteredProviderConfig(model.provider)?.streamSimple).toBe(observer);
		expect(released).toBe(false);
		expect(f.errors).toEqual([]);
	});
});
