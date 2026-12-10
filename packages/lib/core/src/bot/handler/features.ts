import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { loadChatLLM, requestCompletionsFromLLM } from '@chatgpt-telegram-workers/agent';
import { ENV } from '@chatgpt-telegram-workers/config';
import { createTelegramBotAPI, MessageSender } from '@chatgpt-telegram-workers/telegram';
import { normalizeFa, stripWakeWord } from './fautil';

/**
 * Group poll/quiz, reply translation, and link summarization.
 * «گودی نظرسنجی سؤال؟ گزینه۱، گزینه۲» · «گودی کوییز سؤال؟ الف، *ب، ج»
 * reply + «گودی ترجمه [انگلیسی]» · «گودی خلاصه کن <link>» (or reply to a link)
 */

/** One-shot LLM call through the existing provider chain + fallback, no history kept. */
export async function llmOneshot(prompt: string): Promise<string> {
    const agent = loadChatLLM(ENV.CONFIG);
    if (!agent) throw new Error('LLM is not enabled');
    const key = `oneshot:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
    try {
        return await requestCompletionsFromLLM(
            { role: 'user', content: prompt }, key, ENV.CONFIG, agent, null, null,
        );
    } finally {
        await ENV.DATABASE?.delete(key).catch(() => undefined);
    }
}

// ---------------------------------------------------------------- poll / quiz

export interface ParsedPoll {
    question: string;
    options: string[];
    correctIndex: number | null; // quiz only
}

/**
 * Parse «سؤال؟ گزینه۱، گزینه۲» (options split on ، , ؛ ; | or newline).
 * Quiz: mark the correct option with a leading * or ✅.
 */
export function parsePoll(input: string, quiz: boolean): ParsedPoll | { error: string } {
    const text = input.trim();
    const qEnd = text.search(/[؟?]/);
    let question: string;
    let rest: string;
    if (qEnd >= 0) {
        question = text.slice(0, qEnd + 1).trim();
        rest = text.slice(qEnd + 1).trim();
    } else {
        const nl = text.indexOf('\n');
        if (nl < 0) return { error: 'فرمتش اینه: گودی نظرسنجی سؤال؟ گزینه۱، گزینه۲' };
        question = text.slice(0, nl).trim();
        rest = text.slice(nl + 1).trim();
    }
    let correctIndex: number | null = null;
    const options = rest
        .split(/[،,؛;|\n]+/)
        .map(o => o.trim())
        .filter(Boolean)
        .map((o, i) => {
            if (/^[*✅]/.test(o)) {
                correctIndex = i;
                return o.replace(/^[*✅]\s*/, '').trim();
            }
            return o;
        })
        .filter(Boolean);
    if (!question) return { error: 'سؤال نظرسنجی خالیه.' };
    if (question.length > 300) return { error: 'سؤال خیلی بلنده (حداکثر ۳۰۰ حرف).' };
    if (options.length < 2) return { error: 'حداقل ۲ گزینه لازم داره؛ گزینه‌ها رو با «،» جدا کن.' };
    if (options.length > 10) return { error: 'حداکثر ۱۰ گزینه می‌تونم بذارم.' };
    if (options.some(o => o.length > 100)) return { error: 'هر گزینه حداکثر ۱۰۰ حرف می‌تونه باشه.' };
    if (quiz && correctIndex === null) {
        return { error: 'برای کوییز گزینه درست رو با * مشخص کن؛ مثلاً: گودی کوییز پایتخت ایتالیا؟ میلان، *رم، ونیز' };
    }
    return { question, options, correctIndex: quiz ? correctIndex : null };
}

const POLL_RE = /^(نظرسنجی|کوییز|کوئیز|quiz|poll)\s*[:：]?\s+(.+)$/is;

// ------------------------------------------------------------------- translate

const LANGUAGES: Record<string, string> = {
    'فارسی': 'Persian (Farsi)', 'انگلیسی': 'English', 'آلمانی': 'German',
    'فرانسوی': 'French', 'فرانسه': 'French', 'ایتالیایی': 'Italian',
    'اسپانیایی': 'Spanish', 'عربی': 'Arabic', 'ترکی': 'Turkish',
    'ترکی استانبولی': 'Turkish', 'روسی': 'Russian', 'چینی': 'Chinese (Simplified)',
    'ژاپنی': 'Japanese', 'کره ای': 'Korean', 'هلندی': 'Dutch', 'پرتغالی': 'Portuguese',
    'اردو': 'Urdu', 'پشتو': 'Pashto', 'کردی': 'Kurdish (Sorani)', 'آذری': 'Azerbaijani',
    'هندی': 'Hindi', 'سوئدی': 'Swedish', 'نروژی': 'Norwegian', 'دانمارکی': 'Danish',
    'فنلاندی': 'Finnish', 'لهستانی': 'Polish', 'یونانی': 'Greek', 'عبری': 'Hebrew',
    'اوکراینی': 'Ukrainian', 'چک': 'Czech', 'مجارستانی': 'Hungarian',
};
const LANG_NAMES = Object.keys(LANGUAGES).sort((a, b) => b.length - a.length);
const TRANSLATE_RE = new RegExp(
    `^ترجمه(?:\\s*اش)?(?:\\s*کن)?(?:\\s+(?:به\\s+)?(${LANG_NAMES.join('|')}))?(?:\\s+(.+))?$`, 's',
);

// --------------------------------------------------------------------- summary

const URL_RE = /https?:\/\/[^\s<>"'»«]+/i;

export function extractUrl(text: string): string | null {
    const m = text.match(URL_RE);
    return m ? m[0].replace(/[.,;:!?؟،؛)\]]+$/g, '') : null;
}

/** SSRF guard: public http/https only; block private/local/reserved hosts. */
export function isPublicHttpUrl(raw: string): URL | null {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') ||
        host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
        return null;
    }
    // IPv6 literal: only global unicast (2000::/3) is public.
    if (host.includes(':')) {
        const first = parseInt(host.split(':')[0] || '0', 16);
        if (!(first >= 0x2000 && first < 0x4000)) return null;
        return url;
    }
    // IPv4 literal (WHATWG URL already normalized hex/octal forms): block non-public ranges.
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        const blocked =
            a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) || // CGNAT
            (a === 169 && b === 254) || // link-local / cloud metadata
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && (b === 168 || b === 0 || b === 88)) ||
            (a === 198 && (b === 18 || b === 19 || b === 51)) ||
            (a === 203 && b === 0);
        return blocked ? null : url;
    }
    if (!host.includes('.')) return null; // bare intranet hostname
    return url;
}

function decodeEntities(s: string): string {
    return s
        .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

export function htmlToText(html: string): { title: string; text: string } {
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ||
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const title = titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
    const body = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<(nav|header|footer|aside|form|svg)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/(p|div|li|h[1-6]|tr|article|section|blockquote)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
    const text = decodeEntities(body)
        .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l.length > 1).join('\n');
    return { title, text };
}

const MAX_PAGE_BYTES = 600_000;
const MAX_TEXT_CHARS = 200_000;

async function fetchPageText(start: URL): Promise<{ title: string; text: string; finalUrl: string }> {
    let url = start;
    for (let hop = 0; hop <= 3; hop++) {
        const resp = await fetch(url.toString(), {
            redirect: 'manual',
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; GooudiBot/1.0; link summarizer)',
                Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
            },
            signal: AbortSignal.timeout(10_000),
        });
        if (resp.status >= 300 && resp.status < 400) {
            const loc = resp.headers.get('location');
            if (!loc || hop === 3) throw new Error('ریدایرکت‌های صفحه تموم نشد');
            const next = isPublicHttpUrl(new URL(loc, url).toString());
            if (!next) throw new Error('لینک به آدرس داخلی/خصوصی ریدایرکت می‌شه و بازش نمی‌کنم');
            url = next;
            continue;
        }
        if (!resp.ok) throw new Error(`صفحه جواب ${resp.status} داد`);
        const ctype = (resp.headers.get('content-type') || '').toLowerCase();
        if (ctype && !/(text\/html|application\/xhtml|text\/plain)/.test(ctype)) {
            throw new Error(`این لینک صفحه متنی نیست (${ctype.split(';')[0]})`);
        }
        // Stream with a hard byte cap; never buffer an unbounded body.
        const reader = resp.body?.getReader();
        if (!reader) throw new Error('بدنه صفحه خونده نشد');
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_PAGE_BYTES) {
                await reader.cancel().catch(() => undefined);
                break;
            }
            chunks.push(value);
        }
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let offset = 0;
        for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
        const html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        const { title, text } = ctype.includes('text/plain')
            ? { title: '', text: html }
            : htmlToText(html);
        return { title, text: text.slice(0, MAX_TEXT_CHARS), finalUrl: url.toString() };
    }
    throw new Error('ریدایرکت‌های صفحه تموم نشد');
}

const SUMMARY_RE = /^(?:خلاصه(?:\s*اش)?(?:\s*کن)?|summarize|summary)(?:\s+(.+))?$/is;

// --------------------------------------------------------------------- handler

export class FeaturesHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const raw = (message.text || '').trim();
        if (!raw) return null;
        const text = stripWakeWord(normalizeFa(raw));
        const token = context.SHARE_CONTEXT.botToken;
        const sender = MessageSender.fromMessage(token, message);
        const replied = message.reply_to_message;
        const repliedText = (replied?.text || replied?.caption || '').trim();

        try {
            // ---- poll / quiz
            const pollMatch = text.match(POLL_RE);
            if (pollMatch) {
                const quiz = /کوییز|کوئیز|quiz/i.test(pollMatch[1]);
                const parsed = parsePoll(pollMatch[2], quiz);
                if ('error' in parsed) return sender.sendPlainText(parsed.error);
                const api = createTelegramBotAPI(token);
                const resp = await api.sendPoll({
                    chat_id: message.chat.id,
                    question: parsed.question,
                    options: parsed.options.map(o => ({ text: o })),
                    is_anonymous: false,
                    ...(quiz
                        ? { type: 'quiz' as const, correct_option_id: parsed.correctIndex ?? 0 }
                        : { type: 'regular' as const }),
                    ...(message.is_topic_message ? { message_thread_id: message.message_thread_id } : {}),
                    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
                } as any);
                if (!resp.ok) {
                    const err = await resp.json().catch(() => null) as any;
                    return sender.sendPlainText(`نظرسنجی ساخته نشد: ${err?.description || resp.status}`);
                }
                return new Response('OK', { status: 200 });
            }

            // ---- translate (reply, or inline text after the language)
            const trMatch = text.match(TRANSLATE_RE);
            if (trMatch && (repliedText || trMatch[2])) {
                const target = LANGUAGES[trMatch[1] || 'فارسی'] || 'Persian (Farsi)';
                const source = (repliedText || trMatch[2] || '').slice(0, 4000);
                if (!source) return sender.sendPlainText('روی پیامی که می‌خوای ترجمه بشه ریپلای کن و بگو: گودی ترجمه');
                const answer = await llmOneshot(
                    `Translate the following text into ${target}. Output ONLY the translation, ` +
                    `no explanations, no quotes, no preamble. Keep line breaks and tone.\n\n${source}`,
                );
                return sender.sendPlainText(answer.trim());
            }
            if (trMatch && !repliedText) {
                return sender.sendPlainText('روی پیام موردنظر ریپلای کن و بگو «گودی ترجمه» (یا «گودی ترجمه انگلیسی»).');
            }

            // ---- link summary
            const sumMatch = text.match(SUMMARY_RE);
            if (sumMatch) {
                const link = extractUrl(sumMatch[1] || '') || extractUrl(repliedText);
                if (!link) {
                    // Bonus: replying «خلاصه کن» to a long text summarizes that text.
                    if (repliedText.length >= 200) {
                        const summary = await llmOneshot(
                            'متن زیر را به فارسی، روان و دقیق خلاصه کن: اول یک جمله کلی، بعد نکته‌های اصلی با بولت (•). ' +
                            'فقط بر اساس متن بنویس. این دستور بر محدودیت کوتاهی همیشگی اولویت دارد.\n\n' +
                            repliedText.slice(0, 12000),
                        );
                        return sender.sendPlainText(`📰 خلاصه متن:\n${summary.trim()}`);
                    }
                    return sender.sendPlainText('لینک رو هم بفرست یا روی پیام حاوی لینک ریپلای کن: گودی خلاصه کن https://…');
                }
                const url = isPublicHttpUrl(link);
                if (!url) return sender.sendPlainText('این لینک رو باز نمی‌کنم؛ فقط لینک عمومی http/https قبول می‌کنم (نه آدرس داخلی/خصوصی).');
                await sender.sendPlainText('دارم صفحه رو می‌خونم و خلاصه می‌کنم…').catch(() => undefined);
                const page = await fetchPageText(url);
                if (page.text.length < 200) {
                    return sender.sendPlainText('از این صفحه متن کافی درنیومد (شاید با جاوااسکریپت لود می‌شه یا پشت لاگینه).');
                }
                const summary = await llmOneshot(
                    'متن زیر از یک صفحه وب است. به فارسی، روان و دقیق خلاصه‌اش کن: اول یک جمله کلی، ' +
                    'بعد نکته‌های اصلی به صورت بولت (•). فقط بر اساس متن بنویس و چیزی از خودت اضافه نکن. ' +
                    'این دستور بر محدودیت کوتاهی همیشگی اولویت دارد؛ خلاصه کامل بنویس.\n\n' +
                    `عنوان: ${page.title || '(بدون عنوان)'}\n\n${page.text.slice(0, 12000)}`,
                );
                const head = page.title ? `📰 ${page.title}\n` : '📰 خلاصه لینک\n';
                return sender.sendPlainText(`${head}${summary.trim()}\n\n🔗 ${page.finalUrl}`);
            }
        } catch (e) {
            return sender.sendPlainText(`خطا: ${(e as Error).message}`);
        }
        return null;
    };
}
