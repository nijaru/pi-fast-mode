# pi-fast-mode

Use `/fast` to toggle ChatGPT Fast mode for the current Pi session. Use `/tier` to select a service tier for OpenAI subscription models, Anthropic, Google, or Vertex AI, or to set a default for future sessions.

ChatGPT Fast mode uses more of your subscription quota in exchange for faster responses. Pi’s dollar estimates reflect the Fast multiplier on supported models. They don’t show your bill or remaining quota.

## Installation

```bash
pi install npm:@nijaru/pi-fast-mode
```

Restart Pi. Requires Pi / `@earendil-works/pi-ai` >= 0.84.2 (when `openai-codex-responses` began forwarding `serviceTier`). The `openai` ChatGPT subscription login requires Pi 1.4.0+; the legacy `openai-codex` login is also supported.

> **Upgrading from 0.0.x:** `/fast` is now session-scoped and never writes config. Global defaults live in the `tiers` map (set them with `/tier global …` or by editing `pi-fast-mode.json`). A legacy `active: true` config migrates to `openai`/`openai-codex` priority tiers on read, legacy `service-tier.json` (pi-service-tier) tiers migrate too, and legacy `fast-mode-state` session entries still restore. `npm:pi-service-tier` is no longer needed and should be uninstalled — running both would register `/fast` twice.

## Usage

```text
/fast                  toggle the current provider's fast tier (this session)
/fast on|off|status    set or show it
/tier                  show the current provider's tier resolution
/tier <tier>|off       select a precise tier for this session
/tier global <tier>|off   set the global default tier for the current provider
```

Tier state is recorded in each session's history (`tier-state` entries), so forks inherit it and `/tree` restores the choice at the selected point. It never changes other sessions. The footer shows `⚡FAST` when subscription Fast is applied, `⚡<tier>` for other applied tiers, and nothing otherwise.

A process-wide default can replace config for scripted runs:

```sh
pi --service-tier=off
pi --service-tier=google:flex,openai-codex:priority
```

Providers stay off if you omit them or select a tier they don’t support. Session choices still win over the flag. An invalid flag value warns once and turns every tier off for that process.

## Providers

Each provider has exactly one write mechanism, so a request can never receive two competing tiers:

| Provider | Tiers | Mechanism | Pricing |
| --- | --- | --- | --- |
| `openai-codex` (ChatGPT subscription) | `priority` | stream overlay → `options.serviceTier` | verified rate card (below) |
| `openai` (ChatGPT subscription login) | `priority` | stream overlay → `options.serviceTier` | verified rate card (below) |
| `anthropic` | `priority`, `standard` | payload `service_tier` (`auto` / `standard_only`) | catalog rates, unadjusted |
| `google` | `flex`, `priority` | payload `config.serviceTier` | catalog rates, unadjusted |
| `google-vertex` | `flex`, `priority` | `X-Vertex-AI-LLM-Shared-Request-Type` header | catalog rates, unadjusted |

Notes:

- **API-key requests are untouched.** On `openai`, only ChatGPT subscription logins (non-`sk-` token at `https://api.openai.com/v1`) receive a tier; API keys, proxies, and conflicting authorization headers keep stock handling with no tier or multiplier. On `openai-codex`, only the stock ChatGPT endpoint (`https://chatgpt.com/backend-api/codex/responses`) is tiered.
- **Payload-provider costs are not repriced.** pi-ai has no service-tier option for Anthropic/Google APIs, so displayed cost stays at catalog rates even when a tier was requested. For `google: flex` that overstates the estimate.
- **Ultrafast is not supported.** There is no verified rate or eligibility rule to price it from, and this extension never guesses a multiplier.
- Only the exact built-in provider/API pairs above are tiered; alias accounts (`openai-codex-2`, …) and third-party proxies speaking a supported API receive nothing.

## Subscription Fast pricing

Subscription pricing is fail-closed. `priority` is requested only for listed models with an established Fast rate: a verified built-in rate-card entry for the selected billing basis, or an explicit `multipliers` config entry. A listed model without a rate gets no tier, and `/fast status` shows the exact config entry to add.

Model selection per request: `(built-in defaults ∪ allowlist) − blocklist`, on an overlaid provider/API pair, dispatched to an eligible endpoint with subscription auth.

Default models (both `openai` and `openai-codex`):

| Models | Included quota | Credits / Enterprise PAYG |
| --- | ---: | ---: |
| `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol` | 2× | 2× |
| `gpt-6.1-sol`, `gpt-6.1-terra` | 2.5× | 2× |
| `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna` | 2.5× | 2× |

Rates checked December 11, 2026 against the [Codex Fast rate card](https://learn.chatgpt.com/docs/pricing#speed-multipliers). ChatGPT Business uses the Standard rate for Fast through December 31, 2026. Availability depends on your account, client, rollout, and workspace permissions. The extension neither detects your plan nor switches billing basis when quota runs out. It supports [Fast, not Ultrafast](https://learn.chatgpt.com/docs/agent-configuration/speed).

Historical models (`gpt-5.6-sol/terra/luna`, `gpt-5.5`, `gpt-5.4`) keep their bundled rates but require explicit allowlisting, since the current rate card no longer lists them (GPT-5.5 and GPT-5.4 are retired from Codex with ChatGPT sign-in). GPT-5.4 on the credits basis has no verified rate and requires a `multipliers` override.

Cost accounting: on the stock stream's terminal events, displayed cost is recomputed from raw token counts × `model.cost` × the configured-basis multiplier (Codex cache writes excluded; the Codex rate card does not charge for them). This replaces pi-ai's internal priority multiplier rather than stacking on it, and happens before downstream `message_end` adjustments. On public Responses, a server-reported non-priority tier keeps pi-ai's stock pricing; the legacy Codex `"default"` label retains Pi's interpretation (it can represent a requested Fast tier). Token counts are never modified.

## Configuration

Config resolves project-over-global; the project file is read (and written by `/tier global`) only for trusted projects, which must not steer tier eligibility otherwise.

- global: `~/.pi/agent/extensions/pi-fast-mode.json` (honors `PI_CODING_AGENT_DIR`)
- project: `.pi/extensions/pi-fast-mode.json`

```json
{
  "tiers": {
    "google": "flex",
    "google-vertex": "flex",
    "openai-codex": "priority"
  },
  "billingBasis": "included-quota",
  "allowlist": [],
  "blocklist": [],
  "multipliers": {}
}
```

- `tiers` maps provider → tier name or `"off"`. Invalid providers/tiers are dropped. Project entries override global per provider — including `"off"`, which masks a global tier for that project; omitted providers can inherit global or legacy defaults. `/tier global off` writes `"off"` explicitly. Remove that provider’s entry to restore inheritance.
- Choose `billingBasis` (`included-quota` default, or `credits`) to match the usage you want estimated. It changes the multiplier, never the tier. The extension does not convert catalog dollars into credit units or reconcile invoices.
- `multipliers` maps `provider/model` → finite positive Fast multiplier and replaces the built-in rate for either basis (it does not stack, and does not by itself enable a model — non-default models also need `allowlist`). The project map replaces the global map.
- `/tier global …` preserves unknown keys verbatim and refuses to overwrite malformed JSON.

Legacy migration on read: `active: true` + `serviceTier: "priority"` becomes `priority` tiers for both OpenAI providers; a flat `~/.pi/agent/service-tier.json` fills any still-unset tiers (move them into `pi-fast-mode.json`, then delete the legacy file). Legacy session entries (`fast-mode-state`) restore onto both OpenAI providers. The old `persistState` option is ignored — session state is always recorded now.

## Provider compatibility

Fast mode uses Pi's stock Responses/Codex transports. Static model, authentication, endpoint, and header configuration is preserved; the new `openai` login stays on the public Responses API and is never redirected to the legacy Codex backend.

Pi sends both full and simple calls through the overlay's single handler. Ordinary API-key calls use Pi's stock simple-call defaults and context clamp; calls with explicit API-specific options use the stock full transport with reasoning effort preserved. ChatGPT subscription requests omit the output-limit field, as required by that endpoint.

Pi 1.2 provider registration replaces stream owners rather than composing middleware. Fast mode installs its overlay only over the stock stream (per provider), cooperates with a `pi-provider-compaction` 0.0.6+ observer that explicitly marks transparent delegation to the overlay, and leaves native replacements, custom stream handlers, and mutable legacy catalogs untouched — those requests get no tier or pricing, the footer stays hidden, and `/fast status` explains the conflict. Disable the competing provider extension and reload to use `/fast` on that provider.

## How it works

- `extensions/specs.ts` — the static provider table: tiers, fast tier, write strategy (`native` vs `payload`), subscription defaults.
- `extensions/core.ts` — pure resolution: layering (session → `--service-tier` → config), subscription eligibility and verified rates, auth classification, payload application/stripping, session-state parsing (including legacy entries).
- `extensions/config.ts` — config paths, trusted-project resolution, legacy migration, validated `/tier global` writes.
- `extensions/overlay.ts` — the native stream overlay (`openai`, `openai-codex`): sets `options.serviceTier`, preserves Pi's option shaping, reprices subscription terminal events, and releases the exact prior registration when the last session ends. Sessions sharing a runtime share the handler, never their tier state; requests without a matching session ID are untiered.
- `extensions/index.ts` — wiring: `/fast` and `/tier` commands, the `--service-tier` flag, status reporting, and the payload hook for Anthropic/Google (which also strips `service_tier` on explicit `off`).

## Security

Pi extensions run with your local user permissions. This extension reads and writes its config JSON files, persists session state through Pi's session API, and delegates LLM calls to Pi's built-in transports; it makes no independent network requests.

## License

MIT
