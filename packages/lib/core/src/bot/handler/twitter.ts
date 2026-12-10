import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { MessageSender } from '@chatgpt-telegram-workers/telegram';
import { ENV } from '@chatgpt-telegram-workers/config';

// Tweet reading via FxEmbed (api.fxtwitter.com), no key/login. Fallbacks for
// single tweets: VxTwitter, then X syndication embed endpoint. Timeline also
// falls back to X syndication profile embed (FxEmbed timeline is IP-sensitive).
const UA = 'GooudiBot/1.0 (Telegram bot; tweet reader)';

function esc(v: any): string {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function num(v: any): string {
    const n = Number(v);
    return isFinite(n) ? n.toLocaleString('en-US') : '?';
}
function fmtDate(v: any): string {
    const d = typeof v === 'number' ? new Date(v * (v < 1e12 ? 1000 : 1)) : new Date(v);
    if (isNaN(d.getTime())) return '';
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

type Post = { author: string; handle: string; text: string; date: any; likes: any; reposts: any; url: string };

function postBlock(p: Post): string {
    const lines = [
        `🐦 <b>${esc(p.author)}</b> (@${esc(p.handle)})`,
        esc(p.text),
    ];
    const meta: string[] = [];
    const d = fmtDate(p.date);
    if (d) meta.push(`🕐 ${d}`);
    if (p.likes !== undefined) meta.push(`❤️ ${num(p.likes)}`);
    if (p.reposts !== undefined) meta.push(`🔁 ${num(p.reposts)}`);
    if (meta.length) lines.push(meta.join('  '));
    if (p.url) lines.push(`<a href="${esc(p.url)}">مشاهده در X</a>`);
    return lines.join('\n');
}

async function getJson(url: string, timeoutMs = 12000): Promise<{ status: number; data: any }> {
    const resp = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
    });
    let data: any = null;
    try { data = await resp.json(); } catch { /* non-json */ }
    return { status: resp.status, data };
}

function fxPost(s: any): Post | null {
    if (!s?.text) return null;
    return {
        author: s.author?.name || s.author?.screen_name || '',
        handle: s.author?.screen_name || '',
        text: s.text,
        date: s.created_timestamp ?? s.created_at,
        likes: s.likes,
        reposts: s.reposts ?? s.retweets,
        url: s.url || (s.author?.screen_name && s.id ? `https://x.com/${s.author.screen_name}/status/${s.id}` : ''),
    };
}

async function fxTimeline(handle: string): Promise<Post[] | 'private' | 'notfound' | null> {
    const { status, data } = await getJson(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/statuses`);
    if (status === 401 || status === 403) return 'private';
    const list: any[] = data?.results || data?.tweets || data?.statuses || [];
    const posts = list.map((x: any) => fxPost(x?.status || x)).filter(Boolean) as Post[];
    if (posts.length) return posts.slice(0, 5);
    if (status === 404) return 'notfound';
    return null;
}

async function syndicationTimeline(handle: string): Promise<Post[] | null> {
    const resp = await fetch(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' },
        signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return null;
    let data: any;
    try { data = JSON.parse(m[1]); } catch { return null; }
    const entries: any[] = data?.props?.pageProps?.timeline?.entries || [];
    const posts: Post[] = [];
    for (const e of entries) {
        const t = e?.content?.tweet;
        if (!t?.full_text && !t?.text) continue;
        posts.push({
            author: t.user?.name || handle,
            handle: t.user?.screen_name || handle,
            text: t.full_text || t.text,
            date: t.created_at,
            likes: t.favorite_count,
            reposts: t.retweet_count,
            url: t.permalink ? `https://x.com${t.permalink}` : `https://x.com/${handle}/status/${t.id_str}`,
        });
        if (posts.length >= 5) break;
    }
    return posts.length ? posts : null;
}

async function timeline(handle: string): Promise<string> {
    const cacheKey = `twitter:tl:${handle.toLowerCase()}`;
    try {
        const cached = await ENV.DATABASE?.get(cacheKey);
        if (cached) return cached;
    } catch { /* refetch */ }
    let result: Post[] | 'private' | 'notfound' | null = null;
    try { result = await fxTimeline(handle); } catch { result = null; }
    let posts: Post[] | null = Array.isArray(result) ? result : null;
    if (!posts) {
        try { posts = await syndicationTimeline(handle); } catch { posts = null; }
    }
    if (!posts) {
        if (result === 'private') return `حساب @${handle} خصوصی‌ه؛ توییت‌هاش رو نمی‌تونم بخونم.`;
        if (result === 'notfound') return `حساب @${handle} پیدا نشد؛ اسم کاربری رو دقیق بفرست، مثلاً: گودی توییت BBCBreaking`;
        return 'سرویس خواندن توییت الان جواب نداد؛ چند دقیقه بعد دوباره بفرست.';
    }
    const msg = [`🐦 <b>آخرین پست‌های @${esc(handle)}</b>`, ...posts.map(postBlock)].join('\n\n');
    try { await ENV.DATABASE?.put(cacheKey, msg, { expirationTtl: 300 }); } catch { /* best effort */ }
    return msg;
}

async function singleTweet(user: string, id: string): Promise<string> {
    // 1) FxEmbed
    try {
        const { status, data } = await getJson(`https://api.fxtwitter.com/2/status/${id}`);
        const p = fxPost(data?.status || data);
        if (p) return postBlock(p);
        if (status === 401 || status === 403) return 'این توییت از حساب خصوصی‌ه؛ نمی‌تونم بخونمش.';
    } catch { /* next */ }
    // 2) VxTwitter
    try {
        const { data } = await getJson(`https://api.vxtwitter.com/${encodeURIComponent(user)}/status/${id}`);
        if (data?.text) {
            return postBlock({
                author: data.user_name || user, handle: data.user_screen_name || user,
                text: data.text, date: data.date_epoch ?? data.date,
                likes: data.likes, reposts: data.retweets,
                url: `https://x.com/${user}/status/${id}`,
            });
        }
    } catch { /* next */ }
    // 3) X syndication
    try {
        const { data } = await getJson(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=x`);
        if (data?.text) {
            return postBlock({
                author: data.user?.name || user, handle: data.user?.screen_name || user,
                text: data.text, date: data.created_at,
                likes: data.favorite_count, reposts: data.retweet_count,
                url: `https://x.com/${user}/status/${id}`,
            });
        }
    } catch { /* fall through */ }
    return 'این توییت خونده نشد؛ شاید حذف شده، خصوصی‌ه یا سرویس الان جواب نمی‌ده. کمی بعد دوباره بفرست.';
}

const LINK_RE = /(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/i;

export class TwitterHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const text = (message.text || '').trim();
        if (!text) return null;
        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        const isPrivate = message.chat?.type === 'private';
        try {
            const cmd = text.match(/^(?:گودی\s+)?توییت(?:\s+(.+))?$/);
            if (cmd && (isPrivate || /^گودی\s/.test(text))) {
                const arg = (cmd[1] || '').trim();
                if (!arg) {
                    return sender.sendPlainText('اسم کاربری یا لینک توییت رو بفرست، مثلاً:\nگودی توییت BBCBreaking');
                }
                const link = arg.match(LINK_RE);
                if (link) return sender.sendRichText(await singleTweet(link[1], link[2]), 'HTML');
                const handle = arg.replace(/^@/, '').split(/\s+/)[0];
                if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
                    return sender.sendPlainText('اسم کاربری درست نیست؛ فقط حروف انگلیسی، عدد و _ . مثلاً: گودی توییت BBCBreaking');
                }
                return sender.sendRichText(await timeline(handle), 'HTML');
            }
            // Tweet link pasted with wake word
            if (/(?:^|\s)گودی(?:\s|$)/.test(text)) {
                const link = text.match(LINK_RE);
                if (link) return sender.sendRichText(await singleTweet(link[1], link[2]), 'HTML');
            }
        } catch (e) {
            return sender.sendPlainText(`خطا در خواندن توییت: ${(e as Error).message}؛ کمی بعد دوباره بفرست.`);
        }
        return null;
    };
}
