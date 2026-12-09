import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { ENV } from '@chatgpt-telegram-workers/config';
import { createTelegramBotAPI, MessageSender } from '@chatgpt-telegram-workers/telegram';

const MAX_BYTES = 20 * 1024 * 1024;
const VT = 'https://www.virustotal.com/api/v3';

function vtKey(): string | null {
    for (const p of ENV.CONFIG.plugins || []) {
        const k = p.env?.VT_KEY;
        if (k && k !== 'KEY') return k;
    }
    return null;
}

function statsText(title: string, s: any, name?: string): string {
    const lines = [
        `🛡 نتیجه اسکن VirusTotal`,
        title,
        `مخرب: ${s?.malicious ?? '?'}`,
        `مشکوک: ${s?.suspicious ?? '?'}`,
        `بی‌خطر: ${s?.harmless ?? '?'}`,
        `شناخته‌نشده: ${s?.undetected ?? '?'}`,
    ];
    if (name) lines.push(`نام فایل: ${name}`);
    return lines.join('\n');
}

async function downloadFile(token: string, fileId: string): Promise<ArrayBuffer> {
    const api = createTelegramBotAPI(token);
    const file = await api.getFileWithReturns({ file_id: fileId });
    const path = file.result.file_path;
    if (!path) throw new Error('file_path missing');
    const resp = await fetch(`${ENV.CONFIG.settings.telegramApiDomain}/file/bot${token}/${path}`);
    if (!resp.ok) throw new Error(`download ${resp.status}`);
    return resp.arrayBuffer();
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function vtFetch(key: string, path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
    const resp = await fetch(`${VT}${path}`, {
        ...init,
        headers: { 'x-apikey': key, ...(init?.headers || {}) },
    });
    let json: any = {};
    try { json = await resp.json(); } catch { /* empty */ }
    return { status: resp.status, json };
}

function pendingKey(chatId: number, userId: number): string {
    return `vtpending:${chatId}:${userId}`;
}

export async function handleVtUpload(chatId: number, userId: number, token: string): Promise<string> {
    const key = vtKey();
    if (!key) return 'کلید VirusTotal تنظیم نشده؛ توی پنل، env پلاگین رو با VT_KEY پر کن.';
    const raw = await ENV.DATABASE.get(pendingKey(chatId, userId)).catch(() => null);
    if (!raw) return 'فایل در انتظاری نیست؛ اول فایل رو برای گودی بفرست.';
    const pending = JSON.parse(raw);
    const buf = await downloadFile(token, pending.file_id);
    const form = new FormData();
    form.append('file', new Blob([buf]), pending.file_name || 'file');
    const up = await vtFetch(key, '/files', { method: 'POST', body: form });
    if (up.status !== 200 && up.status !== 201) return `آپلود به VirusTotal ناموفق بود (${up.status}).`;
    const analysisId = up.json?.data?.id;
    await ENV.DATABASE.delete(pendingKey(chatId, userId)).catch(() => undefined);
    for (let i = 0; i < 12; i++) {
        await new Promise(r => setTimeout(r, 10000));
        const an = await vtFetch(key, `/analyses/${analysisId}`);
        const attrs = an.json?.data?.attributes;
        if (attrs?.status === 'completed') {
            return statsText(pending.file_name || '', attrs.stats);
        }
    }
    return 'فایل آپلود شد ولی نتیجه هنوز آماده نیست؛ چند دقیقه دیگه دوباره فایل رو بفرست تا هشش چک بشه.';
}

export class VtScanHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const token = context.SHARE_CONTEXT.botToken;
        const sender = MessageSender.fromMessage(token, message);
        const text = (message.text || '').trim();

        if (/^\/vtupload(@\w+)?$/.test(text)) {
            try {
                const result = await handleVtUpload(message.chat.id, message.from?.id || 0, token);
                return sender.sendPlainText(result);
            } catch (e) {
                return sender.sendPlainText(`خطا در اسکن: ${(e as Error).message}`);
            }
        }

        const doc = message.document;
        if (!doc) return null;

        const key = vtKey();
        if (!key) {
            return sender.sendPlainText('کلید VirusTotal تنظیم نشده؛ توی پنل مدیریت، env پلاگین vt یا scan رو با VT_KEY پر کن.');
        }
        if ((doc.file_size || 0) > MAX_BYTES) {
            return sender.sendPlainText('این فایل بزرگ‌تر از ۲۰ مگابایته و بات تلگرام نمی‌تونه دانلودش کنه.');
        }
        try {
            await sender.sendPlainText('🛡 دارم فایل رو با VirusTotal چک می‌کنم…').catch(() => undefined);
            const buf = await downloadFile(token, doc.file_id);
            if (buf.byteLength > MAX_BYTES) {
                return sender.sendPlainText('این فایل بزرگ‌تر از ۲۰ مگابایته و قابل اسکن نیست.');
            }
            const hash = await sha256Hex(buf);
            const res = await vtFetch(key, `/files/${hash}`);
            if (res.status === 200) {
                const attrs = res.json?.data?.attributes;
                return sender.sendPlainText(statsText(doc.file_name || '', attrs?.last_analysis_stats, attrs?.meaningful_name));
            }
            if (res.status === 404) {
                await ENV.DATABASE.put(
                    pendingKey(message.chat.id, message.from?.id || 0),
                    JSON.stringify({ file_id: doc.file_id, file_name: doc.file_name || 'file', hash }),
                    { expirationTtl: 3600 },
                );
                const api = createTelegramBotAPI(token);
                return api.sendMessage({
                    chat_id: message.chat.id,
                    text: 'این فایل برای VirusTotal ناشناخته‌ست. برای اسکن کامل باید آپلود بشه و فایل آپلودشده با کامیونیتی VirusTotal به اشتراک گذاشته می‌شه؛ فایل شخصی رو آپلود نکن.\nاگه موافقی دکمه زیر رو بزن یا /vtupload رو بفرست.',
                    reply_markup: {
                        inline_keyboard: [[{ text: 'آپلود و اسکن کن', callback_data: 'vt:upload' }]],
                    },
                } as any);
            }
            return sender.sendPlainText(`VirusTotal خطا داد (${res.status})؛ کلید یا سقف روزانه رو چک کن.`);
        } catch (e) {
            return sender.sendPlainText(`خطا در اسکن فایل: ${(e as Error).message}`);
        }
    };
}
