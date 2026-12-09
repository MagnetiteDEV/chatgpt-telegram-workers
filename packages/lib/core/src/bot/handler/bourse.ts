import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { MessageSender } from '@chatgpt-telegram-workers/telegram';
import { ENV } from '@chatgpt-telegram-workers/config';

const API = 'https://cdn.tsetmc.com/api';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function norm(s: string): string {
    return (s || '')
        .replace(/ي/g, 'ی').replace(/ك/g, 'ک')
        .replace(/‌/g, ' ').replace(/\s+/g, ' ').trim();
}

function num(v: any, digits = 0): string {
    const n = Number(v);
    if (!isFinite(n)) return '?';
    return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function pct(cur: number, prev: number): string {
    if (!prev) return '?';
    const p = ((cur - prev) / prev) * 100;
    return `${p >= 0 ? '+' : ''}${p.toFixed(2)}٪`;
}

function heven(h: any): string {
    const s = String(h || '').padStart(6, '0');
    if (s === '000000') return '';
    return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

async function tsetmc(path: string, timeoutMs = 12000, retries = 1): Promise<any> {
    let lastErr: Error | null = null;
    for (let i = 0; i < retries; i++) {
        try {
            const resp = await fetch(`${API}${path}`, {
                headers: { 'User-Agent': UA, Accept: 'application/json' },
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!resp.ok) throw new Error(`TSETMC ${resp.status}`);
            return await resp.json();
        } catch (e) {
            lastErr = e as Error;
        }
    }
    throw lastErr || new Error('TSETMC unreachable');
}

const SEED: Record<string, any> = {
    'فولاد': { lVal18AFC: 'فولاد', lVal30: 'فولاد مبارکه اصفهان', insCode: '46348559193224090' },
};
function symKey(q: string): string { return norm(q).replace(/[\s\u200c]/g, ''); }
async function cachedSymbol(query: string): Promise<any | null> {
    const q = symKey(query);
    if (SEED[q]) return SEED[q];
    try {
        const raw = await ENV.DATABASE?.get(`bourse:sym:${q}`);
        if (raw) return JSON.parse(raw);
    } catch { /* cache miss */ }
    return null;
}
async function cacheSymbol(sym: any): Promise<void> {
    try {
        if (sym?.insCode && sym?.lVal18AFC) {
            await ENV.DATABASE?.put(`bourse:sym:${symKey(sym.lVal18AFC)}`, JSON.stringify(sym), { expirationTtl: 2592000 });
        }
    } catch { /* best effort */ }
}

async function findSymbol(query: string): Promise<any | null> {
    const cached = await cachedSymbol(query);
    if (cached) return cached;
    const q = norm(query);
    const data = await tsetmc(`/Instrument/GetInstrumentSearch/${encodeURIComponent(q)}`);
    const list: any[] = data?.instrumentSearch || [];
    if (!list.length) return null;
    const exact = list.find(x => symKey(x.lVal18AFC) === symKey(q));
    const found = exact || list.find(x => symKey(x.lVal18AFC).startsWith(symKey(q))) || list[0];
    if (found) await cacheSymbol(found);
    return found;
}

function queueLines(best: any[]): string[] {
    return (best || []).slice(0, 5).map(b =>
        `${b.number}. خرید ${num(b.pMeDem)} (${num(b.qTitMeDem)} سهم، ${num(b.zOrdMeDem)} سفارش) | فروش ${num(b.pMeOf)} (${num(b.qTitMeOf)} سهم، ${num(b.zOrdMeOf)} سفارش)`,
    );
}

async function exactSymbol(query: string): Promise<any | null> {
    const cached = await cachedSymbol(query);
    if (cached) return cached;
    const q = norm(query);
    const data = await tsetmc(`/Instrument/GetInstrumentSearch/${encodeURIComponent(q)}`, 12000, 1);
    const list: any[] = data?.instrumentSearch || [];
    const found = list.find(x => symKey(x.lVal18AFC) === symKey(q)) || null;
    if (found) await cacheSymbol(found);
    return found;
}

async function quote(query: string, prefound?: any): Promise<string> {
    const sym = prefound || await findSymbol(query);
    if (!sym) return `نماد «${query}» پیدا نشد. اسم دقیق نماد رو بفرست، مثلاً: گودی بورس فولاد`;
    const [info, best] = await Promise.all([
        tsetmc(`/ClosingPrice/GetClosingPriceInfo/${sym.insCode}`).catch(() => null),
        tsetmc(`/BestLimits/${sym.insCode}`).catch(() => null),
    ]);
    const c = info?.closingPriceInfo;
    if (!c) return `داده‌ی «${norm(sym.lVal18AFC)}» از بورس گرفته نشد؛ کمی بعد دوباره بفرست.`;
    const lines = [
        `📈 ${norm(sym.lVal18AFC)} — ${norm(sym.lVal30)}`,
        `آخرین قیمت: ${num(c.pDrCotVal)} ریال (${pct(c.pDrCotVal, c.priceYesterday)})`,
        `قیمت پایانی: ${num(c.pClosing)} ریال (${pct(c.pClosing, c.priceYesterday)})`,
        `دیروز: ${num(c.priceYesterday)} | کمترین: ${num(c.priceMin)} | بیشترین: ${num(c.priceMax)}`,
        `حجم معاملات: ${num(c.qTotTran5J)} سهم`,
        `ارزش معاملات: ${num(c.qTotCap)} ریال`,
        `تعداد معاملات: ${num(c.zTotTran)}`,
    ];
    const q = queueLines(best?.bestLimits);
    if (q.length) lines.push('صف خرید/فروش:', q[0]);
    const t = heven(c.hEven);
    if (t) lines.push(`زمان داده: ${t} (ممکنه بازار بسته باشه و داده آخرین معامله باشه)`);
    return lines.join('\n');
}

async function queue(query: string): Promise<string> {
    const sym = await findSymbol(query);
    if (!sym) return `نماد «${query}» پیدا نشد. مثلاً: گودی صف فولاد`;
    const best = await tsetmc(`/BestLimits/${sym.insCode}`).catch(() => null);
    const q = queueLines(best?.bestLimits);
    if (!q.length) return `صف «${norm(sym.lVal18AFC)}» الان داده‌ای نداره؛ شاید بازار بسته‌ست.`;
    return [`📊 صف خرید/فروش ${norm(sym.lVal18AFC)} — ${norm(sym.lVal30)}`, ...q].join('\n');
}

async function index(): Promise<string> {
    const data = await tsetmc('/Index/GetIndexB1LastAll/All/1');
    const list: any[] = data?.indexB1 || [];
    const all = list.find(x => norm(x.lVal30) === 'شاخص کل');
    const equal = list.find(x => norm(x.lVal30) === 'شاخص کل (هم وزن)');
    if (!all) return 'شاخص کل از بورس گرفته نشد؛ کمی بعد دوباره بفرست.';
    const lines = [
        '📊 شاخص کل بورس تهران',
        `${num(all.xDrNivJIdx004)} واحد (${all.indexChange >= 0 ? '+' : ''}${num(all.indexChange)}، ${all.xVarIdxJRfV >= 0 ? '+' : ''}${Number(all.xVarIdxJRfV).toFixed(2)}٪)`,
    ];
    if (equal) {
        lines.push(`شاخص هم‌وزن: ${num(equal.xDrNivJIdx004)} واحد (${equal.xVarIdxJRfV >= 0 ? '+' : ''}${Number(equal.xVarIdxJRfV).toFixed(2)}٪)`);
    }
    const t = heven(all.hEven);
    if (t) lines.push(`زمان داده: ${t} (ممکنه بازار بسته باشه)`);
    return lines.join('\n');
}

export class BourseHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const text = norm(message.text || '');
        if (!text) return null;
        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        try {
            if (/^(?:گودی\s+)?شاخص$/.test(text)) {
                await sender.sendPlainText('📊 دارم شاخص رو از بورس می‌گیرم…').catch(() => undefined);
                return sender.sendPlainText(await index());
            }
            const m = text.match(/^(?:گودی\s+)?(بورس|صف)\s+(.+)$/);
            if (m) {
                const symbol = m[2].trim();
                await sender.sendPlainText(`📈 دارم «${symbol}» رو از بورس می‌گیرم…`).catch(() => undefined);
                return sender.sendPlainText(m[1] === 'صف' ? await queue(symbol) : await quote(symbol));
            }
            if (/^(?:گودی\s+)?(?:بورس|صف)$/.test(text)) {
                return sender.sendPlainText('کدوم نماد؟ مثلاً:\nگودی بورس فولاد\nگودی صف فولاد\nگودی شاخص');
            }
            // Shorthand: گودی <نماد> / گودی قیمت <نماد> / قیمت <نماد> چنده / private bare <نماد>
            // Dynamic exact-match against TSETMC (all TSE + Fara Bourse symbols);
            // no exact match -> fall through to normal chat.
            const reserved = ['شاخص','بورس','صف','اسکن','ارز','طلا','خبر','شعر','مدل‌ها','راهنما','سلام','قیمت','ریپو','خوبی','چطوری','ممنون','مرسی','باشه','آره','نه','چیه','کیه','کجایی','بیا','بگو','ببین','جانم','داداش','رفیق'];
            let cand: string | null = null;
            const pm = text.match(/^(?:گودی\s+)?قیمت\s+(\S+)(?:\s+چنده)?[؟?]?$/) || text.match(/^قیمت\s+(\S+)\s+چنده[؟?]?$/);
            const gm = text.match(/^گودی\s+(\S+)$/);
            if (pm) cand = pm[1];
            else if (gm) cand = gm[1];
            else if (message.chat?.type === 'private' && /^\S+$/.test(text) && text.length <= 14) cand = text;
            if (cand && !reserved.includes(cand) && /^[\u0600-\u06FF0-9]+$/.test(cand)) {
                const explicit = Boolean(pm || gm);
                if (explicit) await sender.sendPlainText(`📈 دارم «${cand}» رو از بورس می‌گیرم…`).catch(() => undefined);
                let sym: any = null;
                try {
                    sym = await exactSymbol(cand);
                } catch {
                    // TSETMC drops/slow-walks foreign IPs; never fall through to LLM
                    // for an explicit «گودی <نماد>» — that produced chat answers.
                    if (explicit) return sender.sendPlainText(`بورس الان جواب نداد (سرور TSETMC کنده)؛ چند ثانیه بعد دوباره بفرست: گودی ${cand}`);
                    return null;
                }
                if (sym) {
                    return sender.sendPlainText(await quote(cand, sym));
                }
                if (pm) return sender.sendPlainText(`نماد «${cand}» پیدا نشد. اسم دقیق نماد رو بفرست، مثلاً: گودی فولاد`);
                return null;
            }
        } catch (e) {
            return sender.sendPlainText(`خطا در گرفتن داده بورس: ${(e as Error).message}؛ کمی بعد دوباره بفرست.`);
        }
        return null;
    };
}
