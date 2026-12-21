import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanupSessionResources, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import piFastMode, { STATUS_KEY } from "../extensions/index.ts";
import { CONFIG_BASENAME, readConfig, writeConfig } from "../extensions/config.ts";

const codexModel = (id: string) => ({
	provider: "openai-codex",
	id,
	api: "openai-codex-responses" as const,
	baseUrl: "https://chatgpt.com/backend-api",
});
const googleModel = (id: string) => ({
	provider: "google",
	id,
	api: "google-generative-ai" as const,
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
});
const anthropicModel = (id: string) => ({
	provider: "anthropic",
	id,
	api: "anthropic-messages" as const,
	baseUrl: "https://api.anthropic.com",
});

const harnessSessions = new Set<string>();
let originalAgentDir: string | undefined;
let testAgentDir: string;
beforeEach(() => {
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	testAgentDir = mkdtempSync(join(tmpdir(), "pi-fast-agent-"));
	process.env.PI_CODING_AGENT_DIR = testAgentDir;
});
afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(testAgentDir, { recursive: true, force: true });
	for (const id of harnessSessions) cleanupSessionResources(id);
	harnessSessions.clear();
});

/** Real registry with isolated storage; commands/events have a small UI harness. */
async function extensionHarness(opts: {
	cwd: string;
	entries?: unknown[];
	model?: { provider: string; id: string; api: string; baseUrl: string } | undefined;
	trusted?: boolean;
	oauthProvider?: string;
}) {
	harnessSessions.add(opts.cwd);
	const credentials = new InMemoryCredentialStore();
	if (opts.oauthProvider) {
		const token = `e30.${Buffer.from(JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: "test" },
		})).toString("base64url")}.sig`;
		await credentials.modify(opts.oauthProvider, async () => ({
			type: "oauth" as const, access: token, refresh: "test", expires: Date.now() + 3_600_000,
		}));
	}
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	const modelRegistry = new ModelRegistry(runtime);
	const entries: unknown[] = opts.entries ?? [];
	const events: Record<string, Function> = {};
	const commands: Record<string, { handler: Function; getArgumentCompletions?: Function }> = {};
	const flags: string[] = [];
	const statuses: Array<string | undefined> = [];
	const notices: Array<{ message: string; level: string }> = [];
	const pi = {
		registerProvider(name: string, cfg: Parameters<ModelRuntime["registerProvider"]>[1]) {
			runtime.registerProvider(name, cfg);
		},
		registerFlag(name: string) { flags.push(name); },
		getFlag() { return undefined; },
		appendEntry(type: string, data: unknown) {
			entries.push({ type: "custom", customType: type, data });
		},
		registerCommand(name: string, command: never) {
			commands[name] = command;
		},
		on(name: string, handler: Function) {
			events[name] = handler;
		},
	};
	piFastMode(pi as never);
	const ctx = {
		cwd: opts.cwd,
		model: opts.model,
		modelRegistry,
		isProjectTrusted: () => opts.trusted ?? true,
		ui: {
			setStatus(_key: string, value: string | undefined) { statuses.push(value); },
			notify(message: string, level: string) { notices.push({ message, level }); },
		},
		sessionManager: {
			getSessionId: () => opts.cwd,
			getEntries: () => entries,
			getBranch: () => entries,
		},
	};
	return { pi, ctx, runtime, credentials, entries, events, commands, flags, statuses, notices };
}

function projectConfig(dir: string, config: Parameters<typeof writeConfig>[1]): string {
	const path = join(dir, ".pi", "extensions", CONFIG_BASENAME);
	mkdirSync(dirname(path), { recursive: true });
	writeConfig(path, config);
	return path;
}

describe("registration", () => {
	test("registers /fast, /tier, and --service-tier; no provider at load time", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-reg-"));
		try {
			const f = await extensionHarness({ cwd: dir });
			expect(Object.keys(f.commands).sort()).toEqual(["fast", "tier"]);
			expect(f.flags).toEqual(["service-tier"]);
			expect(f.runtime.getRegisteredProviderConfig("openai-codex")).toBeUndefined();
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("/fast completes on/off/status", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-comp-"));
		try {
			const f = await extensionHarness({ cwd: dir });
			expect(f.commands.fast?.getArgumentCompletions?.(" ")).toEqual([
				{ value: "on", label: "on" },
				{ value: "off", label: "off" },
				{ value: "status", label: "status" },
			]);
			expect(f.commands.tier?.getArgumentCompletions?.("gl")).toEqual([{ value: "global", label: "global" }]);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("/fast (native subscription)", () => {
	test("on writes session-only v2 state, shows ⚡FAST, and never writes config", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-on-"));
		try {
			const path = projectConfig(dir, { tiers: {} });
			const f = await extensionHarness({ cwd: dir, model: codexModel("gpt-6-luna"), oauthProvider: "openai-codex" });
			await f.events.session_start!({}, f.ctx);
			await f.commands.fast!.handler("on", f.ctx);
			expect(f.notices.at(-1)).toEqual({ message: "Fast mode on.", level: "info" });
			expect(f.statuses.at(-1)).toBe("· ⚡FAST");
			expect(f.entries.at(-1)).toEqual({
				type: "custom", customType: "tier-state",
				data: { version: 2, overrides: { "openai-codex": "priority" } },
			});
			expect(readConfig(path)?.tiers).toEqual({});

			await f.commands.fast!.handler("off", f.ctx);
			expect(f.statuses.at(-1)).toBeUndefined();
			expect(f.notices.at(-1)?.message).toBe("Service tier off for this session.");
			expect(readConfig(path)?.tiers).toEqual({});
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("bare /fast toggles away from a config-selected fast tier", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-toggle-"));
		try {
			projectConfig(dir, { tiers: { "openai-codex": "priority" } });
			const f = await extensionHarness({ cwd: dir, model: codexModel("gpt-6-luna"), oauthProvider: "openai-codex" });
			await f.events.session_start!({}, f.ctx);
			expect(f.statuses.at(-1)).toBe("· ⚡FAST");
			await f.commands.fast!.handler("", f.ctx);
			expect(f.entries.at(-1)).toMatchObject({ data: { version: 2, overrides: { "openai-codex": "off" } } });
			expect(f.statuses.at(-1)).toBeUndefined();
			await f.commands.fast!.handler("", f.ctx);
			expect(f.statuses.at(-1)).toBe("· ⚡FAST");
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("legacy fast-mode-state entry restores as priority for both OpenAI providers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-legacy-"));
		try {
			const f = await extensionHarness({
				cwd: dir,
				model: codexModel("gpt-6-luna"),
				oauthProvider: "openai-codex",
				entries: [{ type: "custom", customType: "fast-mode-state", data: { active: true, serviceTier: "priority" } }],
			});
			await f.events.session_start!({}, f.ctx);
			expect(f.statuses.at(-1)).toBe("· ⚡FAST");
			await f.commands.fast!.handler("status", f.ctx);
			expect(f.notices.at(-1)?.message).toBe("Fast mode on.");
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("listed model without an established rate warns with the multipliers fix", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-norate-"));
		try {
			projectConfig(dir, { allowlist: ["openai-codex/custom-model"] });
			const f = await extensionHarness({ cwd: dir, model: codexModel("custom-model"), oauthProvider: "openai-codex" });
			await f.events.session_start!({}, f.ctx);
			await f.commands.fast!.handler("on", f.ctx);
			const last = f.notices.at(-1);
			expect(last?.level).toBe("warning");
			expect(last?.message).toContain("unavailable");
			expect(last?.message).toContain('"multipliers": { "openai-codex/custom-model"');
			expect(f.statuses.at(-1)).toBeUndefined();
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("unsupported model gets a warning and no state entry", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-unsup-"));
		try {
			const f = await extensionHarness({
				cwd: dir,
				model: { provider: "deepseek", id: "v4", api: "openai-completions" as const, baseUrl: "https://example.invalid" },
			});
			await f.events.session_start!({}, f.ctx);
			const before = f.entries.length;
			await f.commands.fast!.handler("on", f.ctx);
			expect(f.notices.at(-1)?.level).toBe("warning");
			expect(f.notices.at(-1)?.message).toContain("not supported");
			expect(f.entries.length).toBe(before);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("payload providers", () => {
	test("google config tier reaches the payload; session off strips it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-google-"));
		try {
			projectConfig(dir, { tiers: { google: "flex" } });
			const f = await extensionHarness({ cwd: dir, model: googleModel("gemini-x") });
			await f.events.session_start!({}, f.ctx);
			expect(f.statuses.at(-1)).toBe("· ⚡flex");
			const payload = { model: "gemini-x", config: { temperature: 1 } };
			expect(await f.events.before_provider_request!({ payload }, f.ctx))
				.toEqual({ model: "gemini-x", config: { temperature: 1, serviceTier: "flex" } });

			await f.commands.tier!.handler("off", f.ctx);
			expect(f.statuses.at(-1)).toBeUndefined();
			expect(await f.events.before_provider_request!({ payload: { config: { serviceTier: "flex" } } }, f.ctx))
				.toEqual({ config: {} });
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("anthropic /tier standard maps to standard_only on the wire", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-anthropic-"));
		try {
			const f = await extensionHarness({ cwd: dir, model: anthropicModel("claude-x") });
			await f.events.session_start!({}, f.ctx);
			await f.commands.tier!.handler("standard", f.ctx);
			expect(f.statuses.at(-1)).toBe("· ⚡standard");
			expect(await f.events.before_provider_request!({ payload: { model: "claude-x" } }, f.ctx))
				.toEqual({ model: "claude-x", service_tier: "standard_only" });
			await f.commands.tier!.handler("bogus", f.ctx);
			expect(f.notices.at(-1)?.level).toBe("error");
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("session_tree restores branch overrides", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-tree-"));
		try {
			const f = await extensionHarness({
				cwd: dir,
				model: googleModel("gemini-x"),
				entries: [{ type: "custom", customType: "tier-state", data: { version: 2, overrides: { google: "priority" } } }],
			});
			await f.events.session_tree!({}, f.ctx);
			expect(f.statuses.at(-1)).toBe("· ⚡priority");
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("/tier global", () => {
	test("writes the trusted project config, preserving unknown keys; session state untouched", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-global-"));
		try {
			const path = projectConfig(dir, { futureKey: { nested: 1 }, tiers: { google: "flex" } });
			const f = await extensionHarness({ cwd: dir, model: googleModel("gemini-x") });
			await f.events.session_start!({}, f.ctx);
			await f.commands.tier!.handler("global priority", f.ctx);
			expect(f.notices.at(-1)?.message).toBe("Global google service tier: priority.");
			const written = readConfig(path);
			expect(written?.tiers).toEqual({ google: "priority" });
			expect((written as { futureKey?: unknown }).futureKey).toEqual({ nested: 1 });
			expect(f.entries).toEqual([]);
			await f.commands.tier!.handler("global off", f.ctx);
			expect(readConfig(path)?.tiers).toEqual({ google: "off" });
			expect(f.entries).toEqual([]);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("malformed config refuses the write and leaves the file alone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-globalbad-"));
		try {
			const path = join(dir, ".pi", "extensions", CONFIG_BASENAME);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "{broken");
			const f = await extensionHarness({ cwd: dir, model: googleModel("gemini-x") });
			await f.events.session_start!({}, f.ctx);
			await f.commands.tier!.handler("global flex", f.ctx);
			expect(f.notices.at(-1)?.level).toBe("error");
			expect(readFileSync(path, "utf8")).toBe("{broken");
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("project trust", () => {
	test("untrusted project tiers are ignored and global writes go to the global config", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fast-trust-"));
		try {
			projectConfig(dir, { tiers: { google: "flex" } });
			const f = await extensionHarness({ cwd: dir, model: googleModel("gemini-x"), trusted: false });
			await f.events.session_start!({}, f.ctx);
			expect(f.statuses.at(-1)).toBeUndefined();
			expect(await f.events.before_provider_request!({ payload: { model: "x" } }, f.ctx)).toBeUndefined();

			await f.commands.tier!.handler("global flex", f.ctx);
			const globalPath = join(testAgentDir, "extensions", CONFIG_BASENAME);
			expect(readConfig(globalPath)?.tiers).toEqual({ google: "flex" });
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("status key", () => {
	test("uses the fast-mode footer key", () => {
		expect(STATUS_KEY).toBe("fast-mode");
	});
});
