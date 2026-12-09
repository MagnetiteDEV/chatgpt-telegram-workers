import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { ENV } from '@chatgpt-telegram-workers/config';
import { MessageSender } from '@chatgpt-telegram-workers/telegram';

const DISPATCH_URL = 'https://api.github.com/repos/MagnetiteDEV/chatgpt-telegram-workers/actions/workflows/repo-audit.yml/dispatches';

function ghPat(): string | null {
    const plugins = ENV.CONFIG.plugins || [];
    const audit = plugins.find(p => (p.command || '').replace(/^\//, '') === 'audit');
    const ordered = audit ? [audit, ...plugins] : plugins;
    for (const p of ordered) {
        const k = p.env?.GH_PAT;
        if (k && k !== 'TOKEN') return k;
    }
    return null;
}

export function parseRepoTarget(raw: string): string | null {
    const t = raw.trim().replace(/^[<]+|[>]+$/g, '');
    const url = t.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i);
    if (url) return `${url[1]}/${url[2]}`;
    if (/^[\w.-]+\/[\w.-]+$/.test(t)) return t.replace(/\.git$/i, '');
    return null;
}

export class RepoAuditHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const text = (message.text || '').trim();
        const isGroup = message.chat.type !== 'private';
        // Group: «گودی ریپو <target>» (GroupMention already gated on wake word).
        // Private: «ریپو <target>» or «گودی ریپو <target>».
        const m = isGroup
            ? text.match(/^گودی[\s‌]+ریپو(?:[\s‌]+(\S+))?$/)
            : text.match(/^(?:گودی[\s‌]+)?ریپو(?:[\s‌]+(\S+))?$/);
        if (!m) return null;

        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        const target = m[1] ? parseRepoTarget(m[1]) : null;
        if (!target) {
            return sender.sendPlainText('کدوم ریپو رو اسکن کنم؟ مثلاً:\nگودی ریپو owner/repo\nیا لینک کامل گیت‌هاب رو بفرست.');
        }
        const pat = ghPat();
        if (!pat) {
            return sender.sendPlainText('توکن گیت‌هاب تنظیم نشده؛ توی پنل مدیریت، env پلاگین audit رو با GH_PAT پر کن.');
        }
        try {
            const resp = await fetch(DISPATCH_URL, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${pat}`,
                    Accept: 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                    'User-Agent': 'GooudiBot',
                },
                body: JSON.stringify({
                    ref: 'main',
                    inputs: { repo: target, chat_id: String(message.chat.id) },
                }),
            });
            if (resp.status === 204 || resp.ok) {
                return sender.sendPlainText(`🛡 اسکن ریپوی ${target} شروع شد؛ نتیجه تا حدود یک دقیقه دیگه همین‌جا میاد.`);
            }
            return sender.sendPlainText(`شروع اسکن ناموفق بود (${resp.status})؛ توکن گیت‌هاب یا دسترسی Actions رو چک کن.`);
        } catch (e) {
            return sender.sendPlainText(`خطا در شروع اسکن ریپو: ${(e as Error).message}`);
        }
    };
}
