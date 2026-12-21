import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	applyPayloadTier,
	buildTierPolicy,
	classifyNativeAuth,
	isSubscriptionModelAllowed,
	parseModelKey,
	parseMultipliers,
	parseServiceTierFlag,
	readSessionOverrides,
	resolveTier,
	subscriptionMultiplierFor,
	tierStatusText,
	type TierLayers,
} from "../extensions/core.ts";
import { configForTierWrite, resolveConfig, writeConfig } from "../extensions/config.ts";
import { applyTierPricing, buildFullNativeOptions, withTierPricing } from "../extensions/overlay.ts";
import { specForModel, specForProvider } from "../extensions/specs.ts";

const dirs: string[] = [];
function tempDir(prefix = "pi-fast-core-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codex = (id: string) => ({ provider: "openai-codex", id, api: "openai-codex-responses" as const });
const openai = (id: string) => ({ provider: "openai", id, api: "openai-responses" as const });
const google = (id: string) => ({ provider: "google", id, api: "google-generative-ai" as const });
const layers = (partial: Partial<TierLayers>): TierLayers => ({ session: {}, config: {}, ...partial });

describe("parseModelKey / parseMultipliers", () => {
	test("parses provider/model and rejects malformed keys", () => {
		expect(parseModelKey("openai-codex/gpt-6-luna")).toEqual({ provider: "openai-codex", id: "gpt-6-luna" });
		expect(parseModelKey("gpt-6-luna")).toBeUndefined();
		expect(parseModelKey("/gpt-6-luna")).toBeUndefined();
		expect(parseModelKey("openai-codex/")).toBeUndefined();
	});

	test("parseMultipliers keeps only finite positive provider/model entries", () => {
		expect(parseMultipliers({
			"bare-id": 2.5,
			"openai-codex/": 2.5,
			"openai-codex/zero": 0,
			"openai-codex/negative": -1,
			"openai-codex/infinite": Infinity,
			"openai-codex/nan": Number.NaN,
			"openai-codex/string": "2.5",
			"openai-codex/good": 2.5,
		})).toEqual({ "openai-codex/good": 2.5 });
		expect(parseMultipliers(2.5)).toBeUndefined();
		expect(parseMultipliers(undefined)).toBeUndefined();
	});
});

describe("subscription eligibility and rates", () => {
	const policy = buildTierPolicy({});

	test("defaults are the rate-card models on both OpenAI providers", () => {
		expect(isSubscriptionModelAllowed(codex("gpt-6-luna"), policy)).toBe(true);
		expect(isSubscriptionModelAllowed(openai("gpt-6.2-sol"), policy)).toBe(true);
		for (const login of [openai, codex]) {
			expect(isSubscriptionModelAllowed(login("gpt-5.6-sol"), policy)).toBe(false);
			expect(isSubscriptionModelAllowed(login("gpt-5.4"), policy)).toBe(false);
			expect(subscriptionMultiplierFor(login("gpt-5.4"), buildTierPolicy({ billingBasis: "credits" }))).toBeUndefined();
		}
		expect(isSubscriptionModelAllowed({ provider: "anthropic", id: "gpt-6-luna", api: "anthropic-messages" }, policy)).toBe(false);
	});

	test("allowlist adds, blocklist wins", () => {
		const custom = buildTierPolicy({
			allowlist: parseModelKey("openai-codex/custom") ? [{ provider: "openai-codex", id: "custom" }] : [],
			blocklist: [{ provider: "openai-codex", id: "gpt-6-luna" }],
		});
		expect(isSubscriptionModelAllowed(codex("custom"), custom)).toBe(true);
		expect(isSubscriptionModelAllowed(codex("gpt-6-luna"), custom)).toBe(false);
	});

	test("rates: official card, configured override, unknown never guessed", () => {
		expect(subscriptionMultiplierFor(codex("gpt-6.1-sol"), policy)).toBe(2.5);
		expect(subscriptionMultiplierFor(codex("gpt-5.4"), policy)).toBe(2);
		expect(subscriptionMultiplierFor(codex("deepseek-v4-flash"), policy)).toBeUndefined();
		expect(subscriptionMultiplierFor({ provider: "custom", id: "gpt-6-luna" }, policy)).toBeUndefined();
		const credits = buildTierPolicy({ billingBasis: "credits" });
		expect(subscriptionMultiplierFor(codex("gpt-6.1-sol"), credits)).toBe(2);
		const configured = buildTierPolicy({ multipliers: { "openai-codex/deepseek-v4-flash": 2 } });
		expect(subscriptionMultiplierFor(codex("deepseek-v4-flash"), configured)).toBe(2);
	});
});

describe("resolveTier", () => {
	const policy = buildTierPolicy({});
	const codexSpec = specForProvider("openai-codex")!;
	const googleSpec = specForProvider("google")!;
	const anthropicSpec = specForProvider("anthropic")!;

	test("subscription priority resolves with verified pricing", () => {
		const res = resolveTier(codexSpec, codex("gpt-6-luna"), "subscription", layers({ config: { "openai-codex": "priority" } }), policy);
		expect(res).toEqual({
			tier: "priority",
			pricing: { kind: "verified", multiplier: 2.5, billingBasis: "included-quota", source: "official" },
		});
	});

	test("nothing selected resolves to nothing", () => {
		expect(resolveTier(codexSpec, codex("gpt-6-luna"), "subscription", layers({}), policy)).toBeUndefined();
	});

	test("explicit session off masks config", () => {
		const res = resolveTier(codexSpec, codex("gpt-6-luna"), "subscription",
			layers({ session: { "openai-codex": "off" }, config: { "openai-codex": "priority" } }), policy);
		expect(res).toEqual({ explicitOff: true });
	});

	test("process tiers replace config wholesale; session beats process", () => {
		const process = { kind: "tiers" as const, tiers: { google: "flex" as const } };
		expect(resolveTier(codexSpec, codex("gpt-6-luna"), "subscription",
			layers({ process, config: { "openai-codex": "priority" } }), policy)).toEqual({ explicitOff: true });
		expect(resolveTier(googleSpec, google("gemini-x"), "unknown",
			layers({ process, config: { google: "priority" } }), policy)).toEqual({ tier: "flex", pricing: { kind: "none" } });
		expect(resolveTier(googleSpec, google("gemini-x"), "unknown",
			layers({ session: { google: "off" }, process }), policy)).toEqual({ explicitOff: true });
		expect(resolveTier(googleSpec, google("gemini-x"), "unknown",
			layers({ process: { kind: "off" }, config: { google: "flex" } }), policy)).toEqual({ explicitOff: true });
	});

	test("subscription gates: api-key/unknown auth, unlisted, blocked, no rate, wrong tier", () => {
		const on = layers({ config: { "openai-codex": "priority" } });
		expect(resolveTier(codexSpec, codex("gpt-6-luna"), "api-key", on, policy)).toBeUndefined();
		expect(resolveTier(codexSpec, codex("gpt-6-luna"), "unknown", on, policy)).toBeUndefined();
		expect(resolveTier(codexSpec, codex("not-listed"), "subscription", on, policy)).toBeUndefined();
		const blocked = buildTierPolicy({ blocklist: [{ provider: "openai-codex", id: "gpt-6-luna" }] });
		expect(resolveTier(codexSpec, codex("gpt-6-luna"), "subscription", on, blocked)).toBeUndefined();
		const allow = buildTierPolicy({ allowlist: [{ provider: "openai-codex", id: "custom" }] });
		expect(resolveTier(codexSpec, codex("custom"), "subscription", on, allow)).toBeUndefined();
		const rated = buildTierPolicy({ allowlist: [{ provider: "openai-codex", id: "custom" }], multipliers: { "openai-codex/custom": 3 } });
		const res = resolveTier(codexSpec, codex("custom"), "subscription", on, rated);
		expect(res).toMatchObject({ tier: "priority", pricing: { kind: "verified", multiplier: 3, source: "configured" } });
		// A rate alone does not enable a non-listed model.
		const rateOnly = buildTierPolicy({ multipliers: { "openai-codex/other": 3 } });
		expect(resolveTier(codexSpec, codex("other"), "subscription", on, rateOnly)).toBeUndefined();
		// flex is not a subscription tier for codex.
		expect(resolveTier(codexSpec, codex("gpt-6-luna"), "subscription",
			layers({ config: { "openai-codex": "flex" } }), policy)).toBeUndefined();
	});

	test("payload specs resolve by provider/api match only", () => {
		expect(resolveTier(googleSpec, google("gemini-x"), "unknown", layers({ config: { google: "flex" } }), policy))
			.toEqual({ tier: "flex", pricing: { kind: "none" } });
		expect(resolveTier(anthropicSpec, { provider: "anthropic", id: "claude-x", api: "anthropic-messages" }, "unknown",
			layers({ config: { anthropic: "standard" } }), policy)).toEqual({ tier: "standard", pricing: { kind: "none" } });
		expect(resolveTier(googleSpec, { provider: "google", id: "x", api: "openai-responses" }, "unknown",
			layers({ config: { google: "flex" } }), policy)).toBeUndefined();
	});
});

describe("classifyNativeAuth", () => {
	const codexSpec = specForProvider("openai-codex")!;
	const openaiSpec = specForProvider("openai")!;

	test("codex requires the stock endpoint", () => {
		expect(classifyNativeAuth(codexSpec, { baseUrl: "https://chatgpt.com/backend-api" }, {})).toBe("subscription");
		expect(classifyNativeAuth(codexSpec, { baseUrl: "https://chatgpt.com/backend-api/codex/responses" }, {})).toBe("subscription");
		expect(classifyNativeAuth(codexSpec, { baseUrl: "https://proxy.invalid/backend-api" }, {})).toBe("unknown");
		expect(classifyNativeAuth(codexSpec, { baseUrl: "https://chatgpt.com/backend-api" }, { apiKey: "sk-test" })).toBe("api-key");
	});

	test("openai distinguishes subscription token, api key, proxy, header conflicts", () => {
		const at = (baseUrl: string) => ({ baseUrl });
		expect(classifyNativeAuth(openaiSpec, at("https://api.openai.com/v1"), { apiKey: "oauth-token" })).toBe("subscription");
		expect(classifyNativeAuth(openaiSpec, at("https://api.openai.com/v1"), { apiKey: "sk-test" })).toBe("api-key");
		expect(classifyNativeAuth(openaiSpec, at("https://proxy.invalid/v1"), { apiKey: "oauth-token" })).toBe("unknown");
		expect(classifyNativeAuth(openaiSpec, at("https://api.openai.com/v1"), { apiKey: "oauth-token", headers: { Authorization: "Bearer other" } })).toBe("unknown");
		expect(classifyNativeAuth(openaiSpec, at("https://api.openai.com/v1"), undefined)).toBe("unknown");
	});
});

describe("applyPayloadTier", () => {
	test("anthropic maps tiers to wire values and strips on off", () => {
		const spec = specForProvider("anthropic")!;
		expect(applyPayloadTier(spec, { model: "x" }, { tier: "priority", pricing: { kind: "none" } }))
			.toEqual({ model: "x", service_tier: "auto" });
		expect(applyPayloadTier(spec, { model: "x" }, { tier: "standard", pricing: { kind: "none" } }))
			.toEqual({ model: "x", service_tier: "standard_only" });
		expect(applyPayloadTier(spec, { model: "x", service_tier: "auto" }, { explicitOff: true }))
			.toEqual({ model: "x" });
	});

	test("google writes config.serviceTier; off removes only that key", () => {
		const spec = specForProvider("google")!;
		expect(applyPayloadTier(spec, { model: "x", config: { temperature: 1 } }, { tier: "flex", pricing: { kind: "none" } }))
			.toEqual({ model: "x", config: { temperature: 1, serviceTier: "flex" } });
		expect(applyPayloadTier(spec, { config: { temperature: 1, serviceTier: "flex" } }, { explicitOff: true }))
			.toEqual({ config: { temperature: 1 } });
	});

	test("vertex uses the shared-request header, never a body tier", () => {
		const spec = specForProvider("google-vertex")!;
		const out = applyPayloadTier(spec, { model: "x", config: { serviceTier: "flex" } }, { tier: "priority", pricing: { kind: "none" } });
		expect(out?.config).toEqual({
			httpOptions: { headers: { "X-Vertex-AI-LLM-Shared-Request-Type": "priority" } },
		});
		const off = applyPayloadTier(spec, out, { explicitOff: true });
		expect(off?.config).toEqual({ httpOptions: { headers: {} } });
	});

	test("native explicit-off strips a stray service_tier; no resolution writes nothing", () => {
		const spec = specForProvider("openai")!;
		expect(applyPayloadTier(spec, { service_tier: "priority", model: "x" }, { explicitOff: true }))
			.toEqual({ model: "x" });
		expect(applyPayloadTier(spec, { model: "x" }, undefined)).toBeUndefined();
		expect(applyPayloadTier(spec, { model: "x" }, { explicitOff: true })).toBeUndefined();
		expect(applyPayloadTier(spec, "nope", { explicitOff: true })).toBeUndefined();
	});

	test("already-correct payloads short-circuit to undefined without a rewrite", () => {
		const anthropic = specForProvider("anthropic")!;
		expect(applyPayloadTier(anthropic, { service_tier: "auto" }, { tier: "priority", pricing: { kind: "none" } })).toBeUndefined();
		const googleSpec = specForProvider("google")!;
		expect(applyPayloadTier(googleSpec, { config: { serviceTier: "flex" } }, { tier: "flex", pricing: { kind: "none" } })).toBeUndefined();
		const vertex = specForProvider("google-vertex")!;
		const payload = { config: { httpOptions: { headers: { "X-Vertex-AI-LLM-Shared-Request-Type": "flex" } } } };
		expect(applyPayloadTier(vertex, payload, { tier: "flex", pricing: { kind: "none" } })).toBeUndefined();
		// A body tier alongside the header still gets rewritten.
		expect(applyPayloadTier(vertex, { config: { ...payload.config, serviceTier: "flex" } }, { tier: "flex", pricing: { kind: "none" } })).toBeDefined();
	});
});

describe("session state", () => {
	const entry = (customType: string, data: unknown) => ({ type: "custom", customType, data });

	test("v2 overrides: latest valid entry on the branch wins", () => {
		const entries = [
			entry("tier-state", { version: 2, overrides: { google: "flex" } }),
			entry("tier-state", { version: 2, overrides: { google: "priority", "openai-codex": "off" } }),
		];
		expect(readSessionOverrides(entries)).toEqual({ google: "priority", "openai-codex": "off" });
	});

	test("malformed entries are skipped in favor of older valid ones", () => {
		const entries = [
			entry("tier-state", { version: 2, overrides: { google: "flex" } }),
			entry("tier-state", { version: 2, overrides: { google: "bogus" } }),
			entry("tier-state", { version: 9, overrides: { google: "priority" } }),
			entry("tier-state", { version: 2, overrides: { nope: "flex" } }),
		];
		expect(readSessionOverrides(entries)).toEqual({ google: "flex" });
		expect(readSessionOverrides([])).toEqual({});
	});

	test("legacy fast-mode-state entries map onto both OpenAI providers", () => {
		expect(readSessionOverrides([entry("fast-mode-state", { active: true, serviceTier: "priority" })]))
			.toEqual({ openai: "priority", "openai-codex": "priority" });
		expect(readSessionOverrides([entry("fast-mode-state", { active: false, serviceTier: "priority" })]))
			.toEqual({ openai: "off", "openai-codex": "off" });
		expect(readSessionOverrides([entry("fast-mode-state", { active: true, serviceTier: "flex" })]))
			.toEqual({ openai: "off", "openai-codex": "off" });
	});
});

describe("parseServiceTierFlag", () => {
	test("off, pairs, and fail-closed errors", () => {
		expect(parseServiceTierFlag("off")).toEqual({ tiers: { kind: "off" } });
		expect(parseServiceTierFlag("openai-codex:priority,google:flex")).toEqual({
			tiers: { kind: "tiers", tiers: { "openai-codex": "priority", google: "flex" } },
		});
		for (const bad of ["bogus", "nope:flex", "google:bogus", "google:flex,google:priority", "google:"]) {
			const parsed = parseServiceTierFlag(bad);
			expect(parsed.tiers).toEqual({ kind: "off" });
			expect(parsed.error).toBeDefined();
		}
	});
});

describe("config resolution and migration", () => {
	test("tiers merge per-provider with project winning; invalid entries dropped", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		writeConfig(join(agentDir, "extensions", "pi-fast-mode.json"), {
			tiers: { google: "flex", anthropic: "priority" },
		});
		writeConfig(join(dir, ".pi", "extensions", "pi-fast-mode.json"), {
			tiers: { google: "priority", "openai-codex": "flex", wat: "flex" },
		} as Parameters<typeof writeConfig>[1]);
		const resolved = resolveConfig(dir, agentDir, true);
		// codex flex is not a valid codex tier in the new specs -> dropped.
		expect(resolved.tiers).toEqual({ google: "priority", anthropic: "priority" });
	});

	test("untrusted project config is ignored", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		writeConfig(join(dir, ".pi", "extensions", "pi-fast-mode.json"), { tiers: { google: "flex" } });
		expect(resolveConfig(dir, agentDir, false).tiers).toEqual({});
		expect(resolveConfig(dir, agentDir, true).tiers).toEqual({ google: "flex" });

		writeConfig(join(dir, ".pi", "extensions", "pi-fast-mode.json"), { tiers: { google: "off" } });
		writeConfig(join(agentDir, "extensions", "pi-fast-mode.json"), { tiers: { google: "flex" } });
		expect(resolveConfig(dir, agentDir, true).tiers).toEqual({ google: "off" });
	});

	test("legacy active:true migrates to OpenAI priority tiers", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		writeConfig(join(agentDir, "extensions", "pi-fast-mode.json"), { active: true, serviceTier: "priority" });
		expect(resolveConfig(dir, agentDir, true).tiers).toEqual({ openai: "priority", "openai-codex": "priority" });
		writeConfig(join(agentDir, "extensions", "pi-fast-mode.json"), { active: true, serviceTier: "flex" });
		expect(resolveConfig(dir, agentDir, true).tiers).toEqual({});
	});

	test("legacy service-tier.json fills unset tiers only", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		writeConfig(join(agentDir, "extensions", "pi-fast-mode.json"), { tiers: { google: "priority" } });
		writeFileSync(join(agentDir, "service-tier.json"), JSON.stringify({ google: "flex", "google-vertex": "flex", "openai-codex": "ultrafast" }));
		const tiers = resolveConfig(dir, agentDir, true).tiers;
		expect(tiers.google).toBe("priority");
		expect(tiers["google-vertex"]).toBe("flex");
		expect(tiers["openai-codex"]).toBeUndefined();
	});

	test("/tier global off masks inherited and legacy defaults after reload", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		const global = join(agentDir, "extensions", "pi-fast-mode.json");
		const project = join(dir, ".pi", "extensions", "pi-fast-mode.json");
		const config = configForTierWrite(global, "google", "off");
		writeConfig(global, { active: true, tiers: { ...config.tiers, anthropic: "priority" } });
		writeFileSync(join(agentDir, "service-tier.json"), JSON.stringify({ google: "flex" }));
		writeConfig(project, {});
		for (const provider of ["openai", "anthropic"] as const) {
			writeConfig(project, configForTierWrite(project, provider, "off"));
		}
		expect(resolveConfig(dir, agentDir).tiers).toEqual({
			google: "off", anthropic: "off", openai: "off", "openai-codex": "priority",
		});
	});

	test("malformed JSON falls back to defaults", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		const path = join(agentDir, "extensions", "pi-fast-mode.json");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "{nope");
		const resolved = resolveConfig(dir, agentDir, true);
		expect(resolved.tiers).toEqual({});
		expect(resolved.billingBasis).toBe("included-quota");
	});

	test("project multipliers replace the global map; billing basis per-key precedence", () => {
		const dir = tempDir();
		const agentDir = join(dir, "agent");
		writeConfig(join(agentDir, "extensions", "pi-fast-mode.json"), {
			billingBasis: "credits", multipliers: { "openai-codex/gpt-6-luna": 3 },
		});
		writeConfig(join(dir, ".pi", "extensions", "pi-fast-mode.json"), {
			multipliers: { "openai-codex/gpt-6.2-sol": 4 },
		});
		const resolved = resolveConfig(dir, agentDir, true);
		expect(resolved.billingBasis).toBe("credits");
		expect(resolved.multipliers).toEqual({ "openai-codex/gpt-6.2-sol": 4 });
	});

	test("/tier global write preserves unknown keys and refuses malformed files", () => {
		const dir = tempDir();
		const path = join(dir, "pi-fast-mode.json");
		writeConfig(path, { futureKey: { nested: 1 }, tiers: { google: "flex" } });
		const next = configForTierWrite(path, "anthropic", "priority");
		expect(next).toMatchObject({ futureKey: { nested: 1 }, tiers: { google: "flex", anthropic: "priority" } });
		const off = configForTierWrite(path, "google", "off");
		expect(off.tiers).toEqual({ google: "off" });
		writeFileSync(path, "[1,2]");
		expect(() => configForTierWrite(path, "google", "flex")).toThrow();
		expect(existsSync(path)).toBe(true);
	});
});

describe("pricing", () => {
	const luna = {
		id: "gpt-6-luna",
		cost: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, tiers: [] },
	} as const;

	test("recomputes from token counts × rates × multiplier, cache writes free", () => {
		const usage = { input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 100_000, cost: {} };
		applyTierPricing(luna as never, usage as never, 2.5);
		const cost = usage.cost as { input: number; cacheWrite: number; total: number };
		expect(cost.input).toBeCloseTo(0.5);
		expect(cost.cacheWrite).toBe(0);
		expect(cost.total).toBeCloseTo(2.0);
	});

	test("selects the input-token cost tier before multiplying", () => {
		const tiered = {
			id: "gpt-6-luna",
			cost: {
				input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25,
				tiers: [{ inputTokensAbove: 272_000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }],
			},
		} as const;
		const usage = { input: 100_000, output: 10_000, cacheRead: 500_000, cacheWrite: 0, cost: {} };
		applyTierPricing(tiered as never, usage as never, 2.5);
		const cost = usage.cost as { input: number; cacheRead: number };
		expect(cost.input).toBeCloseTo(0.1);
		expect(cost.cacheRead).toBeCloseTo(0.05);
	});

	test("withTierPricing reprices terminal events and settles broken sources", async () => {
		const model = { id: "gpt-6-luna", cost: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, tiers: [] } };
		const raw = createAssistantMessageEventStream();
		const usage = {
			input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_500_000,
			cost: { input: 0.4, output: 1.2, cacheRead: 0, cacheWrite: 0, total: 1.6 },
		};
		raw.push({ type: "done", reason: "stop", message: { content: [], usage } } as never);
		raw.end();
		const wrapped = withTierPricing(raw as never, model as never, 2.5);
		const result = await wrapped.result();
		expect(result.usage.cost.total).toBeCloseTo(2.0);

		const broken = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start" as const, partial: fauxAssistantMessage("partial") };
				throw new Error("transport exploded");
			},
			result: () => new Promise<never>(() => {}),
		};
		const settled = await withTierPricing(broken as never, model as never, 2.5).result();
		expect(settled.stopReason).toBe("error");
		expect(settled.errorMessage).toBe("transport exploded");
	});

	test("option shaping preserves reasoningEffort and derives effort from reasoning", () => {
		const model = { reasoning: true, thinkingLevelMap: { high: "high" } } as never;
		const kept = buildFullNativeOptions(model, { reasoningEffort: "high" } as never, "priority");
		expect(kept.reasoningEffort).toBe("high");
		expect(kept.serviceTier).toBe("priority");
		const derived = buildFullNativeOptions(model, { reasoning: "high" } as never, undefined);
		expect(derived.reasoningEffort).toBe("high");
		expect(derived.serviceTier).toBeUndefined();
	});
});

describe("status text", () => {
	test("verified renders ⚡FAST, other tiers render ⚡<tier>, off renders nothing", () => {
		expect(tierStatusText({ tier: "priority", pricing: { kind: "verified", multiplier: 2, billingBasis: "included-quota", source: "official" } })).toBe("⚡FAST");
		expect(tierStatusText({ tier: "flex", pricing: { kind: "none" } })).toBe("⚡flex");
		expect(tierStatusText({ explicitOff: true })).toBe("");
		expect(tierStatusText(undefined)).toBe("");
	});
});

describe("spec lookup", () => {
	test("specForModel requires provider and api to match", () => {
		expect(specForModel(google("x"))?.provider).toBe("google");
		expect(specForModel({ provider: "google", api: "openai-responses" })).toBeUndefined();
		expect(specForModel({ provider: "openrouter", api: "openai-responses" })).toBeUndefined();
		expect(specForModel(undefined)).toBeUndefined();
	});
});
