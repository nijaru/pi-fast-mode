/**
 * Config IO: global/project resolution (project gated on trust), legacy
 * migration from pi-fast-mode 0.0.x (`active`) and pi-service-tier
 * (`service-tier.json`), and validated writes for `/tier global …` that
 * preserve unknown keys and refuse malformed files.
 */

import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	isRecord,
	normalizeModelKeys,
	parseModels,
	parseMultipliers,
	type Multipliers,
	type SupportedModel,
} from "./core.ts";
import {
	SPECS,
	isTierName,
	type BillingBasis,
	type ProviderId,
	type TierSelection,
} from "./specs.ts";

export const CONFIG_BASENAME = "pi-fast-mode.json";
/** Legacy pi-service-tier global defaults file, migrated on read. */
export const LEGACY_SERVICE_TIER_BASENAME = "service-tier.json";

export interface ConfigFile {
	/** Global default tier per provider; omitted providers stay off. */
	tiers?: Partial<Record<ProviderId, TierSelection>>;
	billingBasis?: BillingBasis;
	allowlist?: string[];
	blocklist?: string[];
	multipliers?: Multipliers;
	/** Legacy 0.0.x fields, read only for migration; preserved verbatim on write. */
	active?: boolean;
	serviceTier?: string;
	persistState?: boolean;
	[key: string]: unknown;
}

export interface ResolvedConfig {
	configPath: string;
	tiers: Partial<Record<ProviderId, TierSelection>>;
	billingBasis: BillingBasis;
	allowlist: SupportedModel[];
	blocklist: SupportedModel[];
	multipliers: Multipliers;
}

const DEFAULT_BILLING_BASIS: BillingBasis = "included-quota";

export function configPaths(cwd: string, agentDir = getAgentDir()): { project: string; global: string } {
	return {
		project: join(cwd, CONFIG_DIR_NAME, "extensions", CONFIG_BASENAME),
		// Honor PI_CODING_AGENT_DIR like the rest of Pi instead of assuming ~/.pi/agent.
		global: join(agentDir, "extensions", CONFIG_BASENAME),
	};
}

function parseTiers(value: unknown): Partial<Record<ProviderId, TierSelection>> | undefined {
	if (!isRecord(value)) return undefined;
	const tiers: Partial<Record<ProviderId, TierSelection>> = {};
	for (const [provider, tier] of Object.entries(value)) {
		const spec = SPECS.find((entry) => entry.provider === provider);
		if (spec && (tier === "off" || (isTierName(tier) && spec.tiers.includes(tier)))) tiers[spec.provider] = tier;
	}
	return tiers;
}

export function readConfig(path: string): ConfigFile | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isRecord(parsed)) return {};
		const config: ConfigFile = { ...parsed };
		const tiers = parseTiers(parsed.tiers);
		if (tiers !== undefined) config.tiers = tiers;
		else delete config.tiers;
		if (typeof parsed.billingBasis === "string" && (parsed.billingBasis === "included-quota" || parsed.billingBasis === "credits")) {
			config.billingBasis = parsed.billingBasis;
		} else delete config.billingBasis;
		const allowlist = normalizeModelKeys(parsed.allowlist);
		if (allowlist !== undefined) config.allowlist = allowlist;
		else delete config.allowlist;
		const blocklist = normalizeModelKeys(parsed.blocklist);
		if (blocklist !== undefined) config.blocklist = blocklist;
		else delete config.blocklist;
		const multipliers = parseMultipliers(parsed.multipliers);
		if (multipliers !== undefined) config.multipliers = multipliers;
		else delete config.multipliers;
		return config;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[pi-fast-mode] Failed to read ${path}: ${message}`);
		return undefined;
	}
}

export function writeConfig(path: string, config: ConfigFile): void {
	mkdirSync(dirname(path), { recursive: true });
	// Atomic replace: a crash mid-write must not corrupt the config.
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

let legacyMigrationWarned = false;

/** Fill unset tiers from a legacy pi-service-tier `service-tier.json`, if present. */
function migrateLegacyServiceTierFile(agentDir: string, tiers: Partial<Record<ProviderId, TierSelection>>): void {
	const path = join(agentDir, LEGACY_SERVICE_TIER_BASENAME);
	if (!existsSync(path)) return;
	const legacy = parseTiers(readConfig(path)?.tiers ?? readLegacyFlatTiers(path));
	if (!legacy) return;
	for (const [provider, tier] of Object.entries(legacy)) {
		tiers[provider as ProviderId] ??= tier;
	}
	if (!legacyMigrationWarned) {
		legacyMigrationWarned = true;
		console.warn(
			`[pi-fast-mode] Migrated tiers from ${path}; move them into pi-fast-mode.json and delete the legacy file.`,
		);
	}
}

/** pi-service-tier's flat `{provider: tier}` shape (no `tiers` wrapper). */
function readLegacyFlatTiers(path: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function resolveConfig(cwd: string, agentDir = getAgentDir(), trusted = true): ResolvedConfig {
	const paths = configPaths(cwd, agentDir);
	const globalConfig = readConfig(paths.global) ?? {};
	// An untrusted project must not steer tier eligibility or receive writes.
	const projectConfig = trusted ? readConfig(paths.project) ?? {} : {};
	const merged: ConfigFile = { ...globalConfig, ...projectConfig };
	const tiers: Partial<Record<ProviderId, TierSelection>> = { ...globalConfig.tiers, ...projectConfig.tiers };

	// Legacy 0.0.x: `active: true` with the priority tier meant "fast on by
	// default for new sessions" on both OpenAI providers.
	const legacyTier = merged.serviceTier ?? "priority";
	if (merged.active === true && legacyTier === "priority") {
		tiers.openai ??= "priority";
		tiers["openai-codex"] ??= "priority";
	}
	migrateLegacyServiceTierFile(agentDir, tiers);

	return {
		configPath: trusted && existsSync(paths.project) ? paths.project : paths.global,
		tiers,
		billingBasis: merged.billingBasis ?? DEFAULT_BILLING_BASIS,
		allowlist: parseModels(merged.allowlist) ?? [],
		blocklist: parseModels(merged.blocklist) ?? [],
		multipliers: parseMultipliers(merged.multipliers) ?? {},
	};
}

/**
 * Config payload for a `/tier global` write. Unknown keys are preserved
 * verbatim so a write never strips keys this version does not model.
 * Refuses to overwrite malformed or unreadable configuration.
 */
export function configForTierWrite(path: string, provider: ProviderId, selection: TierSelection): ConfigFile {
	if (!existsSync(path)) {
		return selection === "off" ? { tiers: {} } : { tiers: { [provider]: selection } };
	}
	const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
	if (!isRecord(parsed)) throw new Error("Configuration must be a JSON object.");
	const existing = parseTiers(parsed.tiers) ?? {};
	const tiers: Partial<Record<ProviderId, TierSelection>> = { ...existing };
	if (selection === "off") delete tiers[provider];
	else tiers[provider] = selection;
	return { ...parsed, tiers } as ConfigFile;
}
