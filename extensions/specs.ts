/**
 * Provider tier specs — the only place provider knowledge lives.
 *
 * Each spec picks exactly one write strategy:
 * - `native`: the spec's stream overlay sets `options.serviceTier`; pi-ai
 *   builds the payload field. The extension reprices subscription terminal
 *   events from verified quota/credit rates, which differ from pi-ai's
 *   API-key table. API-key requests keep stock handling with no tier.
 * - `payload`: `before_provider_request` rewrites the built payload. pi-ai
 *   has no service-tier option for these APIs, and displayed costs stay at
 *   catalog rates (documented; never guessed).
 *
 * Because the strategy is exclusive per spec, a request can never receive
 * two competing tiers from this extension.
 */

import { openAICodexResponsesApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import type {
	Api,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";

export const TIER_NAMES = ["flex", "priority", "standard", "ultrafast"] as const;
export type TierName = (typeof TIER_NAMES)[number];
/** A resolved selection: a tier, or an explicit mask over lower layers. */
export type TierSelection = TierName | "off";

export type ProviderId = "openai" | "openai-codex" | "anthropic" | "google" | "google-vertex";

export type TierStrategy = "native" | "payload";

/** Options accepted by pi-ai's Codex/OpenAI Responses implementations. */
export type NativeStreamOptions = SimpleStreamOptions & {
	serviceTier?: string;
	reasoningEffort?: string;
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	toolChoice?: "auto" | "none" | "required";
};

export interface ProviderSpec {
	provider: ProviderId;
	api: Api;
	tiers: readonly TierName[];
	/** Tier `/fast` toggles to. */
	fastTier: TierName;
	strategy: TierStrategy;
	/** Payload wire values when they differ from tier names (`anthropic`). */
	wireValue?: Partial<Record<TierName, string>>;
	/** Tiers a ChatGPT-subscription request may carry (verified rates only). */
	subscriptionTiers?: readonly TierName[];
	/** Built-in subscription-eligible `provider/model` keys. Native specs only. */
	defaultModels: readonly string[];
	/** Invoke the raw pi-ai stream for this API. Native specs only. */
	streamRaw?: (
		model: Model<Api>,
		context: TranscriptContext,
		options: NativeStreamOptions,
	) => AssistantMessageEventStream;
}

const sub = (ids: readonly string[], provider: string) =>
	ids.map(id => `${provider}/${id}`);

const CODEX_DEFAULT_IDS = [
	"gpt-6.3-astra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.1-sol",
	"gpt-6.1-terra",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
] as const;

export const SPECS: readonly ProviderSpec[] = [
	{
		provider: "openai-codex",
		api: "openai-codex-responses",
		tiers: ["priority"],
		fastTier: "priority",
		strategy: "native",
		subscriptionTiers: ["priority"],
		defaultModels: sub(CODEX_DEFAULT_IDS, "openai-codex"),
		streamRaw: (model, context, options) =>
			openAICodexResponsesApi().stream(model as Model<"openai-codex-responses">, context, options),
	},
	{
		provider: "openai",
		api: "openai-responses",
		// Subscription requests only: API-key requests keep stock handling
		// with no tier and no subscription multiplier (repo invariant).
		tiers: ["priority"],
		fastTier: "priority",
		strategy: "native",
		subscriptionTiers: ["priority"],
		defaultModels: sub(CODEX_DEFAULT_IDS, "openai"),
		streamRaw: (model, context, options) =>
			openAIResponsesApi().stream(model as Model<"openai-responses">, context, options),
	},
	{
		provider: "anthropic",
		api: "anthropic-messages",
		tiers: ["priority", "standard"],
		fastTier: "priority",
		strategy: "payload",
		wireValue: { priority: "auto", standard: "standard_only" },
		defaultModels: [],
	},
	{
		provider: "google",
		api: "google-generative-ai",
		tiers: ["flex", "priority"],
		fastTier: "priority",
		strategy: "payload",
		defaultModels: [],
	},
	{
		provider: "google-vertex",
		api: "google-vertex",
		tiers: ["flex", "priority"],
		fastTier: "priority",
		strategy: "payload",
		defaultModels: [],
	},
];

export const NATIVE_SPECS: readonly ProviderSpec[] = SPECS.filter(spec => spec.strategy === "native");

export function specForProvider(provider: string | undefined): ProviderSpec | undefined {
	return SPECS.find(spec => spec.provider === provider);
}

export function specForModel(
	model: Pick<Model<Api>, "provider" | "api"> | undefined,
): ProviderSpec | undefined {
	if (!model) return undefined;
	return SPECS.find(spec => spec.provider === model.provider && spec.api === model.api);
}

export function isTierName(value: unknown): value is TierName {
	return typeof value === "string" && (TIER_NAMES as readonly string[]).includes(value);
}

export function isTierSelection(value: unknown): value is TierSelection {
	return value === "off" || isTierName(value);
}

export function isValidTierFor(spec: ProviderSpec, value: unknown): value is TierName {
	return isTierName(value) && spec.tiers.includes(value);
}

/** ChatGPT subscription Fast rates by billing basis, keyed `provider/model`. */
export const BILLING_BASES = ["included-quota", "credits"] as const;
export type BillingBasis = (typeof BILLING_BASES)[number];

const CODEX_FAST_MULTIPLIER: Readonly<Record<string, Readonly<Partial<Record<BillingBasis, number>>>>> = {
	"openai-codex/gpt-6.3-astra": { "included-quota": 2, credits: 2 },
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

/**
 * Verified subscription Fast rates. The `openai` ChatGPT-subscription login
 * draws on the same included usage/credits as Codex; API-key requests are
 * never priced from this table.
 * https://learn.chatgpt.com/docs/pricing#speed-multipliers
 */
export const OFFICIAL_FAST_MULTIPLIER: Readonly<Record<string, Readonly<Partial<Record<BillingBasis, number>>>>> = {
	...CODEX_FAST_MULTIPLIER,
	...Object.fromEntries(
		Object.entries(CODEX_FAST_MULTIPLIER).map(([key, rate]) => [key.replace("openai-codex/", "openai/"), rate]),
	),
};
