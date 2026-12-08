# GratisBot Telegram AI Bot (Cloudflare Worker)

A serverless Telegram AI chatbot running entirely on a Cloudflare Worker
(webhook, no server or always-on computer needed), based on
[rxsklife/gratisbot](https://github.com/rxsklife/gratisbot) with a custom
button control panel and the admin Mini App panel from
[tbxark/ChatGPT-Telegram-Workers](https://github.com/tbxark/ChatGPT-Telegram-Workers)
(MIT), wired to this bot's providers and models.

## Features

- Free / semi-free LLM providers with automatic fallback chain:
  NVIDIA NIM, Z.AI (GLM), Gemini, OVHcloud (keyless), LLM7 (keyless),
  Groq, OpenRouter, Qwen, DeepSeek, OpenAI (paid, opt-in)
- Button control panel in chat (`/menu`, persistent 🎛 Menu button)
- TBXark admin Mini App at `/app` (Chat / Image / Settings / Plugins /
  Commands tabs): providers, models, system prompt, access control
  (add/remove allowed user IDs), custom providers and API keys
- Allowlist-only access, per-user provider/model/persona settings in KV
- Model list caching with free-model detection, `/benchmark`

## Deploy

1. Create a KV namespace and put its ID in `worker/wrangler.toml`.
2. Set vars in `wrangler.toml` (`ADMIN_USER_IDS`, `ALLOWED_USER_IDS`,
   `DEFAULT_PROVIDER`, `FALLBACK_CHAIN`).
3. Set secrets: `TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`, and provider keys
   (`GEMINI_API_KEY`, `NVIDIA_API_KEY`, `ZAI_API_KEY`, ...).
4. `cd worker && npm i && npx wrangler deploy`
5. Point the Telegram webhook at the Worker URL with the secret token.

No web search: answers come from each model's training cutoff.
