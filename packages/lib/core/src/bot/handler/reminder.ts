import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { ENV } from '@chatgpt-telegram-workers/config';
import { createTelegramBotAPI, MessageSender } from '@chatgpt-telegram-workers/telegram';
import { escHtml, normalizeFa, stripWakeWord } from './fautil';

/**
 * Natural-language reminders: «گودی یادم بنداز فردا ساعت ۹ زنگ بزنم».
 * Stored in KV under `reminder:<chatId>:<id>`; a Cron Trigger (every minute)
 * runs deliverDueReminders() via the Worker's scheduled() handler.
 * Default timezone Europe/Rome, stated in every confirmation.
 */
export const REMINDER_TZ = 'Europe/Rome';
const KEY_PREFIX = 'reminder:';
const MAX_PER_CHAT = 50;
const MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;

export interface Reminder {
    id: string;
    chatId: number;
    userId: number;
    userName: string;
    text: string;
    dueAt: number; // epoch ms
    createdAt: number;
    messageId?: number;
    threadId?: number;
}

const FA_NUMBERS: Record<string, number> = {
    'یک': 1, 'یه': 1, 'دو': 2, 'سه': 3, 'چهار': 4, 'پنج': 5, 'شش': 6, 'هفت': 7,
    'هشت': 8, 'نه': 9, 'ده': 10, 'یازده': 11, 'دوازده': 12, 'پانزده': 15,
    'بیست': 20, 'سی': 30, 'چهل': 40, 'پنجاه': 50, 'شصت': 60,
};
const NUM = `(\\d+(?:\\.\\d+)?|${Object.keys(FA_NUMBERS).join('|')})`;

function parseNum(s: string): number {
    return FA_NUMBERS[s] ?? Number(s);
}

/** Offset (ms) of `tz` at instant `date`: localWallClock - utc. */
function tzOffsetMs(date: Date, tz: string): number {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(date);
    const p: Record<string, number> = {};
    for (const part of parts) p[part.type] = Number(part.value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** Wall-clock time in `tz` -> epoch ms. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    let utc = guess - tzOffsetMs(new Date(guess), tz);
    utc = guess - tzOffsetMs(new Date(utc), tz); // second pass settles DST edges
    return utc;
}

/** Calendar date (y/m/d) of `now` in `tz`, shifted by `addDays`. */
function zonedDate(now: number, tz: string, addDays: number): { y: number; mo: number; d: number } {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(now));
    const p: Record<string, number> = {};
    for (const part of parts) p[part.type] = Number(part.value);
    const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day + addDays));
    return { y: shifted.getUTCFullYear(), mo: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

export function formatDue(dueAt: number, tz = REMINDER_TZ): string {
    const s = new Intl.DateTimeFormat('fa-IR', {
        timeZone: tz, weekday: 'long', day: 'numeric', month: 'long',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(dueAt));
    return `${s} (به وقت ${tz === 'Europe/Rome' ? 'رم/اروپا' : tz})`;
}

export interface ParsedReminder {
    dueAt: number;
    text: string;
}

/**
 * Parse the part after «یادم بنداز»: relative («۱۰ دقیقه دیگه», «۲ ساعت دیگه»,
 * «نیم ساعت دیگه») or absolute («فردا ساعت ۹», «امروز ساعت 21:30», «ساعت ۹ شب»,
 * «فردا ۹ صبح»). Returns null when no time expression is found.
 */
export function parseReminder(input: string, now = Date.now(), tz = REMINDER_TZ): ParsedReminder | null {
    let rest = ` ${normalizeFa(input).trim()} `;
    let dueAt: number | null = null;

    const take = (re: RegExp): RegExpMatchArray | null => {
        const m = rest.match(re);
        if (m) rest = rest.replace(m[0], ' ');
        return m;
    };

    // Relative: «نیم ساعت دیگه» / «ربع ساعت دیگه» / «۲ ساعت و نیم دیگه»
    if (take(/\sنیم\s+ساعت\s+(?:دیگه|دیگر|بعد)\s/)) {
        dueAt = now + 30 * 60 * 1000;
    } else if (take(/\sربع\s+ساعت\s+(?:دیگه|دیگر|بعد)\s/)) {
        dueAt = now + 15 * 60 * 1000;
    } else {
        const m = take(new RegExp(`\\s${NUM}\\s*ساعت\\s+و\\s+نیم\\s+(?:دیگه|دیگر|بعد)\\s`));
        if (m) dueAt = now + (parseNum(m[1]) + 0.5) * 3600_000;
    }
    // Relative: «X دقیقه/ساعت/روز دیگه» (also «بعد از X دقیقه»)
    if (dueAt === null) {
        const m = take(new RegExp(`\\s(?:بعد\\s+از\\s+)?${NUM}\\s*(دقیقه|ساعت|روز)\\s*(?:دیگه|دیگر|بعد)?\\s`));
        if (m) {
            const n = parseNum(m[1]);
            const unit = m[2] === 'دقیقه' ? 60_000 : m[2] === 'ساعت' ? 3600_000 : 86400_000;
            dueAt = now + n * unit;
        }
    }
    // Absolute: optional day word + optional «ساعت» + HH[:MM] + optional daypart
    if (dueAt === null) {
        const dayMatch = rest.match(/\s(امروز|فردا|پس\s*فردا|امشب|فردا\s*شب)\s/);
        const timeMatch = rest.match(
            new RegExp(`\\s(?:ساعت\\s*)?${NUM}(?::(\\d{1,2}))?(\\s+و\\s+نیم)?(?:\\s*(صبح|ظهر|بعد\\s*از\\s*ظهر|عصر|شب))?\\s`),
        );
        // A bare number only counts as a time with «ساعت», a daypart, «:MM», or a day word.
        const hasTimeCue = !!timeMatch && (/ساعت/.test(timeMatch[0]) || !!timeMatch[2] || !!timeMatch[3] || !!timeMatch[4] || !!dayMatch);
        if (dayMatch || hasTimeCue) {
            let addDays = 0;
            const nightDay = !!dayMatch && /شب/.test(dayMatch[1]);
            if (dayMatch) {
                const w = dayMatch[1].replace(/\s+/g, ' ');
                addDays = w === 'فردا' || w === 'فردا شب' ? 1 : w === 'پس فردا' ? 2 : 0;
                rest = rest.replace(dayMatch[0], ' ');
            }
            let hour = 9; // «فردا زنگ بزنم» with no time -> 09:00
            let minute = 0;
            if (hasTimeCue && timeMatch) {
                hour = parseNum(timeMatch[1]);
                minute = timeMatch[2] ? Number(timeMatch[2]) : timeMatch[3] ? 30 : 0;
                const part = (timeMatch[4] || '').replace(/\s+/g, '');
                if ((part === 'شب' || part === 'عصر' || part === 'بعدازظهر') && hour < 12) hour += 12;
                if (part === 'ظهر' && hour < 12) hour = 12;
                if (part === 'صبح' && hour === 12) hour = 0;
                if (nightDay && !part && hour < 12) hour += 12; // «امشب ساعت ۱۰»
                rest = rest.replace(timeMatch[0], ' ');
            }
            if (hour > 23 || minute > 59) return null;
            const { y, mo, d } = zonedDate(now, tz, addDays);
            dueAt = zonedToUtc(y, mo, d, hour, minute, tz);
            // «ساعت ۹» with no day word and already past -> tomorrow
            if (!dayMatch && dueAt <= now) {
                const t = zonedDate(now, tz, 1);
                dueAt = zonedToUtc(t.y, t.mo, t.d, hour, minute, tz);
            }
        }
    }
    if (dueAt === null) return null;
    const text = rest.replace(/\s+/g, ' ').replace(/^[:،,\-]\s*/, '').trim();
    return { dueAt, text };
}

async function listReminders(chatId?: number): Promise<Reminder[]> {
    const kv: any = ENV.DATABASE;
    if (!kv?.list) return [];
    const out: Reminder[] = [];
    let cursor: string | undefined;
    do {
        const page = await kv.list({ prefix: KEY_PREFIX, cursor, limit: 1000 });
        for (const key of page.keys || []) {
            try {
                const raw = await kv.get(key.name);
                if (raw) out.push(JSON.parse(raw) as Reminder);
            } catch { /* skip corrupt entry */ }
        }
        cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return out
        .filter(r => chatId === undefined || r.chatId === chatId)
        .sort((a, b) => a.dueAt - b.dueAt);
}

/** Cron entry point: send every due reminder, then delete it. */
export async function deliverDueReminders(): Promise<number> {
    const token = ENV.TELEGRAM_TOKEN;
    if (!token || !ENV.DATABASE) return 0;
    const api = createTelegramBotAPI(token);
    const now = Date.now();
    let sent = 0;
    for (const r of await listReminders()) {
        if (r.dueAt > now) continue;
        const mention = r.chatId < 0 && r.userId
            ? `<a href="tg://user?id=${r.userId}">${escHtml(r.userName || 'دوست عزیز')}</a>، `
            : '';
        try {
            await api.sendMessage({
                chat_id: r.chatId,
                text: `⏰ ${mention}یادآوری: ${escHtml(r.text)}`,
                parse_mode: 'HTML',
                ...(r.threadId ? { message_thread_id: r.threadId } : {}),
                ...(r.messageId
                    ? { reply_parameters: { message_id: r.messageId, allow_sending_without_reply: true } }
                    : {}),
            } as any);
            sent++;
        } catch (e) {
            console.error('reminder delivery failed', r.id, e);
        }
        // Delete even on failure: a kicked bot / deleted chat must not retry forever.
        await ENV.DATABASE.delete(`${KEY_PREFIX}${r.chatId}:${r.id}`).catch(() => undefined);
    }
    return sent;
}

const CREATE_RE = /^(?:یادم\s+(?:بنداز|بینداز|بیار)|یادآوری\s+کن|یادآور\s+(?:بذار|بگذار|بساز))\s+(.+)$/s;
const LIST_RE = /^(?:یادآورها|یادآوری‌ها|لیست\s+یادآور(?:ها)?)$/;
const CANCEL_RE = /^(?:یادآور(?:ی)?\s+(?:رو\s+)?لغو\s+کن|لغو\s+یادآور(?:ی)?)(?:\s+(\d+))?$/;

export class ReminderHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const raw = (message.text || '').trim();
        if (!raw) return null;
        const text = stripWakeWord(normalizeFa(raw));
        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        const chatId = message.chat.id;
        const userId = message.from?.id || chatId;

        try {
            if (LIST_RE.test(text)) {
                const mine = (await listReminders(chatId)).filter(r => r.dueAt > Date.now());
                if (!mine.length) return sender.sendPlainText('یادآوری فعالی نداری. مثلاً بگو: گودی یادم بنداز فردا ساعت ۹ زنگ بزنم');
                const lines = mine.map((r, i) => `${i + 1}. ${r.text} — ${formatDue(r.dueAt)}`);
                return sender.sendPlainText(`⏰ یادآورهای فعال:\n${lines.join('\n')}\nبرای لغو: گودی یادآور رو لغو کن ۲`);
            }

            const cancel = text.match(CANCEL_RE);
            if (cancel) {
                const all = (await listReminders(chatId)).filter(r => r.dueAt > Date.now());
                const isAdmin = !!ENV.ADMIN_ID && `${userId}` === ENV.ADMIN_ID;
                const cancellable = all.filter(r => isAdmin || r.userId === userId);
                if (!cancellable.length) return sender.sendPlainText('یادآوری فعالی برای لغو کردن نداری.');
                let target: Reminder | undefined;
                if (cancel[1]) {
                    target = all[Number(cancel[1]) - 1];
                    if (!target) return sender.sendPlainText(`یادآوری شماره ${cancel[1]} وجود نداره؛ «گودی یادآورها» رو بفرست تا لیست رو ببینی.`);
                    if (!isAdmin && target.userId !== userId) return sender.sendPlainText('این یادآوری مال تو نیست، نمی‌تونم لغوش کنم.');
                } else {
                    target = cancellable[cancellable.length - 1]; // latest own reminder
                }
                await ENV.DATABASE.delete(`${KEY_PREFIX}${target.chatId}:${target.id}`);
                return sender.sendPlainText(`لغو شد: «${target.text}» (${formatDue(target.dueAt)})`);
            }

            const create = text.match(CREATE_RE);
            if (create) {
                const parsed = parseReminder(create[1]);
                if (!parsed) {
                    return sender.sendPlainText(
                        'زمانش رو نفهمیدم. این‌جوری بگو:\nگودی یادم بنداز ۱۰ دقیقه دیگه چای بخورم\nگودی یادم بنداز فردا ساعت ۹ زنگ بزنم',
                    );
                }
                if (parsed.dueAt <= Date.now()) {
                    return sender.sendPlainText(`این زمان گذشته (${formatDue(parsed.dueAt)}). یه زمان آینده بگو.`);
                }
                if (parsed.dueAt - Date.now() > MAX_AHEAD_MS) {
                    return sender.sendPlainText('حداکثر تا یک سال آینده می‌تونم یادآوری بذارم.');
                }
                if (!parsed.text) {
                    return sender.sendPlainText('چی رو یادت بندازم؟ مثلاً: گودی یادم بنداز فردا ساعت ۹ زنگ بزنم');
                }
                const existing = await listReminders(chatId);
                if (existing.length >= MAX_PER_CHAT) {
                    return sender.sendPlainText(`این چت همین حالا ${MAX_PER_CHAT} یادآوری فعال داره؛ اول چندتاش رو لغو کن.`);
                }
                const reminder: Reminder = {
                    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
                    chatId,
                    userId,
                    userName: message.from?.first_name || '',
                    text: parsed.text.slice(0, 500),
                    dueAt: parsed.dueAt,
                    createdAt: Date.now(),
                    messageId: message.message_id,
                    threadId: message.is_topic_message ? message.message_thread_id : undefined,
                };
                await ENV.DATABASE.put(`${KEY_PREFIX}${chatId}:${reminder.id}`, JSON.stringify(reminder), {
                    expiration: Math.floor(parsed.dueAt / 1000) + 86400,
                });
                return sender.sendPlainText(`⏰ چشم! ${formatDue(parsed.dueAt)} یادت می‌اندازم: «${reminder.text}»`);
            }
        } catch (e) {
            return sender.sendPlainText(`خطا در یادآوری: ${(e as Error).message}`);
        }
        return null;
    };
}
