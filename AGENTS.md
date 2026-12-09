# pi-fast-mode

Provider service tiers in Pi, with verified ChatGPT subscription Fast pricing (`service_tier: "priority"`) through `openai` and legacy `openai-codex` logins, plus payload tiers for Anthropic/Google. Displayed subscription costs estimate usage, not API charges or remaining quota. This extension is the sole owner of service tiers in an installation — do not run pi-service-tier alongside it.

## Stack

TypeScript, Bun. Pi extension API (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`). `README.md` owns route-specific runtime requirements; pinned development dependencies are the check target.

## Testing

```bash
bun run check
```

No build step — pi loads the extension directly.

## Invariants

- API-key requests must retain stock handling, without subscription tiers or usage multipliers. On `openai`, proxy endpoints and conflicting authorization headers are also excluded.
- Pi's legacy provider composer routes both `stream()` and `streamSimple()` through the registered `streamSimple` overlay. Never overwrite an API-specific `reasoningEffort` when only the provider-neutral `reasoning` option is absent.
- Project configuration (read and `/tier global` write) is gated on `ctx.isProjectTrusted()`; an untrusted project must not steer tier eligibility.
- Pricing is fail-closed: request the subscription priority tier and apply a multiplier only when the model has an established rate — a verified `OFFICIAL_FAST_MULTIPLIER` entry or an explicit configured `multipliers` entry. Never guess a rate for an unknown model. Payload-provider tiers (Anthropic/Google) are never repriced.
- Each spec has exactly one write strategy (`native` overlay or `payload` rewrite); `before_provider_request` strips the tier field on explicit `off`. Never add a second writer for a spec'd provider.
- `/fast` and `/tier` (session forms) write only session entries, never config. Global defaults change only via `/tier global` or hand edits.
- The global config path uses `getAgentDir()` so `PI_CODING_AGENT_DIR` is honored.

## Integration discipline

Merge only a coherent, independently usable slice: it must be complete as a user-facing capability or behavior-preserving infrastructure with a tested contract that leaves `main` usable. Keep incomplete scaffolding and dependent follow-ups on feature branches. Before merging, run `bun run check` and inspect the complete diff.

## Key Files

```
extensions/specs.ts    # provider table: tiers, strategies, subscription rate card
extensions/core.ts     # pure layering, eligibility, payload application, session state
extensions/config.ts   # config IO, trusted resolution, legacy migration, global writes
extensions/overlay.ts  # native stream overlay, option shaping, terminal-event pricing
extensions/index.ts    # commands (/fast, /tier), --service-tier flag, status, payload hook
tests/                 # deterministic core/config/pricing, extension, and ownership tests
```
