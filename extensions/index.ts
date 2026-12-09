/**
 * pi-fast-mode — provider service tiers for Pi, with verified ChatGPT
 * subscription Fast pricing.
 *
 * One owner for every `service_tier` this installation writes:
 * - Native specs (`openai`, `openai-codex`) go through a stream overlay that
 *   sets `options.serviceTier`; pi-ai builds the field and prices API-key
 *   requests itself. Subscription requests are repriced from verified
 *   rate-card multipliers and fail closed without one.
 * - Payload specs (`anthropic`, `google`, `google-vertex`) are rewritten in
 *   `before_provider_request`, which also strips the field on explicit `off`.
 *
 * `/fast` toggles the current provider's fast tier for this session;
 * `/tier` sets a precise tier, and `/tier global …` writes the config
 * default. Global defaults live in `pi-fast-mode.json` (`tiers` map);
 * legacy pi-service-tier and 0.0.x configs migrate on read.
 */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import {
	applyPayloadTier,
	buildTierPolicy,
	classifyNativeAuth,
	parseServiceTierFlag,
	readSessionOverrides,
	resolveSelection,
	resolveTier,
	SESSION_STATE_TYPE,
	tierStatusText,
	type ProcessTiers,
	type SessionOverrides,
	type TierLayers,
	type TierResolution,
} from "./core.ts";
import { configForTierWrite, resolveConfig, writeConfig, type ResolvedConfig } from "./config.ts";
import { acquireExistingOverlay, installNativeOverlay, type NativeOverlay, type TierSessionSnapshot } from "./overlay.ts";
import {
	NATIVE_SPECS,
	SPECS,
	isTierSelection,
	specForModel,
	type ProviderSpec,
	type TierSelection,
} from "./specs.ts";

export const STATUS_KEY = "fast-mode";
const COMMAND_FAST = "fast";
const COMMAND_TIER = "tier";

export default function piFastMode(pi: ExtensionAPI): void {
	let config: ResolvedConfig = resolveConfig(process.cwd(), getAgentDir(), false);
	let sessionOverrides: SessionOverrides = {};
	let snapshot: TierSessionSnapshot | undefined;
	const overlays = new Map<string, NativeOverlay>();
	let registry: ExtensionContext["modelRegistry"] | undefined;
	let sessionId: string | undefined;
	let unregisterCleanup: (() => void) | undefined;

	// Process tiers from `--service-tier`, parsed once on first use (flag
	// values arrive after extension loading). Invalid values fail closed.
	let processFlag: { tiers: ProcessTiers; error?: string } | undefined;
	let flagWarned = false;
	const processTiers = (): ProcessTiers | undefined => {
		if (!processFlag) {
			const value = pi.getFlag("service-tier");
			processFlag = typeof value === "string" ? parseServiceTierFlag(value) : undefined;
		}
		if (processFlag?.error && !flagWarned) {
			flagWarned = true;
			console.warn(`[pi-fast-mode] ${processFlag.error}; all service tiers off for this process.`);
		}
		return processFlag?.tiers;
	};

	const layers = (): TierLayers => ({ session: sessionOverrides, process: processTiers(), config: config.tiers });
	const policy = () => buildTierPolicy(config);

	function cleanup(): void {
		for (const overlay of overlays.values()) overlay.release();
		overlays.clear();
		snapshot = undefined;
		registry = undefined;
		sessionId = undefined;
		unregisterCleanup?.();
		unregisterCleanup = undefined;
	}

	function syncOverlays(ctx: ExtensionContext): void {
		const id = ctx.sessionManager.getSessionId();
		if (registry !== ctx.modelRegistry || sessionId !== id) {
			cleanup();
			registry = ctx.modelRegistry;
			sessionId = id;
			// SDK dispose() calls this even without session_shutdown. Remove only
			// our own stream and unregister the cleanup itself, idempotently.
			unregisterCleanup = registerSessionResourceCleanup((disposedId) => {
				if (disposedId === undefined || disposedId === sessionId) cleanup();
			});
		}
		snapshot ??= { id, layers: layers(), policy: policy() };
		Object.assign(snapshot, { layers: layers(), policy: policy() });
		// Keep each native overlay installed (as a no-op while untiered) so a
		// cooperative compaction observer can delegate through it.
		for (const spec of NATIVE_SPECS) {
			if (overlays.get(spec.provider)?.inDispatchPath()) continue;
			const legacy = ctx.modelRegistry.getRegisteredProviderConfig(spec.provider);
			if (ctx.modelRegistry.getRegisteredNativeProvider(spec.provider) || (legacy?.api !== undefined && legacy.api !== spec.api)) continue;
			if (legacy?.streamSimple || legacy?.refreshModels || legacy?.oauth?.modifyModels) {
				// Keep the displaced handle: a wrapper may restore our exact
				// stream later, and that handle must remain releasable.
				const acquired = acquireExistingOverlay(ctx.modelRegistry, snapshot, spec);
				if (!acquired) continue;
				overlays.set(spec.provider, acquired);
				continue;
			}
			overlays.get(spec.provider)?.release();
			overlays.set(spec.provider, installNativeOverlay(ctx.modelRegistry, snapshot, spec));
		}
	}

	function refreshConfig(ctx: ExtensionContext): ResolvedConfig {
		config = resolveConfig(ctx.cwd || process.cwd(), getAgentDir(), ctx.isProjectTrusted());
		return config;
	}

	function appendSessionState(): void {
		pi.appendEntry(SESSION_STATE_TYPE, { version: 2, overrides: { ...sessionOverrides } });
	}

	function restoreSessionState(ctx: ExtensionContext): void {
		sessionOverrides = readSessionOverrides(ctx.sessionManager.getBranch());
	}

	function overlayInstalled(provider: string): boolean {
		return overlays.get(provider)?.inDispatchPath() === true;
	}

	/** Resolution for the currently selected model, with dispatched auth for native specs. */
	async function selectedResolution(ctx: ExtensionContext): Promise<{
		spec: ProviderSpec | undefined;
		resolution: TierResolution | undefined;
		displaced: boolean;
		authClass?: string;
	}> {
		const spec = specForModel(ctx.model);
		if (!spec || !ctx.model) return { spec, resolution: undefined, displaced: false };
		if (spec.strategy === "payload") {
			return { spec, resolution: resolveTier(spec, ctx.model, "unknown", layers(), policy()), displaced: false };
		}
		if (!overlayInstalled(spec.provider)) {
			return { spec, resolution: resolveTier(spec, ctx.model, "unknown", layers(), policy()), displaced: true };
		}
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
		if (!auth.ok) return { spec, resolution: undefined, displaced: false };
		const dispatched = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
		const authClass = classifyNativeAuth(spec, dispatched, { apiKey: auth.apiKey, headers: auth.headers });
		return { spec, resolution: resolveTier(spec, ctx.model, authClass, layers(), policy()), displaced: false, authClass };
	}

	async function updateStatus(ctx: ExtensionContext): Promise<void> {
		refreshConfig(ctx);
		syncOverlays(ctx);
		const { resolution } = await selectedResolution(ctx);
		ctx.ui.setStatus(STATUS_KEY, (() => {
			const text = tierStatusText(resolution);
			return text ? `· ${text}` : undefined;
		})());
	}

	async function notifyTier(ctx: ExtensionContext, reason: "toggle" | "status" | "startup"): Promise<void> {
		const { spec, resolution, displaced, authClass } = await selectedResolution(ctx);
		const model = ctx.model;
		const notify = (message: string, level: "info" | "warning" = "info") => ctx.ui.notify(message, level);
		if (!spec || !model) {
			if (reason !== "startup") notify(`No service tier applies to ${model ? `${model.provider}/${model.id}` : "the selected model"}.`);
			return;
		}
		if (resolution && "tier" in resolution) {
			if (displaced) {
				notify(
					`Service tier is set, but inactive: another provider or stream owns ${model.provider}. This extension is not applying a tier or tier pricing. Disable the competing provider extension and reload.`,
					"warning",
				);
				return;
			}
			if (reason !== "startup") {
				notify(resolution.pricing.kind === "verified"
					? "Fast mode on."
					: `${spec.provider} service tier for this session: ${resolution.tier}.`);
			}
			return;
		}
		if (resolution && "explicitOff" in resolution) {
			if (reason !== "startup") notify("Service tier off for this session.");
			return;
		}
		// A tier is selected (session/config/process) but did not resolve.
		const selected = resolveSelection(layers(), spec.provider)?.selection;
		if (selected === undefined || selected === "off") {
			if (reason !== "startup") notify("Service tier off for this session.");
			return;
		}
		if (spec.strategy === "native" && displaced) {
			notify(
				`Service tier is set, but inactive: another provider or stream owns ${model.provider}. This extension is not applying a tier or tier pricing. Disable the competing provider extension and reload.`,
				"warning",
			);
			return;
		}
		if (spec.subscriptionTiers && !spec.subscriptionTiers.includes(selected)) {
			notify(`Tier "${selected}" is not accepted for subscription requests on ${model.api}. Supported: ${spec.subscriptionTiers.join(", ")}.`, "warning");
			return;
		}
		if (spec.provider === "openai-codex" && authClass === "unknown") {
			notify(
				`Service tier "${selected}" is unavailable for ${model.provider}/${model.id} on this connection. Use the stock ChatGPT Codex endpoint.`,
				"warning",
			);
			return;
		}
		notify(
			`Service tier "${selected}" is unavailable for ${model.provider}/${model.id} on this connection. ` +
			`For a subscription model without an established Fast rate, add a verified entry such as "multipliers": { "${model.provider}/${model.id}": 2.5 } to pi-fast-mode.json; see /tier status.`,
			"warning",
		);
	}

	async function setSessionTier(ctx: ExtensionContext, spec: ProviderSpec, selection: TierSelection): Promise<void> {
		const previous = sessionOverrides;
		sessionOverrides = { ...sessionOverrides, [spec.provider]: selection };
		try {
			appendSessionState();
		} catch (error) {
			sessionOverrides = previous;
			ctx.ui.notify(`Service tier unchanged: could not save session state (${error instanceof Error ? error.message : String(error)}).`, "error");
			return;
		}
		await updateStatus(ctx);
		await notifyTier(ctx, "toggle");
	}

	function currentSpec(ctx: ExtensionContext): ProviderSpec | undefined {
		return specForModel(ctx.model);
	}

	pi.registerFlag("service-tier", {
		type: "string",
		description:
			"Replace global service tier defaults for this process: off, or provider:tier pairs such as openai-codex:priority,google:flex.",
	});

	pi.registerCommand(COMMAND_FAST, {
		description: "Toggle the current provider's fast service tier for this session; /fast [on|off|status]",
		getArgumentCompletions: (prefix) => {
			const values = ["on", "off", "status"];
			const items = values.filter((value) => value.startsWith(prefix.trim().toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const spec = currentSpec(ctx);
			if (!spec) {
				ctx.ui.notify(
					`Service tier is not supported for ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the selected model"}.`,
					"warning",
				);
				return;
			}
			if (arg === "status") {
				refreshConfig(ctx);
				await updateStatus(ctx);
				return notifyTier(ctx, "status");
			}
			if (arg === "") {
				refreshConfig(ctx);
				// Toggling is selection-based, not eligibility-based: flipping
				// away from the fast tier turns off; anything else selects it
				// (per-request eligibility gates still apply).
				const current = resolveSelection(layers(), spec.provider)?.selection;
				return setSessionTier(ctx, spec, current === spec.fastTier ? "off" : spec.fastTier);
			}
			if (arg === "on") return setSessionTier(ctx, spec, spec.fastTier);
			if (arg === "off") return setSessionTier(ctx, spec, "off");
			ctx.ui.notify("Usage: /fast [on|off|status]", "error");
		},
	});

	pi.registerCommand(COMMAND_TIER, {
		description: "Show or set the current provider's service tier; /tier [tier|off|global <tier|off>|status]",
		getArgumentCompletions: (prefix) => {
			const values = ["off", "status", "global", ...SPECS.flatMap((entry) => entry.tiers)];
			const unique = [...new Set(values)];
			const items = unique.filter((value) => value.startsWith(prefix.trim().toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const spec = currentSpec(ctx);
			if (!spec) {
				ctx.ui.notify(
					`Service tier is not supported for ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the selected model"}.`,
					"warning",
				);
				return;
			}
			if (trimmed === "" || trimmed.toLowerCase() === "status") {
				refreshConfig(ctx);
				await updateStatus(ctx);
				return notifyTier(ctx, "status");
			}
			const globalMatch = /^global\s+(\S+)$/i.exec(trimmed);
			if (globalMatch) {
				const value = globalMatch[1]!.toLowerCase();
				if (value !== "off" && !(spec.tiers as readonly string[]).includes(value)) {
					ctx.ui.notify(`Usage: /tier global <${spec.tiers.join("|")}|off>`, "error");
					return;
				}
				refreshConfig(ctx);
				try {
					writeConfig(config.configPath, configForTierWrite(config.configPath, spec.provider, value as TierSelection));
				} catch (error) {
					ctx.ui.notify(`Global tier unchanged: could not save ${config.configPath} (${error instanceof Error ? error.message : String(error)}).`, "error");
					return;
				}
				refreshConfig(ctx);
				await updateStatus(ctx);
				ctx.ui.notify(`Global ${spec.provider} service tier: ${value}.`, "info");
				return;
			}
			const value = trimmed.toLowerCase();
			if (!isTierSelection(value) || (value !== "off" && !(spec.tiers as readonly string[]).includes(value))) {
				ctx.ui.notify(`Usage: /tier <${spec.tiers.join("|")}|off|global <tier|off>|status>`, "error");
				return;
			}
			return setSessionTier(ctx, spec, value);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		refreshConfig(ctx);
		restoreSessionState(ctx);
		await updateStatus(ctx);
		await notifyTier(ctx, "startup");
	});

	pi.on("session_tree", async (_event, ctx) => {
		refreshConfig(ctx);
		restoreSessionState(ctx);
		await updateStatus(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.on("turn_start", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.on("before_provider_request", (event, ctx) => {
		const spec = specForModel(ctx.model);
		if (!spec) return undefined;
		if (spec.strategy === "native") {
			if (!overlayInstalled(spec.provider)) ctx.ui.setStatus(STATUS_KEY, undefined);
			// The overlay already wrote options.serviceTier; only an explicit
			// off needs enforcing here (defense against stray payload fields).
			const selected = resolveSelection(layers(), spec.provider);
			if (selected?.explicit && selected.selection === "off") {
				return applyPayloadTier(spec, event.payload, { explicitOff: true });
			}
			return undefined;
		}
		const resolution = resolveTier(spec, ctx.model!, "unknown", layers(), policy());
		return applyPayloadTier(spec, event.payload, resolution);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		cleanup();
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
