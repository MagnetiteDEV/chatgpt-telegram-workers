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

## Update 2026-12-08 (later)

- Providers now, in order: Coarena (default, GPT-6 Luna; free quota on this
  account checked live: $1/day, 10 req/min; free models Luna, Gemini 3.8 Flash,
  DeepSeek V4.1 Flash, Ergo), Gemini (3.8/3.6/3.5 Flash + 3.5 Flash-Lite),
  Z.AI GLM-4.7-Flash, NVIDIA NIM, OpenRouter (incl. stealth/tinsel-alpha),
  Workers AI. SambaNova, OVH and LLM7 removed.
- Plugins: /weather /rate /dns /dict /pollinations /news /owm /arz /gold
  /sher /crypto /wiki /qr /search. /arz and /gold use HosseinOdd/Navasan-API
  JSON (Iran free-market rates); /search uses keyless FreeSerp.
- Group wake-word: `packages/lib/core/src/bot/handler/group.ts` now treats a
  group message containing «گودی» or "Goodi" as a mention. Requires BotFather
  Privacy Mode disabled and the bot re-added to the group.
- Persistent reply keyboard with plugin buttons was sent to the private chat.
- Persona (systemInitMessage) is set in KV config, not in code; see
  config.example.json for the shape (keys blanked).
- `gratisbot/` contains the dormant GratisBot Worker source that ran earlier
  the same day (fallback chain, button panel, embedded admin page).
- Note: OpenRouter stealth/tinsel-alpha errors inside the bot
  ("Provider returned error") despite working via direct API; Coarena/Luna is
  the working default.
- Natural features (2026-12-11): reminders («گودی یادم بنداز فردا ساعت ۹ …»,
  «گودی یادآورها», «گودی یادآور رو لغو کن [شماره]»; Europe/Rome default, KV
  `reminder:*`, Cron Trigger `* * * * *` -> scheduled()), group poll/quiz
  («گودی نظرسنجی سؤال؟ الف، ب» / «گودی کوییز سؤال؟ الف، *ب»), reply translate
  («گودی ترجمه [انگلیسی/آلمانی/…]», default Persian), link summary
  («گودی خلاصه کن <link>» or reply to a link; SSRF-guarded fetch), complete
  weather («هوای <شهر>» Persian city names, Open-Meteo + air quality,
  MET Norway fallback; /weather and /meteo plugins unchanged), and inline
  mode (@Gooudibot ارز/طلا/کریپتو/هوا <شهر> — needs BotFather /setinline).
