/**
 * Pure tier core: validation, layering, eligibility, payload application,
 * session-state parsing. No Pi APIs, no IO — table-tested in tests/core.test.ts.
 *
 * Layers, highest first: session override → `--service-tier` process tiers →
 * config tiers. Absence at every layer means "provider default" (write
 * nothing); an explicit `off` at any layer masks everything below it.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
	OFFICIAL_FAST_MULTIPLIER,
	SPECS,
	isTierSelection,
	isValidTierFor,
	type BillingBasis,
	type ProviderId,
	type ProviderSpec,
	type TierName,
	type TierSelection,
} from "./specs.ts";

// ---------------------------------------------------------------------------
// Model keys and configured rates

export interface SupportedModel {
	provider: string;
	id: string;
}

export type Multipliers = Record<string, number>;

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
		.map(parseModelKey)
		.filter((entry): entry is SupportedModel => entry !== undefined);
	const seen = new Set<string>();
	return models.filter((model) => {
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function normalizeModelKeys(value: unknown): string[] | undefined {
	return parseModels(value)?.map((model) => `${model.provider}/${model.id}`);
}

/** Finite positive `provider/model` → multiplier entries only; the rest is dropped. */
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

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contains(list: readonly SupportedModel[], model: Pick<Model<Api>, "provider" | "id">): boolean {
	return list.some((entry) => entry.provider === model.provider && entry.id === model.id);
}

// ---------------------------------------------------------------------------
// Policy (subscription eligibility + rates)

export interface TierPolicy {
	billingBasis: BillingBasis;
	defaults: readonly SupportedModel[];
	allowlist: readonly SupportedModel[];
	blocklist: readonly SupportedModel[];
	multipliers: Multipliers;
}

const DEFAULT_SUBSCRIPTION_MODELS: readonly SupportedModel[] = SPECS
	.flatMap((spec) => spec.defaultModels)
	.map(parseModelKey)
	.filter((entry): entry is SupportedModel => entry !== undefined);

export function buildTierPolicy(config: {
	billingBasis?: BillingBasis;
	allowlist?: readonly SupportedModel[];
	blocklist?: readonly SupportedModel[];
	multipliers?: Multipliers;
}): TierPolicy {
	const defaults = DEFAULT_SUBSCRIPTION_MODELS;
	return {
		billingBasis: config.billingBasis ?? "included-quota",
		defaults,
		allowlist: config.allowlist ?? [],
		blocklist: config.blocklist ?? [],
		multipliers: config.multipliers ?? {},
	};
}

/** Subscription membership: (built-in defaults ∪ allowlist) − blocklist, on a spec'd provider/API. */
export function isSubscriptionModelAllowed(
	model: Pick<Model<Api>, "provider" | "id" | "api"> | undefined,
	policy: TierPolicy,
): boolean {
	if (!model) return false;
	const spec = SPECS.find((entry) => entry.provider === model.provider && entry.api === model.api);
	if (!spec?.subscriptionTiers?.length) return false;
	if (contains(policy.blocklist, model)) return false;
	return contains(policy.defaults, model) || contains(policy.allowlist, model);
}

/** Established subscription rate: configured override or verified rate-card entry. Never guessed. */
export function subscriptionMultiplierFor(
	model: Pick<Model<Api>, "provider" | "id"> | undefined,
	policy: TierPolicy,
): number | undefined {
	if (!model) return undefined;
	const key = `${model.provider}/${model.id}`;
	return policy.multipliers[key] ?? OFFICIAL_FAST_MULTIPLIER[key]?.[policy.billingBasis];
}

// ---------------------------------------------------------------------------
// Auth classification (native specs)

export type AuthClass = "subscription" | "api-key" | "unknown";

const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

/** Accept the base URL forms Pi turns into its stock Codex Responses URL. */
export function isStockCodexEndpoint(baseUrl: string): boolean {
	const backend = "https://chatgpt.com/backend-api";
	const url = baseUrl.trim() ? baseUrl.replace(/\/+$/, "") : backend;
	return url === backend || url === `${backend}/codex` || url === `${backend}/codex/responses`;
}

function hasConflictingAuthorization(
	options: { apiKey?: string; headers?: Record<string, unknown> } | undefined,
): boolean {
	if (!options?.apiKey) return false;
	for (const [name, value] of Object.entries(options.headers ?? {})) {
		if (name.toLowerCase() === "authorization" && value !== `Bearer ${options.apiKey}`) return true;
	}
	return false;
}

/**
 * Classify a native-spec request by auth, mirroring Pi's own routing:
 * Codex is subscription-only on the stock endpoint; on `openai`, a non-`sk-`
 * token at the public API URL is the ChatGPT subscription login, an `sk-`
 * key there is a plain API key, and anything else (proxies, conflicting
 * headers) is unknown and receives no tier.
 */
export function classifyNativeAuth(
	spec: ProviderSpec,
	model: Pick<Model<Api>, "baseUrl">,
	options: { apiKey?: string; headers?: Record<string, unknown> } | undefined,
): AuthClass {
	if (spec.provider === "openai-codex") {
		if (options?.apiKey?.startsWith("sk-")) return "api-key";
		return isStockCodexEndpoint(model.baseUrl) ? "subscription" : "unknown";
	}
	if (spec.provider !== "openai") return "unknown";
	if (model.baseUrl !== OPENAI_API_BASE_URL || !options?.apiKey) return "unknown";
	if (hasConflictingAuthorization(options)) return "unknown";
	return options.apiKey.startsWith("sk-") ? "api-key" : "subscription";
}

// ---------------------------------------------------------------------------
// Layering and resolution

/** Parsed `--service-tier` process tiers. `off` masks every provider. */
export type ProcessTiers =
	| { kind: "off" }
	| { kind: "tiers"; tiers: Partial<Record<ProviderId, TierName>> };

export interface TierLayers {
	session: Partial<Record<ProviderId, TierSelection>>;
	process?: ProcessTiers;
	config: Partial<Record<ProviderId, TierSelection>>;
}

export type Pricing =
	| { kind: "verified"; multiplier: number; billingBasis: BillingBasis; source: "configured" | "official" }
	| { kind: "none" };

export type TierResolution =
	| { tier: TierName; pricing: Pricing }
	| { explicitOff: true };

/**
 * The winning selection for a provider. `explicit` is true when a layer
 * positively decided (including `off`, and a process flag that omits the
 * provider); absence means inherit the provider default and write nothing.
 */
export function resolveSelection(
	layers: TierLayers,
	provider: ProviderId,
): { selection: TierSelection; explicit: boolean } | undefined {
	const session = layers.session[provider];
	if (session !== undefined) return { selection: session, explicit: true };
	if (layers.process) {
		if (layers.process.kind === "off") return { selection: "off", explicit: true };
		const processTier = layers.process.tiers[provider];
		// A process flag replaces config wholesale: omitted providers stay off.
		return processTier !== undefined
			? { selection: processTier, explicit: true }
			: { selection: "off", explicit: true };
	}
	const configured = layers.config[provider];
	if (configured !== undefined) return { selection: configured, explicit: configured === "off" };
	return undefined;
}

/**
 * Resolve the tier to write for one request, or `undefined` to write nothing.
 * Eligibility and pricing are fail-closed: a subscription model without an
 * established rate, an unknown auth class on a native spec, or a tier the
 * spec rejects for this request class all resolve to nothing (or, for an
 * explicit `off`, to an instruction to strip).
 */
export function resolveTier(
	spec: ProviderSpec,
	model: Pick<Model<Api>, "provider" | "id" | "api">,
	auth: AuthClass,
	layers: TierLayers,
	policy: TierPolicy,
): TierResolution | undefined {
	const resolved = resolveSelection(layers, spec.provider);
	if (!resolved) return undefined;
	if (resolved.selection === "off") return { explicitOff: true };
	const tier = resolved.selection;
	if (!spec.tiers.includes(tier)) return undefined;

	if (spec.strategy === "payload") {
		if (model.provider !== spec.provider || model.api !== spec.api) return undefined;
		return { tier, pricing: { kind: "none" } };
	}

	// Native specs: subscription requests only. API-key and unknown-auth
	// requests keep stock handling — no tier, no multiplier.
	if (auth !== "subscription") return undefined;
	if (!spec.subscriptionTiers?.includes(tier)) return undefined;
	if (!isSubscriptionModelAllowed(model, policy)) return undefined;
	const multiplier = subscriptionMultiplierFor(model, policy);
	if (multiplier === undefined) return undefined;
	return {
		tier,
		pricing: {
			kind: "verified",
			multiplier,
			billingBasis: policy.billingBasis,
			source: policy.multipliers[`${model.provider}/${model.id}`] === undefined ? "official" : "configured",
		},
	};
}

/** `/fast` toggle target: the spec's fast tier, or `off` when already there. */
export function toggledSelection(
	current: TierResolution | undefined,
	spec: ProviderSpec,
): TierSelection {
	return current && "tier" in current && current.tier === spec.fastTier ? "off" : spec.fastTier;
}

// ---------------------------------------------------------------------------
// Payload application (payload specs, and the native explicit-off guard)

const VERTEX_TIER_HEADER = "X-Vertex-AI-LLM-Shared-Request-Type";

function stripHeader(headers: Record<string, unknown>, name: string): Record<string, unknown> {
	const target = name.toLowerCase();
	const next: Record<string, unknown> = {};
	for (const [key, entryValue] of Object.entries(headers)) {
		if (key.toLowerCase() !== target) next[key] = entryValue;
	}
	return next;
}

function stripPayloadTier(spec: ProviderSpec, payload: Record<string, unknown>): Record<string, unknown> {
	if (spec.provider === "google") {
		const config = isRecord(payload.config) ? { ...payload.config } : {};
		delete config.serviceTier;
		return { ...payload, config };
	}
	if (spec.provider === "google-vertex") {
		// Vertex selects tiers by header; a body serviceTier is rejected/ignored.
		const { serviceTier: _removed, ...restPayload } = payload;
		const config = isRecord(payload.config) ? payload.config : {};
		const { serviceTier: _removedConfig, httpOptions: rawHttpOptions, ...restConfig } = config;
		const httpOptions = isRecord(rawHttpOptions) ? rawHttpOptions : undefined;
		const headers = isRecord(httpOptions?.headers)
			? stripHeader(httpOptions.headers, VERTEX_TIER_HEADER)
			: undefined;
		return {
			...restPayload,
			config: {
				...restConfig,
				...(httpOptions ? { httpOptions: { ...httpOptions, ...(headers ? { headers } : {}) } } : {}),
			},
		};
	}
	const next = { ...payload };
	delete next.service_tier;
	return next;
}

function setPayloadTier(spec: ProviderSpec, payload: Record<string, unknown>, tier: TierName): Record<string, unknown> {
	const value = spec.wireValue?.[tier] ?? tier;
	if (spec.provider === "google") {
		return { ...payload, config: { ...(isRecord(payload.config) ? payload.config : {}), serviceTier: value } };
	}
	if (spec.provider === "google-vertex") {
		const config = isRecord(payload.config) ? payload.config : {};
		const { serviceTier: _removed, ...restConfig } = config;
		const httpOptions = isRecord(config.httpOptions) ? config.httpOptions : {};
		const headers = isRecord(httpOptions.headers) ? httpOptions.headers : {};
		return {
			...payload,
			config: {
				...restConfig,
				httpOptions: { ...httpOptions, headers: { ...stripHeader(headers, VERTEX_TIER_HEADER), [VERTEX_TIER_HEADER]: value } },
			},
		};
	}
	return { ...payload, service_tier: value };
}

/**
 * Apply a resolution to a built payload. Returns `undefined` when the
 * payload already says the right thing (or nothing should be written).
 */
/** The tier currently written on a payload, per spec shape; undefined if absent. */
function payloadTierValue(spec: ProviderSpec, payload: Record<string, unknown>): unknown {
	if (spec.provider === "google") {
		return isRecord(payload.config) ? payload.config.serviceTier : undefined;
	}
	if (spec.provider === "google-vertex") {
		const config = isRecord(payload.config) ? payload.config : {};
		const httpOptions = isRecord(config.httpOptions) ? config.httpOptions : {};
		const headers = isRecord(httpOptions.headers) ? httpOptions.headers : {};
		for (const [name, value] of Object.entries(headers)) {
			if (name.toLowerCase() === VERTEX_TIER_HEADER.toLowerCase()) return value;
		}
		return undefined;
	}
	return payload.service_tier;
}

function payloadHasTier(spec: ProviderSpec, payload: Record<string, unknown>): boolean {
	if (spec.provider === "google-vertex") {
		if (payloadTierValue(spec, payload) !== undefined) return true;
		const config = isRecord(payload.config) ? payload.config : {};
		return config.serviceTier !== undefined;
	}
	return payloadTierValue(spec, payload) !== undefined;
}

/**
 * Apply a resolution to a built payload. Returns `undefined` when the
 * payload already says the right thing (or nothing should be written).
 * Equality is tested by reading the tier slot, never by serializing the
 * payload -- payloads carry the full conversation context.
 */
export function applyPayloadTier(
	spec: ProviderSpec,
	payload: unknown,
	resolution: TierResolution | undefined,
): Record<string, unknown> | undefined {
	if (!isRecord(payload)) return undefined;
	if (!resolution) return undefined;
	if ("explicitOff" in resolution) {
		return payloadHasTier(spec, payload) ? stripPayloadTier(spec, payload) : undefined;
	}
	const desired = spec.wireValue?.[resolution.tier] ?? resolution.tier;
	if (payloadTierValue(spec, payload) === desired) {
		if (spec.provider !== "google-vertex") return undefined;
		const config = isRecord(payload.config) ? payload.config : {};
		if (config.serviceTier === undefined) return undefined;
	}
	return setPayloadTier(spec, payload, resolution.tier);
}

// ---------------------------------------------------------------------------
// Session state

export const SESSION_STATE_TYPE = "tier-state";
export const LEGACY_SESSION_STATE_TYPE = "fast-mode-state";

export type SessionOverrides = Partial<Record<ProviderId, TierSelection>>;

function parseOverrides(data: Record<string, unknown>): SessionOverrides | undefined {
	if (!isRecord(data.overrides)) return undefined;
	const overrides: SessionOverrides = {};
	for (const [provider, value] of Object.entries(data.overrides)) {
		const spec = SPECS.find((entry) => entry.provider === provider);
		if (!spec || !isTierSelection(value)) return undefined;
		if (value !== "off" && !isValidTierFor(spec, value)) return undefined;
		overrides[spec.provider] = value;
	}
	return overrides;
}

/** Legacy `{active, serviceTier}` state applied to both OpenAI providers. */
function legacyOverrides(data: Record<string, unknown>): SessionOverrides | undefined {
	if (typeof data.active !== "boolean" || typeof data.serviceTier !== "string") return undefined;
	const tier: TierSelection = data.active && data.serviceTier === "priority" ? "priority" : "off";
	return { openai: tier, "openai-codex": tier };
}

/**
 * Latest overrides on the active branch. Understands the current `tier-state`
 * entries and legacy `fast-mode-state` entries; malformed entries are skipped
 * in favor of older ones. No entry means "inherit config", never a guess.
 */
export function readSessionOverrides(entries: readonly unknown[]): SessionOverrides {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (!isRecord(entry) || entry.type !== "custom" || !isRecord(entry.data)) continue;
		if (entry.customType === SESSION_STATE_TYPE && entry.data.version === 2) {
			const parsed = parseOverrides(entry.data);
			if (parsed) return parsed;
		} else if (entry.customType === LEGACY_SESSION_STATE_TYPE) {
			const parsed = legacyOverrides(entry.data);
			if (parsed) return parsed;
		}
	}
	return {};
}

// ---------------------------------------------------------------------------
// `--service-tier` flag

export interface ProcessTierParse {
	tiers: ProcessTiers;
	/** Set when the flag value was invalid; tiers fail closed to `off`. */
	error?: string;
}

/**
 * Parse `--service-tier`: `off` leaves every provider off; otherwise
 * comma-separated `provider:tier` pairs replacing config tiers wholesale.
 */
export function parseServiceTierFlag(value: string): ProcessTierParse {
	const trimmed = value.trim();
	if (trimmed === "off") return { tiers: { kind: "off" } };
	const tiers: Partial<Record<ProviderId, TierName>> = {};
	for (const rawItem of trimmed.split(",")) {
		const item = rawItem.trim();
		const parts = item.split(":");
		if (parts.length !== 2) {
			return { tiers: { kind: "off" }, error: `--service-tier: expected off or provider:tier pairs, got "${item}"` };
		}
		const provider = parts[0]?.trim() ?? "";
		const tier = parts[1]?.trim() ?? "";
		const spec = SPECS.find((entry) => entry.provider === provider);
		if (!spec) return { tiers: { kind: "off" }, error: `--service-tier: unknown provider "${provider}"` };
		if (provider in tiers) return { tiers: { kind: "off" }, error: `--service-tier: ${provider} is set more than once` };
		if (!isValidTierFor(spec, tier)) {
			return { tiers: { kind: "off" }, error: `--service-tier: ${provider} has no service tier "${tier}"` };
		}
		tiers[spec.provider] = tier;
	}
	return { tiers: { kind: "tiers", tiers } };
}

// ---------------------------------------------------------------------------
// Status

/** Compact footer text for a resolution; empty when nothing is applied. */
export function tierStatusText(resolution: TierResolution | undefined): string {
	if (!resolution || "explicitOff" in resolution) return "";
	if (resolution.pricing.kind === "verified") return "⚡FAST";
	return `⚡${resolution.tier}`;
}
