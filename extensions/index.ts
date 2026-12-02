/**
 * pi-fast-mode — ChatGPT subscription fast mode for Pi.
 *
 * Uses Pi's stock Responses and Codex transports to request priority processing
 * for supported subscription models. API keys on `openai` are excluded. On
 * public Responses, the reported tier takes precedence for pricing.
 *
 * Model selection is a three-part override, evaluated per request:
 *   supported = (built-in defaults ∪ allowlist) − blocklist
 * and the model's API must have an `ApiTierSpec`. Built-in defaults ship for
 * the OpenAI Codex models on the official fast-mode rate card; `allowlist`
 * adds models (e.g. custom models.json entries, or future spec'd providers);
 * `blocklist` excludes models you do not want tiered.
 *
 * Pricing is fail-closed. Fast mode applies only when the model has an
 * established fast-mode rate: a verified built-in rate-card entry or an
 * explicit `multipliers` config entry (`provider/model` → finite positive
 * multiplier). A model without one is never tiered and never priced from a
 * guessed multiplier; `/fast status` explains how to establish the rate.
 *
 * service_tier is not an OpenAI Responses-only concept (Anthropic and Gemini
 * have per-request tiers now), but only APIs with an ApiTierSpec participate;
 * un-spec'd APIs are never touched, even if they appear in the allowlist.
 *
 * Cost accounting: the displayed cost is recomputed from raw token counts ×
 * model.cost × the configured-basis Codex multiplier on terminal stream
 * events. Codex cache writes are excluded because
 * the Codex rate card does not charge for them. This is independent of pi-ai's
 * internal service-tier multiplier table, so it stays correct if pi-ai changes
 * its internals. Token counts are real and never modified.
 */

import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { calculateCost, clampThinkingLevel, createAssistantMessageEventStream, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { openAICodexResponsesApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	ModelThinkingLevel,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SERVICE_TIERS = ["priority", "flex", "default", "auto", "scale"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

/** Options accepted by pi-ai's Codex Responses implementation. */
export type CodexStreamOptions = SimpleStreamOptions & {
	serviceTier?: ServiceTier;
	reasoningEffort?: ModelThinkingLevel | "none";
	textVerbosity?: "low" | "medium" | "high";
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	toolChoice?: "auto" | "none" | "required";
};

export const CONFIG_BASENAME = "pi-fast-mode.json";
/** Stock provider eligible for the fast-mode stream overlay. */
export const CODEX_PROVIDER = "openai-codex";
// Footer statuses are rendered alphabetically by key; keep fast mode ahead of MCP.
export const STATUS_KEY = "fast-mode";
export const COMMAND_FAST = "fast";
export const SESSION_STATE_TYPE = "fast-mode-state";

export const BILLING_BASES = ["included-quota", "credits"] as const;
export type BillingBasis = (typeof BILLING_BASES)[number];

/**
 * Verified Fast rates by billing basis, keyed `provider/model`.
 * https://learn.chatgpt.com/docs/pricing#speed-multipliers (2026-11-19).
 * Credits includes purchased credits and Enterprise PAYG, not API-key billing.
 * GPT-5.x entries below are historical and require explicit allowlisting.
 */
const CODEX_FAST_MULTIPLIER: Readonly<Record<string, Readonly<Partial<Record<BillingBasis, number>>>>> = {
	"openai-codex/gpt-6.2-astra": { "included-quota": 2, credits: 2 },
	"openai-codex/gpt-6.2-sol": { "included-quota": 2, credits: 2 },
	"openai-codex/gpt-6-astra": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-6.1-sol": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-6.1-terra": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-6-sol": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-6-luna": { "included-quota": 2.5, credits: 2 },
	// The current Fast rate card no longer lists GPT-5.6.
	"openai-codex/gpt-5.6-sol": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-5.6-terra": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-5.6-luna": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-5.5": { "included-quota": 2.5, credits: 2 },
	"openai-codex/gpt-5.4": { "included-quota": 2 },
};

// ChatGPT subscription sharing draws on the same included usage/credits as Codex.
// API-key requests are excluded at dispatch; these are not API billing rates.
export const OFFICIAL_FAST_MULTIPLIER = {
	...CODEX_FAST_MULTIPLIER,
	...Object.fromEntries(Object.entries(CODEX_FAST_MULTIPLIER).map(([key, rate]) => [key.replace("openai-codex/", "openai/"), rate])),
};

/** Built-in supported models for the OpenAI Codex provider. */
export const DEFAULT_FAST_MODE_MODELS = [
	"openai-codex/gpt-6.2-astra",
	"openai-codex/gpt-6.2-sol",
	"openai-codex/gpt-6.1-sol",
	"openai-codex/gpt-6.1-terra",
	"openai-codex/gpt-6-astra",
	"openai-codex/gpt-6-sol",
	"openai-codex/gpt-6-luna",
] as const;

/** Request-tier and rate-card policy for one API. */
export interface ApiTierSpec {
	/** Provider whose models on `api` should receive the overlay. */
	provider: string;
	api: Api;
	/** Tiers this API accepts. openai-codex-responses accepts only `priority`. */
	supportedTiers: readonly ServiceTier[];
	/** Default `provider/model` allowlist entries shipped for this API. */
	defaultModels: readonly string[];
	/** Invoke the raw pi-ai stream for this API (no tier applied). */
	streamRaw: (
		model: Model<Api>,
		context: TranscriptContext,
		options: CodexStreamOptions,
	) => AssistantMessageEventStream;
}

export const CODEX_RESPONSES_SPEC: ApiTierSpec = {
	provider: CODEX_PROVIDER,
	api: "openai-codex-responses",
	supportedTiers: ["priority"],
	defaultModels: [...DEFAULT_FAST_MODE_MODELS],
	streamRaw: (model, context, options) =>
		openAICodexResponsesApi().stream(model as Model<"openai-codex-responses">, context, options),
};

export const OPENAI_RESPONSES_SPEC: ApiTierSpec = {
	provider: "openai",
	api: "openai-responses",
	supportedTiers: ["priority"],
	defaultModels: DEFAULT_FAST_MODE_MODELS.map(key => key.replace("openai-codex/", "openai/")),
	streamRaw: (model, context, options) =>
		openAIResponsesApi().stream(model as Model<"openai-responses">, context, options),
};

export const SPECS: readonly ApiTierSpec[] = [CODEX_RESPONSES_SPEC, OPENAI_RESPONSES_SPEC];

/** Accept the base URL forms that Pi turns into its stock Codex Responses URL. */
function isStockCodexEndpoint(baseUrl: string): boolean {
	const backend = "https://chatgpt.com/backend-api";
	const url = baseUrl.trim() ? baseUrl.replace(/\/+$/, "") : backend;
	return url === backend || url === `${backend}/codex` || url === `${backend}/codex/responses`;
}

/** Mirror Pi's direct ChatGPT token route, never apply subscription rates to API keys/proxies. */
function isOpenAISubscriptionRequest(model: Model<Api>, options: SimpleStreamOptions | undefined): boolean {
	if (model.baseUrl !== "https://api.openai.com/v1" || !options?.apiKey || options.apiKey.startsWith("sk-")) return false;
	const headers = { ...model.headers, ...options.headers };
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() === "authorization" && value !== `Bearer ${options.apiKey}`) return false;
	}
	return true;
}

export interface SupportedModel {
	provider: string;
	id: string;
}

/** Configured fast-mode rates: `provider/model` → finite positive multiplier. */
export type Multipliers = Record<string, number>;

export interface ConfigFile {
	/** Record /fast changes in each session's history. */
	persistState?: boolean;
	/** Default fast-mode state for new sessions. */
	active?: boolean;
	serviceTier?: ServiceTier;
	/** Estimate included subscription usage (default) or credits/Enterprise PAYG. */
	billingBasis?: BillingBasis;
	allowlist?: string[];
	blocklist?: string[];
	/** Absolute Fast multipliers; override either basis, without enabling a model. */
	multipliers?: Multipliers;
}

export interface ResolvedConfig {
	configPath: string;
	persistState: boolean;
	active: boolean;
	serviceTier: ServiceTier;
	billingBasis: BillingBasis;
	allowlist: SupportedModel[];
	blocklist: SupportedModel[];
	multipliers: Multipliers;
}

export interface RuntimeState {
	active: boolean;
	serviceTier: ServiceTier;
}

/** Per-request model membership and fast-mode rate policy. */
export interface FastModePolicy {
	billingBasis: BillingBasis;
	defaults: readonly SupportedModel[];
	allowlist: readonly SupportedModel[];
	blocklist: readonly SupportedModel[];
	multipliers: Multipliers;
}

type OpenAIServiceTierOptions = CodexStreamOptions;

const DEFAULT_CONFIG: Required<ConfigFile> = {
	persistState: true,
	active: false,
	serviceTier: "priority",
	billingBasis: "included-quota",
	allowlist: [],
	blocklist: [],
	multipliers: {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateFromSessionEntry(entry: unknown): RuntimeState | undefined {
	if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== SESSION_STATE_TYPE) return undefined;
	if (!isRecord(entry.data) || typeof entry.data.active !== "boolean" || !isServiceTier(entry.data.serviceTier)) {
		return undefined;
	}
	return { active: entry.data.active, serviceTier: entry.data.serviceTier };
}

/** Restore the latest fast-mode state on the active session branch. */
export function readSessionState(entries: readonly unknown[]): RuntimeState | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const state = stateFromSessionEntry(entries[index]);
		if (state) return state;
	}
	return undefined;
}

export function isServiceTier(value: unknown): value is ServiceTier {
	return typeof value === "string" && (SERVICE_TIERS as readonly string[]).includes(value);
}

export function parseModelKey(value: string): SupportedModel | undefined {
	const trimmed = value.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash).trim();
	const id = trimmed.slice(slash + 1).trim();
	return provider && id ? { provider, id } : undefined;
}

export function parseModels(value: unknown): SupportedModel[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const models = value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => parseModelKey(entry))
		.filter((entry): entry is SupportedModel => entry !== undefined);
	const seen = new Set<string>();
	return models.filter((model) => {
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Normalized `provider/model` keys, as stored in the config file. */
export function normalizeModelKeys(value: unknown): string[] | undefined {
	return parseModels(value)?.map((model) => `${model.provider}/${model.id}`);
}

/**
 * Normalize a configured `multipliers` map: `provider/model` keys with finite
 * positive multipliers only. Anything else is dropped rather than guessed at.
 */
export function parseMultipliers(value: unknown): Multipliers | undefined {
	if (!isRecord(value)) return undefined;
	const multipliers: Multipliers = {};
	for (const [key, multiplier] of Object.entries(value)) {
		const model = parseModelKey(key);
		if (!model || typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier <= 0) continue;
		multipliers[`${model.provider}/${model.id}`] = multiplier;
	}
	return multipliers;
}

export function configPaths(cwd: string, agentDir = getAgentDir()): { project: string; global: string } {
	return {
		project: join(cwd, CONFIG_DIR_NAME, "extensions", CONFIG_BASENAME),
		// Honor PI_CODING_AGENT_DIR like the rest of Pi instead of assuming ~/.pi/agent.
		global: join(agentDir, "extensions", CONFIG_BASENAME),
	};
}

export function readConfig(path: string): ConfigFile | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(parsed)) return {};
		const config: ConfigFile = {};
		if (typeof parsed.persistState === "boolean") config.persistState = parsed.persistState;
		if (typeof parsed.active === "boolean") config.active = parsed.active;
		if (isServiceTier(parsed.serviceTier)) config.serviceTier = parsed.serviceTier;
		if (typeof parsed.billingBasis === "string" && (BILLING_BASES as readonly string[]).includes(parsed.billingBasis)) {
			config.billingBasis = parsed.billingBasis as BillingBasis;
		}
		const allowlist = normalizeModelKeys(parsed.allowlist);
		if (allowlist !== undefined) config.allowlist = allowlist;
		const blocklist = normalizeModelKeys(parsed.blocklist);
		if (blocklist !== undefined) config.blocklist = blocklist;
		const multipliers = parseMultipliers(parsed.multipliers);
		if (multipliers !== undefined) config.multipliers = multipliers;
		return config;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[${STATUS_KEY}] Failed to read ${path}: ${message}`);
		return undefined;
	}
}

export function writeConfig(path: string, config: ConfigFile): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/**
 * Config payload for persisting the `/fast` toggle. Unknown file keys are
 * preserved verbatim so a toggle never strips keys this version does not
 * model; normalization still happens on the read path. Refuse to overwrite
 * malformed or unreadable configuration.
 */
function configForWrite(path: string, active: boolean): ConfigFile {
	if (!existsSync(path)) return { active };
	const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
	if (!isRecord(parsed)) throw new Error("Configuration must be a JSON object.");
	return { ...parsed, active } as ConfigFile;
}

export function resolveConfig(cwd: string, agentDir = getAgentDir(), trusted = true): ResolvedConfig {
	const paths = configPaths(cwd, agentDir);
	const globalConfig = readConfig(paths.global) ?? {};
	// An untrusted project must not steer tier eligibility or receive the /fast
	// write. Callers pass the session's project-trust decision explicitly.
	const projectConfig = trusted ? readConfig(paths.project) ?? {} : {};
	const merged: ConfigFile = { ...DEFAULT_CONFIG, ...globalConfig, ...projectConfig };
	return {
		configPath: trusted && existsSync(paths.project) ? paths.project : paths.global,
		persistState: merged.persistState ?? DEFAULT_CONFIG.persistState,
		active: merged.active ?? DEFAULT_CONFIG.active,
		serviceTier: merged.serviceTier ?? DEFAULT_CONFIG.serviceTier,
		billingBasis: merged.billingBasis ?? DEFAULT_CONFIG.billingBasis,
		allowlist: parseModels(merged.allowlist) ?? [],
		blocklist: parseModels(merged.blocklist) ?? [],
		multipliers: parseMultipliers(merged.multipliers) ?? {},
	};
}

export function getModelsForApi(specs: readonly ApiTierSpec[], api: Api | undefined): readonly ServiceTier[] {
	const spec = specs.find((entry) => entry.api === api);
	return spec?.supportedTiers ?? [];
}

function contains(list: readonly SupportedModel[], model: Pick<Model<Api>, "provider" | "id">): boolean {
	return list.some((entry) => entry.provider === model.provider && entry.id === model.id);
}

/** Merge every spec's built-in defaults and the configured rates into one policy. */
export function buildFastModePolicy(specs: readonly ApiTierSpec[], config: {
	billingBasis?: BillingBasis;
	allowlist?: readonly SupportedModel[];
	blocklist?: readonly SupportedModel[];
	multipliers?: Multipliers;
}): FastModePolicy {
	const defaults = specs
		.flatMap((spec) => spec.defaultModels)
		.map((key) => parseModelKey(key))
		.filter((entry): entry is SupportedModel => entry !== undefined);
	return {
		billingBasis: config.billingBasis ?? DEFAULT_CONFIG.billingBasis,
		defaults,
		allowlist: config.allowlist ?? [],
		blocklist: config.blocklist ?? [],
		multipliers: config.multipliers ?? {},
	};
}

/** Only models dispatched through an installed provider/API overlay can be tiered. */
export function isModelAllowed(
	model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined,
	specs: readonly ApiTierSpec[],
	policy: FastModePolicy,
): boolean {
	if (!model) return false;
	if (!specs.some(spec => spec.provider === model.provider && spec.api === model.api && spec.supportedTiers.length > 0)) return false;
	if (!contains(policy.defaults, model) && !contains(policy.allowlist, model)) return false;
	if (contains(policy.blocklist, model)) return false;
	return true;
}

/**
 * Established fast-mode rate for a model: an explicit `multipliers` config
 * entry (which may override the built-in card) or a verified built-in
 * rate-card entry for the configured basis. Undefined when no rate is
 * established — callers must fail closed rather than guess a multiplier.
 */
export function fastMultiplierFor(
	model: Pick<Model<Api>, "provider" | "id"> | undefined,
	policy: FastModePolicy,
): number | undefined {
	if (!model) return undefined;
	const key = `${model.provider}/${model.id}`;
	return policy.multipliers[key] ?? OFFICIAL_FAST_MULTIPLIER[key]?.[policy.billingBasis];
}

/** Fast mode for one model: request tier and explicit estimate basis/source. */
export interface FastModeResolution {
	tier: ServiceTier;
	billingBasis: BillingBasis;
	multiplierSource: "configured" | "official";
	/** Established fast-mode rate (built-in rate card or configured), never a guess. */
	multiplier: number;
}

/**
 * Resolve fast mode for this model, or undefined when it must not apply.
 * Fails closed: the tier is requested and priced only when the model is a
 * listed, unblocked member of a spec'd provider/API with an established
 * fast-mode rate.
 */
export function resolveFastMode(
	model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined,
	state: RuntimeState,
	specs: readonly ApiTierSpec[],
	policy: FastModePolicy,
): FastModeResolution | undefined {
	if (!state.active || !model) return undefined;
	if (!isModelAllowed(model, specs, policy)) return undefined;
	const multiplier = fastMultiplierFor(model, policy);
	if (multiplier === undefined) return undefined;
	const tiers = getModelsForApi(specs, model.api);
	if (!tiers.includes(state.serviceTier)) return undefined;
	return {
		tier: state.serviceTier,
		multiplier,
		billingBasis: policy.billingBasis,
		multiplierSource: policy.multipliers[`${model.provider}/${model.id}`] === undefined ? "official" : "configured",
	};
}

interface CostableUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	cost: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number; total: number }>;
}

/**
 * Recompute displayed fast-mode cost: pi-ai's `calculateCost` is idempotent — it
 * reads only raw token counts and `model.cost`, never the previously stored
 * cost — so re-running it cleanly replaces any prior (multiplied) pricing, then
 * the established multiplier is applied. This depends on `model.cost`
 * and pi-ai's tier logic, not on pi-ai's internal multiplier table.
 * Own only the stock stream's terminal pricing, before downstream usage
 * adjustments (e.g. message_end). Never reprice finalized session messages.
 */
export function applyFastModePricing(model: Model<Api>, usage: CostableUsage, multiplier: number): void {
	calculateCost(model as never, usage as never);
	// Codex does not charge for cache writes, even when the shared model metadata
	// contains an API cache-write rate.
	usage.cost.cacheWrite = 0;
	usage.cost.input = (usage.cost.input ?? 0) * multiplier;
	usage.cost.output = (usage.cost.output ?? 0) * multiplier;
	usage.cost.cacheRead = (usage.cost.cacheRead ?? 0) * multiplier;
	usage.cost.total = (usage.cost.input ?? 0) + (usage.cost.output ?? 0) + (usage.cost.cacheRead ?? 0) + (usage.cost.cacheWrite ?? 0);
}

function withUsage(msg: unknown): CostableUsage | undefined {
	const usage = (msg as { usage?: unknown })?.usage as CostableUsage | undefined;
	if (!usage || typeof usage.input !== "number" || !usage.cost) return undefined;
	return usage;
}

function scaleEventUsage(event: AssistantMessageEvent, model: Model<Api>, multiplier: number): void {
	if (event.type === "done") {
		const usage = withUsage(event.message);
		if (usage) applyFastModePricing(model, usage, multiplier);
	} else if (event.type === "error") {
		const usage = withUsage(event.error);
		if (usage) applyFastModePricing(model, usage, multiplier);
	}
}

function terminalMessage(event: AssistantMessageEvent): AssistantMessage | undefined {
	if (event.type === "done") return event.message;
	if (event.type === "error") return event.error;
	return undefined;
}

/**
 * Wrap the raw stream, forwarding every event unchanged but recomputing the
 * fast-mode cost on the terminal done/error events.
 */
function createStreamErrorMessage(model: Model<Api>, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error" as const,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

export function withFastModePricing(
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	multiplier: number | (() => number | undefined),
): AssistantMessageEventStream {
	// Undefined leaves the stock price intact when the server used another tier.
	// Even 1× must replace the raw provider's own priority multiplier.
	const out = createAssistantMessageEventStream();
	void (async () => {
		try {
			let final: AssistantMessage | undefined;
			for await (const event of stream) {
				const rate = typeof multiplier === "function" ? multiplier() : multiplier;
				if (rate !== undefined) scaleEventUsage(event, model, rate);
				out.push(event);
				final = terminalMessage(event) ?? final;
			}
			// The forwarded terminal event already resolved `out` to the same
			// message. Ending from that event instead of `stream.result()` avoids
			// depending on a result promise a source can leave unresolved.
			if (final) {
				out.end(final);
				return;
			}
			// A source that ends without a terminal event would otherwise leave
			// result() pending forever. Surface it as an error, like a throw.
			const message = createStreamErrorMessage(model, new Error("Stream ended without a done or error event"));
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		} catch (error) {
			// pi-ai streams resolve result() only via a terminal event; surface the
			// failure as one so consumers never hang on an unresolved result.
			const message = createStreamErrorMessage(model, error);
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		}
	})();
	return out;
}

/**
 * Rebuild request options for the raw Codex stream: forward the caller's
 * options, keep reasoning as a concrete effort (mirroring pi-ai's streamSimple),
 * and add `serviceTier` only when a tier applies for this model. The Codex
 * request body has no token-limit field, so a forwarded maxTokens has no effect.
 */
export function buildFullOpenAIOptions(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
	serviceTier: ServiceTier | undefined,
): OpenAIServiceTierOptions {
	const result: OpenAIServiceTierOptions = { ...options };
	// Pi's legacy provider composer routes both `stream()` and `streamSimple()`
	// through this wrapper, so preserve an API-specific `reasoningEffort` from a
	// `stream()` caller and only derive the effort from the provider-neutral
	// `reasoning` option when it is present.
	if (options?.reasoning !== undefined) {
		const clampedReasoning = clampThinkingLevel(model, options.reasoning);
		result.reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;
	}
	if (serviceTier) result.serviceTier = serviceTier;
	return result;
}

function getConfigCwd(ctx: ExtensionContext): string {
	return ctx.cwd || process.cwd();
}

export function statusText(
	model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined,
	state: RuntimeState,
	specs: readonly ApiTierSpec[],
	policy: FastModePolicy,
): string {
	const resolution = resolveFastMode(model, state, specs, policy);
	if (!resolution) {
		// Keep the footer quiet for inactive or non-tierable models. The active model
		// and provider already identify the current context, while /fast status can
		// still explain why fast mode did not apply when explicitly requested.
		return "";
	}
	return "⚡FAST";
}

/** Plain request policy only: registered streams never retain extension contexts. */
interface FastModeSession {
	id: string;
	state: RuntimeState;
	policy: FastModePolicy;
}

interface FastModeOverlay {
	inDispatchPath(): boolean;
	release(): void;
}

const COMPACTION_STREAM_OBSERVER = Symbol.for("@nijaru/pi-provider-compaction/stream-observer");
const FAST_OVERLAYS = Symbol.for("@nijaru/pi-fast-mode/overlays-v1");
const shared = globalThis as typeof globalThis & {
	[FAST_OVERLAYS]?: WeakMap<Function, (session: FastModeSession) => FastModeOverlay>;
};
// Registry facades and extension module instances can share one provider slot.
const sharedOverlays = shared[FAST_OVERLAYS] ??= new WeakMap();

interface CompactionStreamObserver {
	delegate: unknown;
	release(): void;
}

/** One trusted first-party observer, not an arbitrary middleware chain. */
function compactionObserver(stream: unknown): CompactionStreamObserver | undefined {
	if (typeof stream !== "function") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(stream, COMPACTION_STREAM_OBSERVER);
	if (descriptor?.enumerable !== false) return undefined;
	const marker: unknown = descriptor.value;
	if (!isRecord(marker) || typeof marker.delegate !== "function" || typeof marker.release !== "function") return undefined;
	return marker as unknown as CompactionStreamObserver;
}

/**
 * Pi 1.2 registration replaces owners, it does not compose middleware. Only
 * install over the stock stream; custom/native owners and mutable legacy
 * catalogs must be left intact. Never promote an effective composed provider
 * to a native base (models.json would be applied twice and model headers lost).
 */
function installFastModeOverlay(
	registry: ModelRegistry,
	session: FastModeSession,
	spec: ApiTierSpec,
): FastModeOverlay {
	const original = registry.getRegisteredProviderConfig(spec.provider);
	const sessions = new Set<FastModeSession>();
	const inDispatchPath = () => {
		const current = registry.getRegisteredProviderConfig(spec.provider);
		return !registry.getRegisteredNativeProvider(spec.provider) && current?.api === spec.api &&
			(current.streamSimple === streamSimple || compactionObserver(current.streamSimple)?.delegate === streamSimple);
	};
	const streamSimple = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
		if (spec.provider === "openai" && !isOpenAISubscriptionRequest(model, options)) {
			// Pi's legacy overlay merges full/simple calls. Keep ordinary API-key
			// calls on stock simple normalization; explicit API-specific options
			// still need the full stream so reasoning effort and tiers survive.
			const full = options as CodexStreamOptions | undefined;
			const apiOptions = full?.reasoningEffort !== undefined || full?.reasoningSummary !== undefined || full?.serviceTier !== undefined;
			return apiOptions
				? spec.streamRaw(model, context, buildFullOpenAIOptions(model, options, undefined))
				: openAIResponsesApi().streamSimple(model as Model<"openai-responses">, context, options);
		}
		// Use the dispatched URL after Pi's auth and endpoint resolution. A custom
		// Codex endpoint keeps stock transport/options, but gets no Fast overlay.
		const eligibleEndpoint = spec.provider !== CODEX_PROVIDER || isStockCodexEndpoint(model.baseUrl);
		const owners = options?.sessionId === undefined ? [] : [...sessions].filter(owner => owner.id === options.sessionId);
		const owner = owners.length === 1 ? owners[0] : undefined;
		const resolution = owner && eligibleEndpoint && inDispatchPath() ? resolveFastMode(model, owner.state, SPECS, owner.policy) : undefined;
		const fullOptions = buildFullOpenAIOptions(model, options, resolution?.tier);
		let reportedTier: string | undefined;
		// Public Responses reports the processing tier. Legacy Codex can report
		// "default" even for Fast requests; retain Pi's Codex interpretation there.
		if (resolution && spec.provider === "openai") {
			fullOptions.onProviderStreamEvent = async (event, requestModel) => {
				if (isRecord(event) && isRecord(event.response) && typeof event.response.service_tier === "string") {
					reportedTier = event.response.service_tier;
				}
				await options?.onProviderStreamEvent?.(event, requestModel);
			};
		}
		const stream = spec.streamRaw(model, context, fullOptions);
		return resolution ? withFastModePricing(stream, model, () =>
			reportedTier === undefined || reportedTier === "priority" || reportedTier === "fast" ? resolution.multiplier : undefined,
		) : stream;
	};
	registry.registerProvider(spec.provider, { api: spec.api, streamSimple });
	const acquire = (owner: FastModeSession): FastModeOverlay => {
		sessions.add(owner);
		return { inDispatchPath, release: () => release(owner) };
	};
	function release(owner: FastModeSession): void {
		if (!sessions.delete(owner) || sessions.size) return;
		const current = registry.getRegisteredProviderConfig(spec.provider);
		// The observer restores its exact delegate while preserving later config.
		// Recheck afterward: neither release may remove another owner's slot.
		const observer = compactionObserver(current?.streamSimple);
		if (observer?.delegate === streamSimple) observer.release();
		if (!inDispatchPath() || registry.getRegisteredProviderConfig(spec.provider)?.streamSimple !== streamSimple) return;
		const restored = { ...registry.getRegisteredProviderConfig(spec.provider) };
		delete restored.streamSimple;
		if (original?.api === undefined) delete restored.api;
		else restored.api = original.api;
		// Undefined fields do not remove a legacy registration's values.
		registry.unregisterProvider(spec.provider);
		if (Object.keys(restored).length) registry.registerProvider(spec.provider, restored);
	}
	sharedOverlays.set(streamSimple, acquire);
	return acquire(session);
}

export default function piFastMode(pi: ExtensionAPI): void {
	let config: ResolvedConfig = resolveConfig(process.cwd(), getAgentDir(), false);
	let state: RuntimeState = { active: config.active, serviceTier: config.serviceTier };
	let session: FastModeSession | undefined;
	const overlays = new Map<string, FastModeOverlay>();
	let registry: ModelRegistry | undefined;
	let sessionId: string | undefined;
	let unregisterCleanup: (() => void) | undefined;

	function cleanup(): void {
		if (session) session.state = { ...session.state, active: false };
		for (const overlay of overlays.values()) overlay.release();
		overlays.clear();
		session = undefined;
		registry = undefined;
		sessionId = undefined;
		unregisterCleanup?.();
		unregisterCleanup = undefined;
	}

	function syncOverlays(ctx: ExtensionContext, policy: FastModePolicy): void {
		const id = ctx.sessionManager.getSessionId();
		if (registry !== ctx.modelRegistry || sessionId !== id) {
			cleanup();
			registry = ctx.modelRegistry;
			sessionId = id;
			// SDK dispose() calls this even without session_shutdown. Remove only
			// our own stream and unregister the cleanup itself, idempotently.
			unregisterCleanup = registerSessionResourceCleanup(disposedId => {
				if (disposedId === undefined || disposedId === sessionId) cleanup();
			});
		}
		session ??= { id, state, policy };
		Object.assign(session, { state, policy });
		// Keep the stock overlay as a no-op while off so compaction can observe
		// ordinary Codex requests without losing its delegate on /fast toggles.
		for (const spec of SPECS) {
			if (overlays.get(spec.provider)?.inDispatchPath()) continue;
			// Keep displaced handles: a temporary wrapper may restore our exact
			// stream, which must remain recoverable and releasable on disposal.
			const legacy = registry.getRegisteredProviderConfig(spec.provider);
			if (registry.getRegisteredNativeProvider(spec.provider) || (legacy?.api !== undefined && legacy.api !== spec.api)) continue;
			const delegate = compactionObserver(legacy?.streamSimple)?.delegate ?? legacy?.streamSimple;
			const acquire = typeof delegate === "function" ? sharedOverlays.get(delegate) : undefined;
			if (!acquire && (legacy?.streamSimple || legacy?.refreshModels || legacy?.oauth?.modifyModels)) continue;
			overlays.get(spec.provider)?.release();
			// Eligibility follows the dispatched session and model, not the UI selection.
			overlays.set(spec.provider, acquire ? acquire(session) : installFastModeOverlay(registry, session, spec));
		}
	}

	function refreshConfig(ctx: ExtensionContext): ResolvedConfig {
		config = resolveConfig(getConfigCwd(ctx), getAgentDir(), ctx.isProjectTrusted());
		return config;
	}

	function appendSessionState(): void {
		if (!config.persistState) return;
		pi.appendEntry(SESSION_STATE_TYPE, { ...state });
	}

	function restoreSessionState(ctx: ExtensionContext, reason: string | undefined): void {
		const entries = ctx.sessionManager.getEntries();
		const saved = config.persistState ? readSessionState(ctx.sessionManager.getBranch()) : undefined;
		const contextEntries = ctx.sessionManager.buildContextEntries?.() ?? entries;
		const hasConversation = contextEntries.some(
			(entry) =>
				isRecord(entry) &&
				(entry.type === "message" ||
					entry.type === "custom_message" ||
					entry.type === "compaction" ||
					entry.type === "branch_summary"),
		);
		if (saved) {
			state = saved;
			return;
		}

		// A global default applies only to a new/empty session. An existing
		// session created before this extension recorded state stays off rather
		// than being changed retroactively by the global config.
		state = {
			active: reason === "new" || !hasConversation ? config.active : false,
			serviceTier: config.serviceTier,
		};
		appendSessionState();
	}

	async function subscriptionSelected(ctx: ExtensionContext): Promise<boolean> {
		const model = ctx.model;
		if (model?.provider !== "openai" && model?.provider !== CODEX_PROVIDER) return true;
		// Keep the ownership diagnostic for Codex when someone else controls dispatch.
		if (model.provider === CODEX_PROVIDER && !selectedOverlayInstalled(ctx)) return true;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) return false;
		const baseUrl = auth.baseUrl ?? model.baseUrl;
		return model.provider === CODEX_PROVIDER
			? isStockCodexEndpoint(baseUrl)
			: isOpenAISubscriptionRequest({ ...model, baseUrl }, auth);
	}

	function selectedOverlayInstalled(ctx: ExtensionContext): boolean {
		return !!ctx.model && overlays.get(ctx.model.provider)?.inDispatchPath() === true;
	}

	async function updateStatus(ctx: ExtensionContext): Promise<void> {
		const policy = buildFastModePolicy(SPECS, config);
		syncOverlays(ctx, policy);
		const model = ctx.model, owner = session;
		const candidate = selectedOverlayInstalled(ctx) && resolveFastMode(model, state, SPECS, policy) !== undefined;
		const subscription = candidate && await subscriptionSelected(ctx);
		if (session !== owner || ctx.model !== model || registry !== ctx.modelRegistry) return;
		const installed = selectedOverlayInstalled(ctx) && subscription;
		const text = statusText(model, state, installed ? SPECS : [], policy);
		ctx.ui.setStatus(STATUS_KEY, text ? `· ${text}` : undefined);
	}

	async function notifyStatus(ctx: ExtensionContext, reason: "toggle" | "status" | "startup"): Promise<void> {
		const model = ctx.model, owner = session;
		const subscription = await subscriptionSelected(ctx);
		if (session !== owner || ctx.model !== model || registry !== ctx.modelRegistry) return;
		const policy = buildFastModePolicy(SPECS, config);
		const resolution = subscription ? resolveFastMode(model, state, SPECS, policy) : undefined;
		const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
		const notify = (message: string, level: "info" | "warning" = "info") => ctx.ui.notify(message, level);
		if (resolution && !selectedOverlayInstalled(ctx)) {
			notify(
				`Fast mode is on, but inactive: another provider or stream owns ${ctx.model?.provider}. This extension is not applying a priority tier or fast-mode pricing. Disable the competing provider extension and reload to use /fast.`,
				"warning",
			);
			return;
		}
		if (resolution) {
			if (reason !== "startup") notify("Fast mode on.");
			return;
		}
		if (state.active) {
			const tiers = ctx.model ? getModelsForApi(SPECS, ctx.model.api) : [];
			if (ctx.model && tiers.length > 0 && !tiers.includes(state.serviceTier)) {
				notify(
					`Fast mode is on, but the configured service tier "${state.serviceTier}" is not accepted by ${ctx.model.api}. Supported: ${tiers.join(", ")}.`,
					"warning",
				);
				return;
			}
			if (ctx.model && isModelAllowed(ctx.model, SPECS, policy) && fastMultiplierFor(ctx.model, policy) === undefined) {
				notify(
					`Fast mode is on, but ${modelKey} has no established fast-mode rate for ${policy.billingBasis}, so priority was not requested and cost would be guesswork. Verify the model's fast-mode multiplier on the OpenAI Codex rate card, then set "multipliers": { "${modelKey}": <multiplier> } in ${config.configPath}.`,
					"warning",
				);
				return;
			}
			if (reason !== "startup") notify(subscription
				? `Fast mode is on, but unavailable for ${modelKey}.`
				: model?.provider === CODEX_PROVIDER
					? "Fast mode is unavailable for this connection. Use the stock ChatGPT Codex endpoint."
					: "Fast mode is unavailable for this connection. Use OpenAI’s ChatGPT subscription login; API keys receive no Fast tier or usage multiplier.");
			return;
		}
		if (reason !== "startup") notify("Fast mode off.");
	}

	async function setActive(ctx: ExtensionContext, active: boolean): Promise<void> {
		const previousConfig = config;
		refreshConfig(ctx);
		try {
			writeConfig(config.configPath, configForWrite(config.configPath, active));
		} catch {
			const path = config.configPath;
			config = previousConfig;
			ctx.ui.notify(`Fast mode unchanged: could not save ${path}. Check its JSON and file permissions.`, "error");
			return;
		}
		state = { ...state, active };
		appendSessionState();
		refreshConfig(ctx);
		await updateStatus(ctx);
		await notifyStatus(ctx, "toggle");
	}

	pi.registerCommand(COMMAND_FAST, {
		description: "Toggle ChatGPT fast mode; /fast [on|off|status]",
		getArgumentCompletions: (prefix) => {
			const values = ["on", "off", "status"];
			const items = values.filter((value) => value.startsWith(prefix.trim().toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (!arg) return setActive(ctx, !state.active);
			if (arg === "on") return setActive(ctx, true);
			if (arg === "off") return setActive(ctx, false);
			if (arg === "status") {
				refreshConfig(ctx);
				await updateStatus(ctx);
				return notifyStatus(ctx, "status");
			}
			ctx.ui.notify("Usage: /fast [on|off|status]", "error");
		},
	});

	pi.on("session_start", async (event, ctx) => {
		refreshConfig(ctx);
		restoreSessionState(ctx, event.reason);
		await updateStatus(ctx);
		if (state.active) await notifyStatus(ctx, "startup");
	});

	pi.on("session_tree", async (_event, ctx) => {
		refreshConfig(ctx);
		const saved = config.persistState ? readSessionState(ctx.sessionManager.getBranch()) : undefined;
		if (saved) {
			state = saved;
		} else if (config.persistState) {
			state = { active: false, serviceTier: config.serviceTier };
		}
		await updateStatus(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.on("turn_start", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.on("before_provider_request", (_event, ctx) => {
		// The request already has its auth and payload. Only check late ownership
		// changes here; do not resolve credentials again for an in-flight request.
		if (!selectedOverlayInstalled(ctx)) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		cleanup();
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
