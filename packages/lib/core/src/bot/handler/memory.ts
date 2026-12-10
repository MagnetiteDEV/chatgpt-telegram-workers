import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { loadChatLLM } from '@chatgpt-telegram-workers/agent';
import { ENV } from '@chatgpt-telegram-workers/config';
import { MessageSender } from '@chatgpt-telegram-workers/telegram';
import { isGroupChat } from '../auth';

/**
 * حافظه‌ی بلندمدت رمزنگاری‌شده، جدا برای هر چت (گروه/خصوصی).
 * متن فقط به صورت AES-GCM در KV ذخیره می‌شود؛ کلید با HKDF از
 * TELEGRAM_TOKEN مشتق می‌شود (سکرت جدید لازم نیست). توجه: اگر توکن
 * بات عوض شود، حافظه‌ی قبلی قابل خواندن نیست.
 * واقعیت‌ها خلاصه‌شده نگه داشته می‌شوند؛ پیام‌هایی که با دستور
 * «گودی یادت بمونه» صریحاً خواسته شوند، عین متن و جدا از خلاصه
 * (تا خلاصه‌سازی پاکشان نکند) در همان حافظه‌ی رمزنگاری‌شده می‌مانند.
 */

const MAX_MEMORY_CHARS = 4000;
const SUMMARIZE_EVERY = 12;
const MAX_VERBATIM_ENTRIES = 30;
const MAX_VERBATIM_CHARS = 1000;
const MAX_VERBATIM_TOTAL_CHARS = 8000;

function b64encode(bytes: Uint8Array): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
}
function b64decode(s: string): Uint8Array<ArrayBuffer> {
    const bin = atob(s);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

async function deriveKey(chatId: number): Promise<CryptoKey> {
    const material = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(ENV.TELEGRAM_TOKEN || ''),
        'HKDF',
        false,
        ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: new TextEncoder().encode(`gooudi-memory:${chatId}`),
            info: new TextEncoder().encode('aes-gcm-256'),
        },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
    );
}

export async function encryptText(chatId: number, plaintext: string): Promise<string> {
    const key = await deriveKey(chatId);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        new TextEncoder().encode(plaintext),
    );
    return JSON.stringify({ v: 1, iv: b64encode(iv), data: b64encode(new Uint8Array(cipher)) });
}

export async function decryptText(chatId: number, stored: string): Promise<string> {
    const parsed = JSON.parse(stored) as { iv: string; data: string };
    const key = await deriveKey(chatId);
    const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64decode(parsed.iv) },
        key,
        b64decode(parsed.data),
    );
    return new TextDecoder().decode(plain);
}

const memoryKey = (chatId: number) => `memory:${chatId}`;
const bufferKey = (chatId: number) => `membuf:${chatId}`;
const verbatimKey = (chatId: number) => `memverbatim:${chatId}`;

export interface VerbatimEntry {
    /** message_id پیام اصلی (برای جلوگیری از ذخیره‌ی تکراری) */
    mid?: number;
    sender: string;
    senderId?: number;
    text: string;
    /** نام کسی که دستور «یادت بمونه» را داده */
    by?: string;
    at: number;
}

async function loadVerbatim(chatId: number): Promise<VerbatimEntry[]> {
    try {
        const stored = await ENV.DATABASE.get(verbatimKey(chatId));
        if (!stored) return [];
        const parsed = JSON.parse(await decryptText(chatId, stored)) as VerbatimEntry[];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function formatVerbatim(entries: VerbatimEntry[]): string {
    if (!entries.length) return '';
    const lines = entries.map(e => {
        const who = e.senderId ? `${e.sender} (id:${e.senderId})` : e.sender;
        return `- ${who}: «${e.text}»`;
    });
    return `پیام‌های حفظ‌شده‌ی عین متن (verbatim؛ هر وقت لازم شد دقیقاً همین‌ها را به یاد بیاور):\n${lines.join('\n')}`;
}

async function loadSummary(chatId: number): Promise<string> {
    try {
        const stored = await ENV.DATABASE.get(memoryKey(chatId));
        if (!stored) return '';
        return await decryptText(chatId, stored);
    } catch {
        return '';
    }
}

export async function loadMemory(chatId: number): Promise<string> {
    const summary = await loadSummary(chatId);
    const verbatim = formatVerbatim(await loadVerbatim(chatId));
    return [summary, verbatim].filter(Boolean).join('\n\n');
}

interface BufferState {
    ids: number[];
    lines: string[];
}

async function loadBuffer(chatId: number): Promise<BufferState> {
    try {
        const stored = await ENV.DATABASE.get(bufferKey(chatId));
        if (!stored) return { ids: [], lines: [] };
        return JSON.parse(await decryptText(chatId, stored)) as BufferState;
    } catch {
        return { ids: [], lines: [] };
    }
}

async function summarize(chatId: number, buffer: BufferState): Promise<void> {
    const agent = loadChatLLM(ENV.CONFIG);
    if (!agent) return;
    const existing = await loadSummary(chatId);
    const prompt = [
        'You maintain a compact long-term memory for a Telegram chat bot.',
        'Merge the existing memory with new chat lines into durable facts only:',
        'people/kids names and relations, events, preferences, running jokes, plans.',
        'Skip passwords, financial details, health details, and anything sensitive.',
        'Skip small talk. Output ONLY the updated memory as short Persian bullet lines,',
        `max ${MAX_MEMORY_CHARS} characters. If nothing durable, output the existing memory unchanged.`,
        '',
        'Existing memory:',
        existing || '(empty)',
        '',
        'New chat lines:',
        buffer.lines.join('\n'),
    ].join('\n');
    const text = await agent.chat([{ role: 'user', content: prompt }], null);
    const cleaned = text.trim().slice(0, MAX_MEMORY_CHARS);
    if (cleaned) {
        await ENV.DATABASE.put(memoryKey(chatId), await encryptText(chatId, cleaned));
    }
    await ENV.DATABASE.delete(bufferKey(chatId));
}

/** ثبت پیام در بافر رمزنگاری‌شده؛ هر ۱۲ پیام خلاصه و در حافظه ادغام می‌شود */
export async function captureForMemory(message: Telegram.Message): Promise<void> {
    const text = (message.text || message.caption || '').trim();
    if (!text || text.startsWith('/')) return;
    if (/^(?:گودی[\s‌]*)?(?:حافظه|فراموش کن|یادت[\s‌]*بمونه)(?:[\s‌:،].*)?$/s.test(text)) return;
    const chatId = message.chat.id;
    const name = message.from?.first_name || 'کاربر';
    const buffer = await loadBuffer(chatId);
    if (buffer.ids.includes(message.message_id)) return;
    buffer.ids.push(message.message_id);
    buffer.lines.push(`${name}: ${text.slice(0, 500)}`);
    if (buffer.lines.length >= SUMMARIZE_EVERY) {
        await summarize(chatId, buffer).catch(async () => {
            // خلاصه‌سازی نشد؛ بافر را نگه دار ولی سقف بگذار
            buffer.lines = buffer.lines.slice(-SUMMARIZE_EVERY * 2);
            buffer.ids = buffer.ids.slice(-SUMMARIZE_EVERY * 2);
            await ENV.DATABASE.put(bufferKey(chatId), await encryptText(chatId, JSON.stringify(buffer)));
        });
    } else {
        await ENV.DATABASE.put(bufferKey(chatId), await encryptText(chatId, JSON.stringify(buffer)));
    }
}

/** قبل از GroupMention: پیام‌های گروه بدون منشن هم دیده و یاد گرفته می‌شوند */
export class MemoryCaptureHandler implements MessageHandler {
    handle = async (message: Telegram.Message, _context: WorkerContext): Promise<Response | null> => {
        await captureForMemory(message).catch(console.error);
        return null;
    };
}

function displayName(user?: Telegram.User): string {
    if (!user) return 'کاربر';
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
    return name || (user.username ? `@${user.username}` : 'کاربر');
}

/**
 * «گودی یادت بمونه» برای همه‌ی اعضا (گروه و خصوصی؛ خصوصی بدون گودی هم):
 * روی پیام ریپلای شود، عین همان پیام با فرستنده‌اش حفظ می‌شود؛
 * وگرنه متن بعد از دستور. دیدن/پاک‌کردن حافظه همچنان فقط ادمین.
 */
async function handleRemember(
    message: Telegram.Message,
    context: WorkerContext,
    rest: string,
): Promise<Response> {
    const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
    const chatId = message.chat.id;
    const reply = message.reply_to_message;
    let entry: VerbatimEntry | null = null;
    if (reply) {
        const replyText = (reply.text || reply.caption || '').trim();
        const fallback = reply.document?.file_name
            ? `[فایل: ${reply.document.file_name}]`
            : reply.photo
              ? '[عکس]'
              : reply.sticker
                ? `[استیکر${reply.sticker.emoji ? ` ${reply.sticker.emoji}` : ''}]`
                : '';
        const body = replyText || fallback;
        if (body) {
            entry = {
                mid: reply.message_id,
                sender: displayName(reply.from),
                senderId: reply.from?.id,
                text: body.slice(0, MAX_VERBATIM_CHARS),
                by: displayName(message.from),
                at: Date.now(),
            };
        }
    } else if (rest) {
        entry = {
            sender: displayName(message.from),
            senderId: message.from?.id,
            text: rest.slice(0, MAX_VERBATIM_CHARS),
            by: displayName(message.from),
            at: Date.now(),
        };
    }
    if (!entry) {
        return sender.sendPlainText(
            'چی رو یادم بمونه؟ 😂 روی همون پیام ریپلای کن و بگو «گودی یادت بمونه»، یا بنویس «گودی یادت بمونه: ...»',
        );
    }
    const entries = await loadVerbatim(chatId);
    const duplicate = entries.some(
        e =>
            (entry!.mid !== undefined && e.mid === entry!.mid) ||
            (e.senderId === entry!.senderId && e.text === entry!.text),
    );
    if (duplicate) {
        return sender.sendPlainText('اینو قبلاً حفظ کردم، خیالت راحت 😎');
    }
    entries.push(entry);
    // سقف تعداد و حجم: قدیمی‌ترین‌ها حذف می‌شوند
    while (
        entries.length > MAX_VERBATIM_ENTRIES ||
        entries.reduce((sum, e) => sum + e.text.length, 0) > MAX_VERBATIM_TOTAL_CHARS
    ) {
        entries.shift();
    }
    await ENV.DATABASE.put(verbatimKey(chatId), await encryptText(chatId, JSON.stringify(entries)));
    return sender.sendPlainText(`حفظ شد، توی مغزم حکش کردم 🧠✍️\n${entry.sender}: «${entry.text}»`);
}

/** دستورهای حافظه: «یادت بمونه» برای همه؛ «حافظه»/«فراموش کن» فقط ادمین */
export class MemoryCommandHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const text = (message.text || '').trim();
        const group = isGroupChat(message.chat.type);
        const rememberMatch = group
            ? text.match(/^گودی[\s‌]+یادت[\s‌]*بمونه(?:[\s‌:،]+([\s\S]+))?$/)
            : text.match(/^(?:گودی[\s‌]+)?یادت[\s‌]*بمونه(?:[\s‌:،]+([\s\S]+))?$/);
        if (rememberMatch) {
            return handleRemember(message, context, (rememberMatch[1] || '').trim());
        }
        const show = group ? /^گودی[\s‌]+حافظه$/.test(text) : /^(?:گودی[\s‌]+)?حافظه$/.test(text);
        const forget = group
            ? /^گودی[\s‌]+فراموش کن$/.test(text)
            : /^(?:گودی[\s‌]+)?فراموش کن$/.test(text);
        if (!show && !forget) return null;
        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        // فقط ادمین (ADMIN_ID) می‌تواند حافظه را ببیند یا پاک کند
        const adminId = ENV.ADMIN_ID || '808577605';
        if (`${message.from?.id}` !== adminId) {
            return sender.sendPlainText('نه داداش 😂 حافظه‌ی من فقط دست ادمینه، تو برو پی کارت.');
        }
        const chatId = message.chat.id;
        if (forget) {
            await ENV.DATABASE.delete(memoryKey(chatId));
            await ENV.DATABASE.delete(bufferKey(chatId));
            await ENV.DATABASE.delete(verbatimKey(chatId));
            return sender.sendPlainText('حافظه‌ی این چت پاک شد 🧹');
        }
        const memory = await loadMemory(chatId);
        const buffer = await loadBuffer(chatId);
        const warn = group ? '\n\n⚠️ این حافظه‌ی همین گروهه و همه‌ی اعضا می‌بیننش.' : '';
        if (!memory) {
            return sender.sendPlainText(
                `هنوز چیزی یاد نگرفتم؛ ${buffer.lines.length} پیام در صف خلاصه‌سازی هست.${warn}`,
            );
        }
        return sender.sendPlainText(`🧠 حافظه‌ی این چت:\n\n${memory}${warn}`);
    };
}
