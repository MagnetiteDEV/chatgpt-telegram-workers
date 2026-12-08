# Bot setup notes (this fork)

Personal Telegram AI bot running on Cloudflare Workers with free providers.
No server needed: Telegram webhook -> Worker -> provider API.

## Providers (all free tiers, December 2026)

| Provider | Default model | Notes |
| --- | --- | --- |
| Z.AI | `glm-4.7-flash` | Fastest in live tests (~1.2s). Needs `thinking: {type: disabled}` in extraParams or it burns the reply window reasoning. Free tier rate-limits (429) under repeated calls. |
| NVIDIA NIM | `nvidia/nemotron-3.5-lightning-30b-a3b` | ~4s live. Some catalog models (e.g. `z-ai/glm-5.3-flash`) sit in a slow free queue and time out. |
| Gemini | `gemini-3.5-flash-lite` | ~13s live, roughly 500 requests/day free. |
| OVHcloud | `gpt-oss-120b` | Keyless access rate-limited; disabled until a key is added. |
| LLM7.io | `glm-5.3-flash` | Now requires an API key; disabled until a key is added. |
| Workers AI | `@cf/zai-org/glm-4.7-flash` | Built into the Worker binding. |

## Configuration

`config.example.json` is the exact shape stored in KV under `config:global`,
with all API keys removed. Fill in `apiKey` per provider (or enter keys in
the admin panel), set `allowedUserIds`, and set `publicBaseUrl`.

Known limits:

- No automatic fallback between providers: if the default provider errors
  (e.g. Z.AI 429), switch with `/models`.
- No web search: answers are limited to each model's training cutoff.
- API keys live in the KV config as plain text (upstream design); keep the
  Cloudflare account and admin password private.
