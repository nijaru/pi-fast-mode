/**
 * Native-spec stream overlay: owns `streamSimple` for the OpenAI providers
 * so requests can carry `options.serviceTier` (the only path pi-ai prices
 * from), and reprices subscription terminal events from verified rates.
 *
 * Pi 1.2 registration replaces owners, it does not compose middleware. The
 * overlay installs only over the stock stream; native owners, custom stream
 * handlers, and mutable legacy catalogs are left intact and reported as
 * conflicts. The one cooperative exception is pi-provider-compaction's
 * transparent observer, which marks delegation to this overlay by symbol.
 */

import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	calculateCost,
	clampThinkingLevel,
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Api,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import {
	classifyNativeAuth,
	isRecord,
	resolveTier,
	type TierLayers,
	type TierPolicy,
	type TierResolution,
} from "./core.ts";
import type { NativeStreamOptions, ProviderSpec } from "./specs.ts";

/**
 * Per-session snapshot the overlay resolves against. Plain data only —
 * registered streams never retain extension contexts. The owning extension
 * keeps one snapshot per live session and updates it in place.
 */
export interface TierSessionSnapshot {
	id: string;
	layers: TierLayers;
	policy: TierPolicy;
}

export interface NativeOverlay {
	inDispatchPath(): boolean;
	release(): void;
}

const COMPACTION_STREAM_OBSERVER = Symbol.for("@nijaru/pi-provider-compaction/stream-observer");
const TIER_OVERLAYS = Symbol.for("@nijaru/pi-fast-mode/overlays-v1");
const shared = globalThis as typeof globalThis & {
	[TIER_OVERLAYS]?: WeakMap<Function, (session: TierSessionSnapshot) => NativeOverlay>;
};
// Registry facades and extension module instances can share one provider slot.
const sharedOverlays = shared[TIER_OVERLAYS] ??= new WeakMap();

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
 * Rebuild request options for the raw native stream: forward the caller's
 * options, keep reasoning as a concrete effort (mirroring pi-ai's
 * streamSimple), and add `serviceTier` only when a tier applies. The Codex
 * request body has no token-limit field, so a forwarded maxTokens has no
 * effect there.
 */
export function buildFullNativeOptions(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
	serviceTier: string | undefined,
): NativeStreamOptions {
	const result: NativeStreamOptions = { ...options };
	// Pi's legacy provider composer routes both `stream()` and `streamSimple()`
	// through this wrapper, so preserve an API-specific `reasoningEffort` from a
	// `stream()` caller and only derive the effort from the provider-neutral
	// `reasoning` option when it is present.
	if (options?.reasoning !== undefined) {
		const clamped = clampThinkingLevel(model, options.reasoning);
		result.reasoningEffort = clamped === "off" ? undefined : clamped;
	}
	if (serviceTier) result.serviceTier = serviceTier;
	return result;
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
 * Recompute displayed subscription cost: pi-ai's `calculateCost` is
 * idempotent — it reads only raw token counts and `model.cost`, never the
 * previously stored cost — so re-running it cleanly replaces any prior
 * (multiplied) pricing, then the established multiplier is applied.
 */
export function applyTierPricing(model: Model<Api>, usage: CostableUsage, multiplier: number): void {
	calculateCost(model as never, usage as never);
	// Codex does not charge for cache writes, even when the shared model
	// metadata contains an API cache-write rate.
	usage.cost.cacheWrite = 0;
	usage.cost.input = (usage.cost.input ?? 0) * multiplier;
	usage.cost.output = (usage.cost.output ?? 0) * multiplier;
	usage.cost.cacheRead = (usage.cost.cacheRead ?? 0) * multiplier;
	usage.cost.total = (usage.cost.input ?? 0) + (usage.cost.output ?? 0) + (usage.cost.cacheRead ?? 0) + (usage.cost.cacheWrite ?? 0);
}

function withUsage(msg: unknown): CostableUsage | undefined {
	const usage = (msg as { usage?: unknown } | undefined)?.usage as CostableUsage | undefined;
	if (!usage || typeof usage.input !== "number" || !usage.cost) return undefined;
	return usage;
}

function scaleEventUsage(event: AssistantMessageEvent, model: Model<Api>, multiplier: number): void {
	if (event.type === "done") {
		const usage = withUsage(event.message);
		if (usage) applyTierPricing(model, usage, multiplier);
	} else if (event.type === "error") {
		const usage = withUsage(event.error);
		if (usage) applyTierPricing(model, usage, multiplier);
	}
}

function terminalMessage(event: AssistantMessageEvent): AssistantMessage | undefined {
	if (event.type === "done") return event.message;
	if (event.type === "error") return event.error;
	return undefined;
}

function createStreamErrorMessage(model: Model<Api>, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error" as const,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

/**
 * Wrap a native stream to reprice its terminal events. `multiplier` may be a
 * thunk resolved per event (the server-reported tier can veto the estimate);
 * `undefined` leaves stock pricing intact. Even 1× must replace the raw
 * stream's own priority multiplier.
 */
export function withTierPricing(
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	multiplier: number | (() => number | undefined),
): AssistantMessageEventStream {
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
			if (final) {
				out.end(final);
				return;
			}
			const message = createStreamErrorMessage(model, new Error("Stream ended without a done or error event"));
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		} catch (error) {
			const message = createStreamErrorMessage(model, error);
			out.push({ type: "error", reason: "error", error: message });
			out.end(message);
		}
	})();
	return out;
}

function resolutionTier(resolution: TierResolution | undefined): string | undefined {
	return resolution && "tier" in resolution ? resolution.tier : undefined;
}

/**
 * Install (or acquire) the overlay for one native spec. Returns a lease;
 * the last session to release restores the exact prior registration.
 */
export function installNativeOverlay(
	registry: ModelRegistry,
	session: TierSessionSnapshot,
	spec: ProviderSpec,
): NativeOverlay {
	const streamRaw = spec.streamRaw;
	if (!streamRaw) throw new Error(`Native spec ${spec.provider} has no stream`);
	const original = registry.getRegisteredProviderConfig(spec.provider);
	const sessions = new Set<TierSessionSnapshot>();
	const inDispatchPath = () => {
		const current = registry.getRegisteredProviderConfig(spec.provider);
		return !registry.getRegisteredNativeProvider(spec.provider) && current?.api === spec.api &&
			(current.streamSimple === streamSimple || compactionObserver(current.streamSimple)?.delegate === streamSimple);
	};
	const streamSimple = (model: Model<Api>, context: Parameters<typeof streamRaw>[1], options?: SimpleStreamOptions) => {
		const auth = classifyNativeAuth(spec, model, options);
		const owners = options?.sessionId === undefined ? [] : [...sessions].filter((owner) => owner.id === options.sessionId);
		const owner = owners.length === 1 ? owners[0] : undefined;
		const resolution = owner && inDispatchPath() ? resolveTier(spec, model, auth, owner.layers, owner.policy) : undefined;
		const tier = resolutionTier(resolution);

		if (spec.provider === "openai" && auth !== "subscription" && !tier) {
			// Ordinary API-key (or proxy) calls keep stock simple-call shaping:
			// Pi's legacy overlay merges full/simple calls, so explicit
			// API-specific options still need the full stream, untouched.
			const full = options as NativeStreamOptions | undefined;
			const apiOptions = full?.reasoningEffort !== undefined || full?.reasoningSummary !== undefined || full?.serviceTier !== undefined;
			return apiOptions
				? streamRaw(model, context, buildFullNativeOptions(model, options, undefined))
				: openAIResponsesApi().streamSimple(model as Model<"openai-responses">, context, options);
		}

		const fullOptions = buildFullNativeOptions(model, options, tier);
		let reportedTier: string | undefined;
		// Public Responses reports the processing tier. Legacy Codex can report
		// "default" even for Fast requests; retain Pi's Codex interpretation.
		const verified = resolution && "tier" in resolution && resolution.pricing.kind === "verified" ? resolution.pricing : undefined;
		if (verified && spec.provider === "openai") {
			fullOptions.onProviderStreamEvent = async (event, requestModel) => {
				if (isRecord(event) && isRecord(event.response) && typeof event.response.service_tier === "string") {
					reportedTier = event.response.service_tier;
				}
				await options?.onProviderStreamEvent?.(event, requestModel);
			};
		}
		const stream = streamRaw(model, context, fullOptions);
		return verified
			? withTierPricing(stream, model, () =>
				reportedTier === undefined || reportedTier === "priority" || reportedTier === "fast" ? verified.multiplier : undefined)
			: stream;
	};
	registry.registerProvider(spec.provider, { api: spec.api, streamSimple });
	const acquire = (owner: TierSessionSnapshot): NativeOverlay => {
		sessions.add(owner);
		return { inDispatchPath, release: () => release(owner) };
	};
	function release(owner: TierSessionSnapshot): void {
		if (!sessions.delete(owner) || sessions.size) return;
		const current = registry.getRegisteredProviderConfig(spec.provider);
		// The observer restores its exact delegate while preserving later config.
		const observer = compactionObserver(current?.streamSimple);
		if (observer?.delegate === streamSimple) observer.release();
		if (!inDispatchPath() || registry.getRegisteredProviderConfig(spec.provider)?.streamSimple !== streamSimple) return;
		const restored = { ...registry.getRegisteredProviderConfig(spec.provider) };
		delete restored.streamSimple;
		if (original?.api === undefined) delete restored.api;
		else restored.api = original.api;
		registry.unregisterProvider(spec.provider);
		if (Object.keys(restored).length) registry.registerProvider(spec.provider, restored);
	}
	sharedOverlays.set(streamSimple, acquire);
	return acquire(session);
}

/** Re-acquire an existing overlay behind a displaced stream, if it is ours. */
export function acquireExistingOverlay(
	registry: ModelRegistry,
	session: TierSessionSnapshot,
	spec: ProviderSpec,
): NativeOverlay | undefined {
	const legacy = registry.getRegisteredProviderConfig(spec.provider);
	const delegate = compactionObserver(legacy?.streamSimple)?.delegate ?? legacy?.streamSimple;
	if (typeof delegate !== "function") return undefined;
	return sharedOverlays.get(delegate)?.(session);
}

export type { ExtensionAPI };
