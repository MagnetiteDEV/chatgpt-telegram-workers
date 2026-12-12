import type { Message } from '@chatgpt-telegram-workers/ai';
import type { AppConfig } from '@chatgpt-telegram-workers/config';
import type { ChatAgent, HistoryModifier, StreamHandler } from './types';
import { buildChatAgents } from './agent';
import { ENV } from '@chatgpt-telegram-workers/config';

const HTML_TAG = /<\/?(?:html|head|body|div|span|p|a|b|strong|i|em|u|s|code|pre|blockquote|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|hr|img|font|small|sub|sup)(?:\s[^>]*)?\/?>/gi;
const BLOCK_TAG = /<\/?(?:div|p|li|h[1-6]|tr|blockquote|pre|ul|ol|table)(?:\s[^>]*)?\/?>/gi;

/**
 * پاک‌سازی خروجی مدل: بعضی پرووایدرها پاسخ خالی/HTML برمی‌گردانند
 * (صدها «<br>» لفظی). تگ‌ها حذف، <br> به خط جدید، و خط‌های خالی
 * اضافی جمع می‌شوند. خروجیِ صرفاً تگ/فاصله بعد از این تابع خالی است.
 */
export function sanitizeLLMText(raw: string): string {
    if (!raw) return '';
    let text = raw
        .replace(/&lt;br\s*\/?&gt;/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<hr\s*\/?>/gi, '\n')
        .replace(BLOCK_TAG, '\n')
        .replace(HTML_TAG, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");
    text = text
        .split('\n')
        .map(line => line.replace(/[ \t]+$/g, ''))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');
    return text.trim();
}

function textOf(message: Message): string {
    if (typeof message.content === 'string') {
        return message.content;
    }
    return message.content
        .filter(part => part.type === 'text')
        .map(part => part.text)
        .join('');
}

/** 保留最近 maxLength 条与 maxToken 文本长度内的历史 */
function trimHistory(history: Message[], maxLength: number, maxToken: number): Message[] {
    let list = history;
    if (maxLength >= 0 && list.length > maxLength) {
        list = list.slice(-maxLength);
    }
    if (maxToken > 0) {
        let tokens = 0;
        for (let i = list.length - 1; i >= 0; i--) {
            tokens += textOf(list[i]).length;
            if (tokens > maxToken) {
                list = list.slice(i + 1);
                break;
            }
        }
    }
    return list;
}

async function loadHistory(key: string, config: AppConfig): Promise<Message[]> {
    let history: Message[] = [];
    try {
        const parsed = JSON.parse(await ENV.DATABASE.get(key));
        if (Array.isArray(parsed)) {
            history = parsed.filter(m => m && typeof m.content !== 'string' || (m && m.content.trim()));
        }
    } catch (e) {
        console.error(e);
    }
    const { autoTrimHistory, maxHistoryLength, maxTokenLength, historyImagePlaceholder } = config.settings;
    // پاک‌سازی تاریخچه‌های قدیمی که ممکن است URL عکس حاوی توکن بات داشته باشند
    history = history.map(m => stripImages(m, historyImagePlaceholder || '[image]'));
    // حذف پسوند فنی قدیمی فال‌بک از تاریخچه تا مدل تقلیدش نکند
    history = history.map(m => typeof m.content === 'string'
        ? { ...m, content: m.content.replace(/\n*\(answered by [^)]* as fallback\)\s*$/, '') }
        : m);
    // پاک‌سازی پاسخ‌های اسپمی قدیمی (مثل صدها <br>) از تاریخچه؛ خالی‌ها حذف می‌شوند
    history = history
        .map(m => (m.role === 'assistant' && typeof m.content === 'string'
            ? { ...m, content: sanitizeLLMText(m.content) }
            : m))
        .filter(m => !(m.role === 'assistant' && typeof m.content === 'string' && !m.content.trim()));
    if (autoTrimHistory && maxHistoryLength > 0) {
        history = trimHistory(history, maxHistoryLength, maxTokenLength);
    }
    return history;
}

/** 用占位符替换消息中的图片,避免历史里堆积大体积 base64 */
function stripImages(message: Message, placeholder: string): Message {
    if (typeof message.content === 'string') {
        return message;
    }
    const imageCount = message.content.filter(part => part.type === 'image').length;
    if (imageCount === 0) {
        return message;
    }
    // URL عکس تلگرام حاوی توکن بات است و نباید در تاریخچه ذخیره یا به پرووایدر بعدی پاس داده شود
    const lastText = message.content.findLast(part => part.type === 'text');
    if (!lastText) {
        return { role: message.role, content: placeholder.repeat(imageCount).trim() };
    }
    const content = message.content
        .filter(part => part.type !== 'image')
        .map(part =>
            part === lastText
                ? { type: 'text' as const, text: part.text + ` ${placeholder}`.repeat(imageCount) }
                : part,
        );
    return { role: message.role, content };
}

/**
 * 加载历史、可选地交由 modifier 变换,再请求 agent,并按需写回历史。
 * 返回助手最终文本。
 */
export async function requestCompletionsFromLLM(
    message: Message | null,
    historyKey: string,
    config: AppConfig,
    agent: ChatAgent,
    modifier: HistoryModifier | null,
    onStream: StreamHandler | null,
    memoryContext?: string,
): Promise<string> {
    if (!historyKey) {
        throw new Error('History key not found');
    }
    const { autoTrimHistory, maxHistoryLength, historyImagePlaceholder } = config.settings;
    const historyDisabled = autoTrimHistory && maxHistoryLength <= 0;

    let history = await loadHistory(historyKey, config);
    if (modifier) {
        const modified = modifier(history, message);
        history = modified.history;
        message = modified.message;
    }
    if (!message) {
        throw new Error('Message is empty');
    }

    let text = '';
    let streamed = false;
    const trackingStream: StreamHandler | null = onStream
        ? async (chunk: string) => {
            // chunk متن تجمعی + «\n...» است؛ اسپم تگ/خط خالی نباید به کاربر برسد
            // و نباید «استریم‌شده» حساب شود، وگرنه فال‌بک قفل می‌شود
            const clean = sanitizeLLMText(chunk.replace(/\n\.\.\.$/, ''));
            if (!clean) return;
            streamed = true;
            await onStream(`${clean}\n...`);
        }
        : null;
    const memoryMsg: Message[] = memoryContext ? [{ role: 'system', content: `Long-term memory of this chat (use naturally; entries explicitly marked verbatim may be quoted exactly when relevant):\n${memoryContext}` }] : [];
    try {
        text = sanitizeLLMText(await agent.chat([...memoryMsg, ...history, message], trackingStream));
        if (!text.trim()) throw new Error('Empty response');
        // متنِ صرفاً خطا (مثل maintenance) پاسخ موفق نیست؛ فال‌بک باید فعال شود
        if (/^\s*Error:\s/.test(text)) throw new Error(text.trim().replace(/^Error:\s*/, ''));
    } catch (e) {
        if (streamed) throw e;
        // ترتیب بر اساس اندازه‌گیری زنده 2026-12-08: Luna اول (پیش‌فرض کاربر)، بعد سریع‌ترین‌ها؛ Z.AI اشباع و OpenRouter کند آخرند
        const order = ['chat-7a01xh', 'chat-1ecb0x', 'nim', 'gemini', 'zai', 'openrouter', 'workers-ai', 'coarena'];
        const seen = new Set<string>([agent.name]);
        const fbTimeout = Math.min(config.settings.chatCompleteApiTimeout > 0 ? config.settings.chatCompleteApiTimeout : 25, 25);
        const fallbacks = buildChatAgents({ ...config, settings: { ...config.settings, chatCompleteApiTimeout: fbTimeout } })
            .filter(a => !seen.has(a.name) && seen.add(a.name))
            .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
        let lastError: unknown = e;
        const deadline = Date.now() + 75_000;
        for (const fb of fallbacks) {
            if (Date.now() > deadline) break;
            try {
                text = sanitizeLLMText(await fb.chat([...memoryMsg, ...history, message], trackingStream));
                if (text.trim() && !/^\s*Error:\s/.test(text)) { lastError = null; break; }
                if (text.trim()) lastError = new Error(text.trim().replace(/^Error:\s*/, ''));
            } catch (err) { lastError = err; if (streamed) break; }
        }
        if (lastError) throw lastError;
    }
    if (!historyDisabled) {
        const stored = stripImages(message, historyImagePlaceholder || '[image]');
        const next: Message[] = [...history, stored, { role: 'assistant', content: text }];
        await ENV.DATABASE.put(historyKey, JSON.stringify(next)).catch(console.error);
    }
    return text;
}
