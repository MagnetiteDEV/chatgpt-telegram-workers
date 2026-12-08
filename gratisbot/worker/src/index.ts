import { benchmarkModel, BenchResult, formatResults } from "./benchmark";
import { age, freeAlternative, ModelList, status, toEntries } from "./models";
import { PROVIDERS, ProviderPreset } from "./providers";

export interface Env {
  KV: KVNamespace;
  TELEGRAM_BOT_TOKEN: string;
  WEBHOOK_SECRET?: string;
  TELEGRAM_API?: string;
  ADMIN_USER_IDS?: string;
  ALLOWED_USER_IDS?: string;
  DEFAULT_PROVIDER: string;
  FALLBACK_CHAIN: string;
  REPLY_TIMEOUT_MS: string;
  HISTORY_LENGTH: string;
  SYSTEM_PROMPT: string;
  MODEL_CACHE_TTL_S?: string;
  BENCHMARK_MAX_MODELS?: string;
  BENCHMARK_CRON_MAX_MODELS?: string;
  BENCHMARK_ACCESS?: string;
  BENCHMARK_COOLDOWN_S?: string;
  [key: string]: unknown;
}

interface Settings {
  provider?: string;
  model?: string;
  prompt?: string;
  ack?: string;
  chain?: string[];
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface TgMessage {
  message_id: number;
  text?: string;
  chat: { id: number; type: string };
  from?: { id: number };
  reply_to_message?: { from?: { id: number } };
}

interface TgCallbackQuery {
  id: string;
  from?: { id: number };
  message?: { message_id: number; chat: { id: number } };
  data?: string;
}

interface Panel {
  text: string;
  markup: unknown;
}

const HELP = `Send a message to chat. In groups, mention me or reply to me.

/menu - button control panel (or tap 🎛 Menu below)
/provider - list providers, /provider <id> to switch
/model <id> - set the model
/model - list free models
/persona <text> - set a system prompt, /persona to reset
/keep - keep a model that is no longer free
/reset - clear this conversation
/refresh - admins: refresh model lists
/benchmark - last benchmark, /benchmark run to run a small one`;

function ids(raw?: string): Set<number> {
  return new Set((raw ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n !== 0));
}

function apiKey(env: Env, p: ProviderPreset): string | undefined {
  const value = env[p.keyVar];
  if (typeof value === "string" && value) return value;
  const id = Object.keys(PROVIDERS).find((k) => PROVIDERS[k] === p);
  return id ? KV_KEYS[id] : undefined;
}

function available(env: Env, id: string): boolean {
  const p = PROVIDERS[id];
  return !!p && (!!apiKey(env, p) || !!p.keyOptional);
}

async function cachedModels(env: Env, id: string): Promise<ModelList | null> {
  const raw = await env.KV.get(`models:${id}`);
  return raw ? JSON.parse(raw) : null;
}

async function refreshModels(env: Env, id: string): Promise<ModelList | null> {
  const p = PROVIDERS[id];
  const key = apiKey(env, p);
  const previous = await cachedModels(env, id);
  try {
    const res = await fetch(`${p.baseUrl}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: any = await res.json();
    const models = toEntries(p, !!key, data.data ?? []);
    if (!models.length) throw new Error("empty model list");
    const list: ModelList = { at: Date.now(), models };
    await env.KV.put(`models:${id}`, JSON.stringify(list));
    return list;
  } catch (e) {
    return previous ? { ...previous, error: (e as Error).message } : null;
  }
}

async function models(env: Env, id: string): Promise<ModelList | null> {
  const list = await cachedModels(env, id);
  const ttl = Number(env.MODEL_CACHE_TTL_S ?? "3600") * 1000;
  return list && Date.now() - list.at < ttl ? list : refreshModels(env, id);
}

function listAge(list: ModelList | null): string {
  if (!list) return "Model list: not available";
  return `Model list: updated ${age(list.at)}${list.error ? ` (refresh failed: ${list.error}, showing last good list)` : ""}`;
}

async function telegram(env: Env, method: string, body: unknown): Promise<any> {
  const base = env.TELEGRAM_API ?? "https://api.telegram.org";
  const res = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function reply(env: Env, chatId: number, text: string, markup?: unknown): Promise<void> {
  for (let i = 0; i < text.length || i === 0; i += 4096) {
    const chunk = text.slice(i, i + 4096) || "(empty)";
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: chunk,
      ...(markup && i === 0 ? { reply_markup: markup } : {}),
    });
  }
}

async function editPanel(env: Env, chatId: number, messageId: number, text: string, markup: unknown): Promise<void> {
  try {
    await telegram(env, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: text.slice(0, 4096) || "(empty)",
      reply_markup: markup,
    });
  } catch (e) {
    console.error(e);
  }
}

function kb(rows: { t: string; d: string }[][]): unknown {
  return {
    inline_keyboard: rows.map((row) => row.map((b) => ({ text: b.t, callback_data: b.d }))),
  };
}

function panelText(env: Env, settings: Settings): string {
  const providerId = settings.provider ?? env.DEFAULT_PROVIDER;
  const model = settings.model ?? PROVIDERS[providerId]?.model ?? "?";
  return [
    "🎛 Control panel",
    `Provider: ${PROVIDERS[providerId]?.name ?? providerId} (${providerId})`,
    `Model: ${model}`,
    `Persona: ${settings.prompt ? "custom" : "default"}`,
    "",
    "Tap a button to change it, or just send a message to chat.",
  ].join("\n");
}

async function panelToken(env: Env, userId: number): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const sig = await hmacHex(new TextEncoder().encode(env.TELEGRAM_BOT_TOKEN), `panel:${userId}:${exp}`);
  return `${exp}.${sig.slice(0, 32)}`;
}

async function menuKeyboard(env: Env, userId: number): Promise<unknown> {
  const appUrl = `${APP_URL}&t=${await panelToken(env, userId)}`;
  return {
    inline_keyboard: [
      [
        { text: "🤖 Provider", callback_data: "providers" },
        { text: "🎛 Model", callback_data: "models" },
      ],
      [
        { text: "📊 Benchmark", callback_data: "bench" },
        { text: "🗑 Reset chat", callback_data: "reset" },
      ],
      [
        { text: "⚙️ Settings", callback_data: "settings" },
        { text: "❓ Help", callback_data: "help" },
      ],
      [{ text: "🔄 Refresh model lists", callback_data: "refresh" }],
      [{ text: "🌐 Mini App", web_app: { url: appUrl } }],
    ],
  };
}

function settingsKeyboard(): unknown {
  return kb([
    [
      { t: "🤖 Provider", d: "providers" },
      { t: "🎛 Model", d: "models" },
    ],
    [{ t: "⬅️ Back", d: "menu" }],
  ]);
}

function providerPanelText(env: Env, settings: Settings): string {
  const current = settings.provider ?? env.DEFAULT_PROVIDER;
  return `Choose a provider:\nCurrent: ${PROVIDERS[current]?.name ?? current} (${current})`;
}

function providerKeyboard(env: Env, current: string): unknown {
  const rows: { t: string; d: string }[][] = [];
  const ids = Object.keys(PROVIDERS).filter((id) => available(env, id));
  for (let i = 0; i < ids.length; i += 2) {
    rows.push(
      ids.slice(i, i + 2).map((id) => ({
        t: `${id === current ? "✓ " : ""}${PROVIDERS[id].name}${PROVIDERS[id].free === "paid" ? " 💲" : ""}`,
        d: `p:${id}`,
      })),
    );
  }
  rows.push([{ t: "⬅️ Back", d: "menu" }]);
  return kb(rows);
}

function modelPanelText(env: Env, settings: Settings, list: ModelList | null): string {
  const providerId = settings.provider ?? env.DEFAULT_PROVIDER;
  const current = settings.model ?? PROVIDERS[providerId]?.model;
  return [`Models for ${PROVIDERS[providerId]?.name ?? providerId}:`, `Current: ${current}`, listAge(list)].join("\n");
}

function modelKeyboard(list: ModelList | null, current?: string): unknown {
  const rows: { t: string; d: string }[][] = [];
  const usable = (list?.models ?? []).filter((m) => `m:${m.id}`.length <= 64);
  const freeOnly = usable.filter((m) => m.free);
  const free = (freeOnly.length ? freeOnly : usable).slice(0, 20);
  for (let i = 0; i < free.length; i += 2) {
    rows.push(
      free.slice(i, i + 2).map((m) => ({
        t: `${m.id === current ? "✓ " : ""}${m.free === false ? "💲 " : ""}${m.id}`,
        d: `m:${m.id}`,
      })),
    );
  }
  rows.push([{ t: "⬅️ Back", d: "menu" }]);
  return kb(rows);
}

async function handleCallback(env: Env, q: TgCallbackQuery): Promise<void> {
  const userId = q.from?.id;
  const chatId = q.message?.chat.id;
  const messageId = q.message?.message_id;
  if (!userId || !chatId || !messageId) return;
  const admins = ids(env.ADMIN_USER_IDS);
  const allowed = ids(env.ALLOWED_USER_IDS);
  const answer = (text?: string) =>
    telegram(env, "answerCallbackQuery", {
      callback_query_id: q.id,
      ...(text ? { text } : {}),
    });
  if (!isAllowedUser(env, userId)) {
    await answer("Not allowed.");
    return;
  }
  const settings: Settings = JSON.parse((await env.KV.get(`user:${userId}`)) ?? "{}");
  const save = () => env.KV.put(`user:${userId}`, JSON.stringify(settings));
  const data = q.data ?? "";
  const edit = (text: string, markup: unknown) => editPanel(env, chatId, messageId, text, markup);
  try {
    if (data === "menu") {
      await answer();
      await edit(panelText(env, settings), await menuKeyboard(env, userId));
    } else if (data === "providers") {
      await answer();
      const current = settings.provider ?? env.DEFAULT_PROVIDER;
      await edit(providerPanelText(env, settings), providerKeyboard(env, current));
    } else if (data.startsWith("p:")) {
      const id = data.slice(2);
      if (!available(env, id)) {
        await answer("Unknown provider");
        return;
      }
      settings.provider = id;
      delete settings.model;
      if (PROVIDERS[id].free === "paid") settings.ack = PROVIDERS[id].model;
      else delete settings.ack;
      await save();
      await answer(`Provider: ${PROVIDERS[id].name}`);
      const list = await models(env, id);
      await edit(modelPanelText(env, settings, list), modelKeyboard(list, settings.model ?? PROVIDERS[id].model));
    } else if (data === "models") {
      await answer();
      const id = settings.provider ?? env.DEFAULT_PROVIDER;
      const list = await models(env, id);
      await edit(modelPanelText(env, settings, list), modelKeyboard(list, settings.model ?? PROVIDERS[id]?.model));
    } else if (data.startsWith("m:")) {
      const model = data.slice(2);
      settings.model = model;
      settings.ack = model;
      await save();
      await answer(`Model: ${model}`);
      await edit(panelText(env, settings), await menuKeyboard(env, userId));
    } else if (data === "settings") {
      await answer();
      await edit(panelText(env, settings), settingsKeyboard());
    } else if (data === "bench") {
      await answer("Running benchmark…");
      const text = await benchmarkCommand(env, userId, "run");
      await edit(text, await menuKeyboard(env, userId));
    } else if (data === "reset") {
      await env.KV.delete(`hist:${chatId}:${userId}`);
      await answer("Conversation cleared");
      await edit(panelText(env, settings), await menuKeyboard(env, userId));
    } else if (data === "refresh") {
      if (!admins.has(userId)) {
        await answer("Admins only.");
        return;
      }
      await answer("Refreshing…");
      const lines = await refreshAll(env);
      await edit(lines.join("\n") || "No provider configured.", await menuKeyboard(env, userId));
    } else if (data === "help") {
      await answer();
      await edit(HELP, kb([[{ t: "⬅️ Back", d: "menu" }]]));
    } else if (data === "keep") {
      settings.ack = settings.model ?? PROVIDERS[settings.provider ?? env.DEFAULT_PROVIDER]?.model;
      await save();
      await answer("Kept. Send your message again.");
      await edit(panelText(env, settings), await menuKeyboard(env, userId));
    } else {
      await answer();
    }
  } catch (e) {
    console.error(e);
    try {
      await answer("Something went wrong");
    } catch {}
  }
}

async function complete(env: Env, settings: Settings, messages: ChatMessage[]): Promise<string> {
  const chain = [
    settings.provider ?? env.DEFAULT_PROVIDER,
    ...(settings.chain ?? env.FALLBACK_CHAIN.split(",").map((s) => s.trim())),
  ];
  const deadline = Date.now() + Number(env.REPLY_TIMEOUT_MS);
  const errors: string[] = [];
  for (const id of [...new Set(chain)]) {
    if (!available(env, id)) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const p = PROVIDERS[id];
    let model = id === chain[0] && settings.model ? settings.model : p.model;
    if (id !== chain[0]) {
      const list = await cachedModels(env, id);
      if (status(list, model) === "paid" || status(list, model) === "missing") {
        // Never drop a fallback provider just because the cached list is stale
        // or mislabelled: switch to a free alternative when there is one,
        // otherwise still try the provider's default model.
        const alternative = freeAlternative(id, list);
        if (alternative) model = alternative;
      }
    }
    const key = apiKey(env, p);
    try {
      const res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, messages, ...(p.extra ?? {}) }),
        signal: AbortSignal.timeout(remaining),
      });
      if (!res.ok) {
        errors.push(
          res.status === 429 ? `${p.name}: rate limited (HTTP 429)` : `${p.name}: HTTP ${res.status}`,
        );
        continue;
      }
      const data: any = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (text) {
        return id === chain[0] ? text : `${text}\n\n(answered by ${p.name} as fallback)`;
      }
      errors.push(`${p.name}: empty response`);
    } catch (e) {
      errors.push(`${p.name}: ${(e as Error).name}`);
    }
  }
  return `All providers failed: ${errors.join("; ") || "no provider has a key"}`;
}

async function handleCommand(env: Env, msg: TgMessage, userId: number, settings: Settings): Promise<string | Panel> {
  const [command, ...rest] = (msg.text ?? "").split(/\s+/);
  const arg = rest.join(" ").trim();
  const name = command.split("@")[0];
  const save = () => env.KV.put(`user:${userId}`, JSON.stringify(settings));
  switch (name) {
    case "/start":
    case "/menu":
      return { text: panelText(env, settings), markup: await menuKeyboard(env, userId) };
    case "/help":
      return HELP;
    case "/reset":
      await env.KV.delete(`hist:${msg.chat.id}:${userId}`);
      return "Conversation cleared.";
    case "/provider":
      if (!arg) {
        const current = settings.provider ?? env.DEFAULT_PROVIDER;
        return { text: providerPanelText(env, settings), markup: providerKeyboard(env, current) };
      }
      if (!available(env, arg)) return `Unknown or unconfigured provider: ${arg}`;
      settings.provider = arg;
      delete settings.model;
      delete settings.ack;
      await save();
      return `Provider set to ${PROVIDERS[arg].name}, model ${PROVIDERS[arg].model}`;
    case "/model": {
      const id = settings.provider ?? env.DEFAULT_PROVIDER;
      if (!arg) {
        const list = await models(env, id);
        const current = settings.model ?? PROVIDERS[id]?.model;
        return { text: modelPanelText(env, settings, list), markup: modelKeyboard(list, current) };
      }
      settings.model = arg;
      delete settings.ack;
      await save();
      return `Model set to ${arg}`;
    }
    case "/keep":
      settings.ack = settings.model ?? PROVIDERS[settings.provider ?? env.DEFAULT_PROVIDER]?.model;
      await save();
      return `Keeping ${settings.ack}. Send your message again.`;
    case "/benchmark":
      return benchmarkCommand(env, userId, arg);
    case "/refresh": {
      if (!ids(env.ADMIN_USER_IDS).has(userId)) return "Admins only.";
      const lines = await refreshAll(env);
      return lines.join("\n") || "No provider configured.";
    }
    case "/persona":
      if (arg) settings.prompt = arg;
      else delete settings.prompt;
      await save();
      return arg ? "Persona saved." : "Persona reset to default.";
    default:
      return "Unknown command. /help";
  }
}

async function handleMessage(env: Env, msg: TgMessage, botUsername: string, botId: number): Promise<void> {
  const userId = msg.from?.id;
  let text = msg.text ?? "";
  if (!userId || !text) return;
  if (msg.chat.type !== "private") {
    const mention = `@${botUsername}`.toLowerCase();
    const index = text.toLowerCase().indexOf(mention);
    if (index >= 0) text = (text.slice(0, index) + text.slice(index + mention.length)).trim();
    else if (msg.reply_to_message?.from?.id !== botId) return;
  }
  const admins = ids(env.ADMIN_USER_IDS);
  const allowed = ids(env.ALLOWED_USER_IDS);
  if (!isAllowedUser(env, userId)) {
    await reply(env, msg.chat.id, `You are not on this bot's allowlist (your id: ${userId}).`);
    return;
  }
  const settings: Settings = JSON.parse((await env.KV.get(`user:${userId}`)) ?? "{}");
  if (text === "🎛 Menu") {
    await reply(env, msg.chat.id, panelText(env, settings), await menuKeyboard(env, userId));
    return;
  }
  if (text.startsWith("/")) {
    const cmd = text.split(/\s+/)[0].split("@")[0];
    if (cmd === "/start") {
      // Install the persistent Menu button above the keyboard, next to the
      // input field, so the panel is one tap away without typing /start.
      await telegram(env, "sendMessage", {
        chat_id: msg.chat.id,
        text: "👇",
        reply_markup: {
          keyboard: [[{ text: "🎛 Menu" }, { text: "🌐 Mini App", web_app: { url: `${APP_URL}&t=${await panelToken(env, userId)}` } }]],
          resize_keyboard: true,
          is_persistent: true,
        },
      });
    }
    const res = await handleCommand(env, msg, userId, settings);
    if (typeof res === "string") await reply(env, msg.chat.id, res);
    else await reply(env, msg.chat.id, res.text, res.markup);
    return;
  }
  const providerId = settings.provider ?? env.DEFAULT_PROVIDER;
  const model = settings.model ?? PROVIDERS[providerId]?.model;
  if (available(env, providerId) && settings.ack !== model) {
    const list = await models(env, providerId);
    const state = status(list, model);
    if (state === "paid" || state === "missing") {
      const alternative = freeAlternative(providerId, list);
      const reason = state === "paid" ? "is not free" : "is no longer listed by the provider";
      await reply(
        env,
        msg.chat.id,
        [
          `${model} ${reason}. Your message was not sent.`,
          alternative ? `Switch with /model ${alternative}` : "Choose another model with /model or /provider.",
          state === "paid" ? "Or send /keep to use it anyway (may be billed)." : "Or send /keep to try it anyway.",
        ].join("\n"),
        kb([
          [{ t: "🎛 Choose model", d: "models" }],
          [{ t: "Try anyway", d: "keep" }],
        ]),
      );
      return;
    }
  }
  const historyKey = `hist:${msg.chat.id}:${userId}`;
  const history: ChatMessage[] = JSON.parse((await env.KV.get(historyKey)) ?? "[]");
  const limit = Number(env.HISTORY_LENGTH);
  await telegram(env, "sendChatAction", { chat_id: msg.chat.id, action: "typing" });
  const answer = await complete(env, settings, [
    { role: "system", content: settings.prompt ?? env.SYSTEM_PROMPT },
    ...history.slice(-limit),
    { role: "user", content: text },
  ]);
  await reply(env, msg.chat.id, answer);
  history.push({ role: "user", content: text }, { role: "assistant", content: answer });
  await env.KV.put(historyKey, JSON.stringify(history.slice(-limit)));
}

async function refreshAll(env: Env): Promise<string[]> {
  const targets = Object.keys(PROVIDERS).filter((id) => available(env, id));
  const lists = await Promise.all(targets.map((id) => refreshModels(env, id)));
  return targets.map((id, i) => {
    const list = lists[i];
    if (!list) return `${PROVIDERS[id].name}: failed, no saved list`;
    const free = list.models.filter((m) => m.free).length;
    return `${PROVIDERS[id].name}: ${list.models.length} chat models, ${free} free${list.error ? ` (refresh failed: ${list.error}, kept list from ${age(list.at)})` : ""}`;
  });
}

async function runBenchmark(env: Env, cap: number, budgetMs: number): Promise<BenchResult[]> {
  const deadline = Date.now() + budgetMs;
  const targets = [];
  for (const id of Object.keys(PROVIDERS).filter((id) => available(env, id))) {
    const list = await models(env, id);
    const free = (list?.models ?? []).filter((m) => m.free).map((m) => m.id);
    const ordered = [PROVIDERS[id].model, ...free].filter((m, i, all) => free.includes(m) && all.indexOf(m) === i);
    if (ordered.length) targets.push({ id, ordered });
  }
  const picked: { provider: string; model: string; baseUrl: string; key?: string; extra?: Record<string, unknown> }[] = [];
  for (let round = 0; picked.length < cap && targets.some((t) => t.ordered.length > round); round++) {
    for (const t of targets) {
      if (picked.length >= cap || !t.ordered[round]) continue;
      picked.push({ provider: t.id, model: t.ordered[round], baseUrl: PROVIDERS[t.id].baseUrl, key: apiKey(env, PROVIDERS[t.id]), extra: PROVIDERS[t.id].extra });
    }
  }
  const results: BenchResult[] = [];
  for (const target of picked) results.push(await benchmarkModel(target, deadline, 8000));
  results.sort((a, b) => b.score - a.score);
  await env.KV.put("benchmark", JSON.stringify({ at: Date.now(), results }));
  return results;
}

async function benchmarkCommand(env: Env, userId: number, arg: string): Promise<string> {
  const allowed = env.BENCHMARK_ACCESS === "all" || ids(env.ADMIN_USER_IDS).has(userId);
  if (!allowed) return "Benchmarks are limited to admins.";
  const last = JSON.parse((await env.KV.get("benchmark")) ?? "null");
  if (arg !== "run") {
    return last ? formatResults(last.results, last.at, age(last.at)) : "No benchmark results yet. Send /benchmark run";
  }
  const cooldown = Number(env.BENCHMARK_COOLDOWN_S ?? "1800") * 1000;
  if (last && Date.now() - last.at < cooldown) return `Please wait ${Math.ceil((last.at + cooldown - Date.now()) / 60000)} min.`;
  const results = await runBenchmark(env, Number(env.BENCHMARK_MAX_MODELS ?? "2"), 20000);
  return formatResults(results, Date.now(), "just now");
}

async function botIdentity(env: Env): Promise<{ username: string; id: number }> {
  const cached = await env.KV.get("bot:me");
  if (cached) return JSON.parse(cached);
  const me = (await telegram(env, "getMe", {})).result;
  const identity = { username: me.username, id: me.id };
  await env.KV.put("bot:me", JSON.stringify(identity));
  return identity;
}

const APP_URL = "https://tg-ai-bot.awvzvnvmfomyxzhbhi5822.workers.dev/app?v=6";

async function hmacHex(key: ArrayBuffer | Uint8Array, data: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", key as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Validate Telegram Mini App initData; returns the user id or null.
async function validateInitData(env: Env, initData: string): Promise<number | null> {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    params.delete("signature");
    const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
    const secretHex = await hmacHex(new TextEncoder().encode("WebAppData"), env.TELEGRAM_BOT_TOKEN);
    const secret = Uint8Array.from(secretHex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
    const expected = await hmacHex(secret, checkString);
    if (expected !== hash) return null;
    const authDate = Number(params.get("auth_date") ?? 0);
    if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
    const user = JSON.parse(params.get("user") ?? "{}");
    return typeof user.id === "number" ? user.id : null;
  } catch {
    return null;
  }
}

async function apiState(env: Env, userId: number): Promise<unknown> {
  const settings: Settings = JSON.parse((await env.KV.get(`user:${userId}`)) ?? "{}");
  const providerId = settings.provider ?? env.DEFAULT_PROVIDER;
  return {
    provider: providerId,
    model: settings.model ?? PROVIDERS[providerId]?.model ?? "?",
    persona: settings.prompt ? "custom" : "default",
    prompt: settings.prompt ?? "",
    defaultPrompt: env.SYSTEM_PROMPT,
    allowedIds: env.ALLOWED_USER_IDS ?? "",
    adminIds: env.ADMIN_USER_IDS ?? "",
    chain: [...new Set([providerId, ...(settings.chain ?? env.FALLBACK_CHAIN.split(",").map((s) => s.trim()))])].filter((id) =>
      available(env, id),
    ),
    providers: Object.entries(PROVIDERS)
      .filter(([id]) => available(env, id))
      .map(([id, p]) => ({ id, name: p.name, model: p.model, paid: p.free === "paid" })),
  };
}

async function handleApi(env: Env, request: Request, path: string): Promise<Response> {
  const json = (body: unknown, statusCode = 200) =>
    new Response(JSON.stringify(body), { status: statusCode, headers: { "content-type": "application/json" } });
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }
  let userId = await validateInitData(env, String(body.initData ?? ""));
  if (!userId && body.token) {
    const [expRaw, sig] = String(body.token).split(".");
    const exp = Number(expRaw);
    if (exp && sig && Date.now() / 1000 < exp) {
      for (const candidate of [...ids(env.ALLOWED_USER_IDS), ...ids(env.ADMIN_USER_IDS)]) {
        const expected = (await hmacHex(new TextEncoder().encode(env.TELEGRAM_BOT_TOKEN), `panel:${candidate}:${exp}`)).slice(0, 32);
        if (expected === sig) { userId = candidate; break; }
      }
    }
  }
  if (!userId) return json({ error: "invalid initData" }, 401);
  const allowed = ids(env.ALLOWED_USER_IDS);
  const admins = ids(env.ADMIN_USER_IDS);
  if (!isAllowedUser(env, userId)) return json({ error: "not allowed" }, 403);

  if (path === "/api/state") return json(await apiState(env, userId));

  if (path === "/api/models") {
    const providerId = String(body.provider ?? "");
    if (!available(env, providerId)) return json({ error: "unknown provider" }, 400);
    const list = await models(env, providerId);
    const settings: Settings = JSON.parse((await env.KV.get(`user:${userId}`)) ?? "{}");
    const current = settings.model ?? PROVIDERS[providerId].model;
    const free = (list?.models ?? []).filter((m) => m.free === true).map((m) => m.id);
    const all = [...new Set([current, ...free])].slice(0, 40);
    return json({ provider: providerId, current, models: all, updated: list ? age(list.at) : "unavailable" });
  }

  if (path === "/api/set") {
    const settings: Settings = JSON.parse((await env.KV.get(`user:${userId}`)) ?? "{}");
    if (body.provider !== undefined) {
      const providerId = String(body.provider);
      if (!available(env, providerId)) return json({ error: "unknown provider" }, 400);
      settings.provider = providerId;
      delete settings.model;
      delete settings.ack;
    }
    if (body.model !== undefined) {
      const model = String(body.model).trim();
      if (!model || model.length > 200) return json({ error: "bad model" }, 400);
      settings.model = model;
      settings.ack = model;
    }
    if (body.chain !== undefined) {
      if (!Array.isArray(body.chain)) return json({ error: "bad chain" }, 400);
      const chain: string[] = [...new Set<string>(body.chain.map((x: unknown) => String(x)))].filter((id) =>
        available(env, id),
      );
      if (!chain.length || chain.length > 10) return json({ error: "bad chain" }, 400);
      settings.chain = chain;
    }
    if (body.prompt !== undefined) {
      const prompt = String(body.prompt).trim();
      if (prompt.length > 2000) return json({ error: "prompt too long" }, 400);
      if (prompt) settings.prompt = prompt;
      else delete settings.prompt;
    }
    await env.KV.put(`user:${userId}`, JSON.stringify(settings));
    return json(await apiState(env, userId));
  }

  if (path === "/api/reset") {
    await env.KV.delete(`hist:${userId}:${userId}`);
    return json({ ok: true });
  }

  return json({ error: "not found" }, 404);
}

const APP_HTML_GZ = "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";
let APP_HTML_CACHE: string | null = null;
async function appHtml(): Promise<string> {
  if (APP_HTML_CACHE) return APP_HTML_CACHE;
  const bytes = Uint8Array.from(atob(APP_HTML_GZ), (c) => c.charCodeAt(0));
  const stream = new DecompressionStream("gzip");
  const text = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).text();
  APP_HTML_CACHE = text;
  return text;
}

// ---- TBXark admin panel backend (exact upstream page, GratisBot engine) ----

interface CustomProvider {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  models: string[];
  enabled: boolean;
}

let KV_KEYS: Record<string, string> = {};
let CUSTOM_PROVIDERS: CustomProvider[] = [];
let ALLOWLIST: number[] = [];

async function loadRuntime(env: Env): Promise<void> {
  try {
    KV_KEYS = JSON.parse((await env.KV.get("keys")) ?? "{}");
    CUSTOM_PROVIDERS = JSON.parse((await env.KV.get("customProviders")) ?? "[]");
    ALLOWLIST = JSON.parse((await env.KV.get("allowlist")) ?? "[]");
  } catch {
    KV_KEYS = {};
    CUSTOM_PROVIDERS = [];
    ALLOWLIST = [];
  }
  for (const cp of CUSTOM_PROVIDERS) {
    PROVIDERS[cp.id] = {
      name: cp.label || cp.id,
      baseUrl: cp.baseUrl,
      keyVar: `KVKEY_${cp.id}`,
      model: cp.model,
      free: "all",
    };
  }
}

function isAllowedUser(env: Env, userId: number): boolean {
  const admins = ids(env.ADMIN_USER_IDS);
  const allowed = ids(env.ALLOWED_USER_IDS);
  if (admins.has(userId)) return true;
  if (!allowed.size && !ALLOWLIST.length) return true;
  return allowed.has(userId) || ALLOWLIST.includes(userId);
}

async function rpcAuth(env: Env, request: Request): Promise<number | null> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const [expRaw, sig] = token.split(".");
  const exp = Number(expRaw);
  if (!exp || !sig || Date.now() / 1000 >= exp) return null;
  for (const candidate of ids(env.ADMIN_USER_IDS)) {
    const expected = (await hmacHex(new TextEncoder().encode(env.TELEGRAM_BOT_TOKEN), `panel:${candidate}:${exp}`)).slice(0, 32);
    if (expected === sig) return candidate;
  }
  return null;
}

async function buildMaskedConfig(env: Env, adminId: number): Promise<unknown> {
  const settings: Settings = JSON.parse((await env.KV.get(`user:${adminId}`)) ?? "{}");
  const current = settings.provider ?? env.DEFAULT_PROVIDER;
  const chain = [...new Set([current, ...(settings.chain ?? env.FALLBACK_CHAIN.split(",").map((s) => s.trim()))])];
  const chatProviders = [];
  for (const [id, p] of Object.entries(PROVIDERS)) {
    const isCustom = CUSTOM_PROVIDERS.some((c) => c.id === id);
    if (!isCustom && !available(env, id) && !chain.includes(id)) continue;
    const list = await cachedModels(env, id);
    const freeModels = (list?.models ?? []).filter((m) => m.free === true).map((m) => m.id).slice(0, 30);
    const model = id === current && settings.model ? settings.model : p.model;
    chatProviders.push({
      id,
      protocol: "openai",
      label: p.name,
      enabled: chain.includes(id),
      hasApiKey: !!apiKey(env, p) || !!KV_KEYS[id],
      apiKey: "",
      baseUrl: p.baseUrl,
      model,
      models: [...new Set([model, ...freeModels])],
      extraParams: {},
      options: {},
    });
  }
  chatProviders.sort((a, b) => {
    const ia = chain.indexOf(a.id);
    const ib = chain.indexOf(b.id);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return {
    version: 1,
    defaultChatProvider: current,
    defaultImageProvider: null,
    settings: {
      publicBaseUrl: "https://tg-ai-bot.awvzvnvmfomyxzhbhi5822.workers.dev",
      systemInitMessage: settings.prompt ?? env.SYSTEM_PROMPT,
      language: "en",
      updateBranch: "",
      streamMode: false,
      safeMode: false,
      debugMode: false,
      devMode: false,
      chatCompleteApiTimeout: Math.round(Number(env.REPLY_TIMEOUT_MS) / 1000),
      maxOutputTokens: 0,
      telegramMinStreamInterval: 0,
      defaultParseMode: "Markdown",
      extraMessageContext: false,
      showReplyButton: true,
      modelListColumns: 2,
      hideCommandButtons: [],
      telegramApiDomain: "api.telegram.org",
      telegramPhotoSizeOffset: 0,
      telegramImageTransferMode: "url",
      allowAllUsers: false,
      groupChatBotEnable: true,
      groupChatBotShareMode: false,
      allowedUserIds: [...new Set([...ids(env.ALLOWED_USER_IDS), ...ALLOWLIST])].map(String),
      allowedGroupIds: [],
      autoTrimHistory: true,
      maxHistoryLength: Number(env.HISTORY_LENGTH),
      maxTokenLength: 0,
      historyImagePlaceholder: "",
    },
    chatProviders,
    imageProviders: [],
    plugins: [],
    customCommands: [],
  };
}

async function saveMaskedConfig(env: Env, adminId: number, config: any): Promise<void> {
  const settings: Settings = JSON.parse((await env.KV.get(`user:${adminId}`)) ?? "{}");
  const providers: any[] = Array.isArray(config?.chatProviders) ? config.chatProviders : [];
  const custom: CustomProvider[] = [];
  for (const p of providers) {
    const id = String(p.id ?? "").trim();
    if (!id) continue;
    if (p.apiKey) KV_KEYS[id] = String(p.apiKey);
    if (p.clearApiKey) delete KV_KEYS[id];
    if (!PROVIDERS[id] || CUSTOM_PROVIDERS.some((c) => c.id === id)) {
      custom.push({
        id,
        label: String(p.label ?? id),
        baseUrl: String(p.baseUrl ?? ""),
        model: String(p.model ?? ""),
        models: Array.isArray(p.models) ? p.models.map(String) : [],
        enabled: p.enabled !== false,
      });
    }
  }
  CUSTOM_PROVIDERS = custom;
  await env.KV.put("customProviders", JSON.stringify(custom));
  await env.KV.put("keys", JSON.stringify(KV_KEYS));
  await loadRuntime(env);

  const enabled = providers.filter((p) => p.enabled !== false).map((p) => String(p.id));
  const defaultId = String(config?.defaultChatProvider ?? enabled[0] ?? env.DEFAULT_PROVIDER);
  if (PROVIDERS[defaultId]) {
    settings.provider = defaultId;
    const def = providers.find((p) => String(p.id) === defaultId);
    if (def?.model) {
      settings.model = String(def.model);
      settings.ack = String(def.model);
    }
    settings.chain = [...new Set([defaultId, ...enabled])].filter((id) => PROVIDERS[id]);
  }
  const s = config?.settings ?? {};
  if (typeof s.systemInitMessage === "string") {
    const prompt = s.systemInitMessage.trim();
    if (prompt && prompt !== env.SYSTEM_PROMPT) settings.prompt = prompt.slice(0, 2000);
    else delete settings.prompt;
  }
  if (Array.isArray(s.allowedUserIds)) {
    ALLOWLIST = s.allowedUserIds.map((x: unknown) => Number(x)).filter((n: number) => Number.isInteger(n) && n !== 0);
    await env.KV.put("allowlist", JSON.stringify(ALLOWLIST));
  }
  await env.KV.put(`user:${adminId}`, JSON.stringify(settings));
}

async function handleRpc(env: Env, request: Request): Promise<Response> {
  const reply = (result: unknown) =>
    new Response(JSON.stringify({ result }), { headers: { "content-type": "application/json" } });
  const fail = (message: string, code = 400) =>
    new Response(JSON.stringify({ error: { code, message } }), {
      status: code === 401 ? 401 : 200,
      headers: { "content-type": "application/json" },
    });
  let body: any;
  try {
    body = await request.json();
  } catch {
    return fail("bad request");
  }
  const method = String(body.method ?? "");
  const params = body.params ?? {};

  if (method === "admin.authInfo") {
    return reply({ passwordEnabled: false, hasAdminId: true, hasToken: true });
  }
  if (method === "pages.info") {
    return reply({ version: "gratisbot", timestamp: Date.now(), hasToken: true });
  }
  if (method === "admin.login") {
    if (params.initData) {
      const userId = await validateInitData(env, String(params.initData));
      if (userId && ids(env.ADMIN_USER_IDS).has(userId)) {
        return reply({ token: await panelToken(env, userId) });
      }
      return fail("not an admin", 401);
    }
    return fail("password login is disabled; open the panel from Telegram", 401);
  }

  const adminId = await rpcAuth(env, request);
  if (!adminId) return fail("unauthorized", 401);

  switch (method) {
    case "admin.meta":
      return reply({
        chatProtocols: [
          {
            id: "openai",
            label: "OpenAI Compatible",
            defaultBaseUrl: "https://api.openai.com/v1",
            modelList: "openai",
            usesBaseUrl: true,
            usesApiKey: true,
          },
        ],
        imageProtocols: [],
        workersBinding: false,
      });
    case "admin.config.get":
      return reply(await buildMaskedConfig(env, adminId));
    case "admin.config.save":
      await saveMaskedConfig(env, adminId, params);
      return reply({ ok: true });
    case "admin.agents":
      return reply({ chat: null, image: null });
    case "admin.models": {
      const providerId = String(params.provider?.id ?? "");
      if (PROVIDERS[providerId]) {
        const list = await models(env, providerId);
        const idsList = (list?.models ?? []).map((m) => m.id);
        return reply({ models: idsList.length ? idsList : [PROVIDERS[providerId].model] });
      }
      const baseUrl = String(params.provider?.baseUrl ?? "").replace(/\/$/, "");
      const key = String(params.provider?.apiKey ?? "") || KV_KEYS[providerId] || "";
      if (!baseUrl) return reply({ models: [], error: "no base URL" });
      try {
        const res = await fetch(`${baseUrl}/models`, {
          headers: key ? { authorization: `Bearer ${key}` } : {},
        });
        const data: any = await res.json();
        return reply({ models: (data.data ?? []).map((m: any) => String(m.id)) });
      } catch (e) {
        return reply({ models: [], error: (e as Error).message });
      }
    }
    case "init.bind": {
      const res = await telegram(env, "setWebhook", {
        url: "https://tg-ai-bot.awvzvnvmfomyxzhbhi5822.workers.dev",
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
      });
      return reply({ outcome: res.ok ? "ok" : "error", domain: "tg-ai-bot.awvzvnvmfomyxzhbhi5822.workers.dev", result: res });
    }
    default:
      return fail(`unknown method ${method}`, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    await loadRuntime(env);
    if (path === "/rpc") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      return handleRpc(env, request);
    }
    if (path === "/app" || path === "/admin") {
      return new Response(await appHtml(), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (path.startsWith("/api/")) {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      return handleApi(env, request, path);
    }
    if (request.method !== "POST") return new Response("bot webhook is running");
    if (env.WEBHOOK_SECRET && request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }
    const update: any = await request.json();
    if (update.message) {
      const me = await botIdentity(env);
      try {
        await handleMessage(env, update.message, me.username, me.id);
      } catch (e) {
        console.error(e);
      }
    }
    if (update.callback_query) {
      try {
        await handleCallback(env, update.callback_query);
      } catch (e) {
        console.error(e);
      }
    }
    return new Response("ok");
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log((await refreshAll(env)).join("\n"));
    const cap = Number(env.BENCHMARK_CRON_MAX_MODELS ?? "0");
    if (cap > 0) console.log(formatResults(await runBenchmark(env, cap, 600000), Date.now(), "just now"));
  },
};
