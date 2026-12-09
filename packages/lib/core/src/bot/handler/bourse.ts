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
    return `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`;
}

// Telegram HTML formatting: bold Persian labels + monospace (LTR-isolated)
// numbers keep RTL rows from wrapping/jumbling on narrow screens.
function esc(v: any): string {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function row(label: string, value: string): string {
    return `<b>${label}:</b> ${value}`;
}
function code(v: any): string { return `<code>${esc(v)}</code>`; }
function money(v: any): string { return `${code(num(v))} ریال`; }
function priceRow(label: string, v: any, prev: any): string {
    return row(label, `${money(v)} (${code(pct(Number(v), Number(prev)))})`);
}
function footer(source: string, note?: string): string {
    return `——————\n<i>منبع: ${esc(source)}${note ? ` — ${esc(note)}` : ''}</i>`;
}
type QueueLevel = { rank: any; bidPrice: any; bidQty: any; bidOrders: any; askPrice: any; askQty: any; askOrders: any };
function queueBlock(levels: QueueLevel[], heading = 'صف خرید/فروش'): string {
    if (!levels.length) return '';
    const parts = [`<b>📊 ${heading}</b>`];
    for (const b of levels) {
        parts.push(
            `<b>سطح ${esc(b.rank)}</b>\n` +
            `🟢 <b>خرید:</b> ${money(b.bidPrice)}\n` +
            `حجم: ${code(num(b.bidQty))} سهم | سفارش: ${code(num(b.bidOrders))}\n` +
            `🔴 <b>فروش:</b> ${money(b.askPrice)}\n` +
            `حجم: ${code(num(b.askQty))} سهم | سفارش: ${code(num(b.askOrders))}`,
        );
    }
    return parts.join('\n\n');
}
function quoteMessage(o: {
    symbol: string; name: string; exchange?: string;
    last: any; closing: any; prev: any; low: any; high: any;
    volume: any; value: any; trades?: any; queue: QueueLevel[];
    source: string; note?: string;
}): string {
    const sections = [
        `📈 <b>${esc(norm(o.symbol))} — ${esc(norm(o.name))}</b>${o.exchange ? `\n${esc(o.exchange)}` : ''}`,
        [
            priceRow('آخرین قیمت', o.last, o.prev),
            priceRow('قیمت پایانی', o.closing, o.prev),
        ].join('\n'),
        [
            row('قیمت دیروز', money(o.prev)),
            row('کمترین قیمت', money(o.low)),
            row('بیشترین قیمت', money(o.high)),
        ].join('\n'),
        [
            row('حجم معاملات', `${code(num(o.volume))} سهم`),
            row('ارزش معاملات', money(o.value)),
            ...(o.trades !== undefined ? [row('تعداد معاملات', code(num(o.trades)))] : []),
        ].join('\n'),
    ];
    const q = queueBlock(o.queue.slice(0, 1));
    if (q) sections.push(q);
    sections.push(footer(o.source, o.note));
    return sections.join('\n\n');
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

// --- Mofid BourseView (bv.emofid.com) primary source ---
// TSETMC throttles/drops foreign IPs (Cloudflare egress); Mofid's public
// gateway answers from abroad in ~2s (live-tested 2026-12-09). No key/account.
// The accept-info header is what bv.emofid.com's own web app sends.
const MOFID = 'https://bv.emofid.com/gateway';
async function mofid(path: string, timeoutMs = 10000): Promise<any> {
    const resp = await fetch(`${MOFID}${path}`, {
        headers: {
            'User-Agent': UA,
            Accept: 'application/json, text/plain, */*',
            Referer: 'https://bv.emofid.com/market',
            'accept-info': `${Date.now() * 4564567}.3094776426`,
        },
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new Error(`Mofid ${resp.status}`);
    return resp.json();
}

type MSym = { symbol: string; name: string; isin: string; exchange?: string };
const MSEED: Record<string, MSym> = {
    'فولاد': { symbol: 'فولاد', name: 'فولاد مبارکه اصفهان', isin: 'IRO1FOLD0001', exchange: 'بورس تهران' },
    'خساپا': { symbol: 'خساپا', name: 'سایپا', isin: 'IRO1SIPA0001', exchange: 'بورس تهران' },
    'شستا': { symbol: 'شستا', name: 'سرمایه گذاری تامین اجتماعی', isin: 'IRO1TAMN0001', exchange: 'بورس تهران' },
    'مارون': { symbol: 'مارون', name: 'پتروشیمی مارون', isin: 'IRO3PMRZ0001', exchange: 'فرابورس ایران' },
};

async function mofidTickers(): Promise<MSym[]> {
    try {
        const raw = await ENV.DATABASE?.get('bourse:tickers');
        if (raw) return JSON.parse(raw);
    } catch { /* refetch */ }
    const data: any[] = await mofid('/stockTickers', 15000);
    const slim: MSym[] = (data || [])
        .filter(x => x?.s && x?.i && (x.t === 'CommonStock' || x.t === 'Right' || String(x.t || '').toLowerCase().includes('etf')))
        .map(x => ({ symbol: x.s, name: x.n || x.s, isin: x.i, exchange: x.ExchangeNameFA || undefined }));
    try { await ENV.DATABASE?.put('bourse:tickers', JSON.stringify(slim), { expirationTtl: 86400 }); } catch { /* best effort */ }
    return slim;
}

async function mofidResolve(query: string, exactOnly: boolean): Promise<MSym | null> {
    const q = symKey(query);
    if (MSEED[q]) return MSEED[q];
    try {
        const raw = await ENV.DATABASE?.get(`bourse:isin:${q}`);
        if (raw) return JSON.parse(raw);
    } catch { /* cache miss */ }
    const list = await mofidTickers();
    let found = list.find(x => symKey(x.symbol) === q) || null;
    if (!found && !exactOnly) {
        found = list.find(x => symKey(x.symbol).startsWith(q)) || list.find(x => symKey(x.name).includes(q)) || null;
    }
    if (found) {
        try { await ENV.DATABASE?.put(`bourse:isin:${symKey(found.symbol)}`, JSON.stringify(found), { expirationTtl: 2592000 }); } catch { /* best effort */ }
    }
    return found;
}

function mofidQueueLevels(d: any): QueueLevel[] {
    const levels = d?.bidAskList || {};
    return Object.keys(levels).sort((a, b) => Number(a) - Number(b)).slice(0, 5).map(k => {
        const b = levels[k];
        return { rank: b.rank, bidPrice: b.bidPrice, bidQty: b.bidQty, bidOrders: b.bidNumberOfOrder, askPrice: b.askPrice, askQty: b.askQty, askOrders: b.askNumberOfOrder };
    });
}

async function mofidQuote(sym: MSym): Promise<string> {
    const [rows, best] = await Promise.all([
        mofid(`/symbolLatest?isin=${encodeURIComponent(sym.isin)}`),
        mofid(`/stockBidAsk?symbol=${encodeURIComponent(sym.isin)}`).catch(() => null),
    ]);
    const c = Array.isArray(rows) ? rows[0] : null;
    if (!c) throw new Error('Mofid empty quote');
    return quoteMessage({
        symbol: c.tickerFA || sym.symbol, name: c.tickerNameFA || sym.name, exchange: sym.exchange,
        last: c.close, closing: c.closing, prev: c.previousClosing, low: c.low, high: c.high,
        volume: c.volume, value: c.value, queue: mofidQueueLevels(best),
        source: 'بورس‌ویو مفید', note: 'ممکنه بازار بسته باشه و داده آخرین معامله باشه',
    });
}

async function mofidQueue(sym: MSym): Promise<string> {
    const best = await mofid(`/stockBidAsk?symbol=${encodeURIComponent(sym.isin)}`);
    const q = mofidQueueLevels(best);
    if (!q.length) return `صف «${esc(norm(sym.symbol))}» الان داده‌ای نداره؛ شاید بازار بسته‌ست.`;
    return [
        `📊 <b>صف خرید/فروش ${esc(norm(sym.symbol))} — ${esc(norm(sym.name))}</b>`,
        queueBlock(q, 'سطوح صف'),
        footer('بورس‌ویو مفید'),
    ].join('\n\n');
}

async function mofidIndex(): Promise<string> {
    const rows = await mofid('/symbolLatest?isin=IRX6XTPI0006');
    const c = Array.isArray(rows) ? rows[0] : null;
    if (!c) throw new Error('Mofid empty index');
    const change = Number(c.close) - Number(c.previousClosing);
    return [
        '📊 <b>شاخص کل بورس تهران</b>',
        [
            row('مقدار شاخص', `${code(num(c.close))} واحد`),
            row('تغییر', `${code(`${change >= 0 ? '+' : ''}${num(change)}`)} واحد (${code(pct(c.close, c.previousClosing))})`),
        ].join('\n'),
        footer('بورس‌ویو مفید', 'ممکنه بازار بسته باشه'),
    ].join('\n\n');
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

function queueLevels(best: any[]): QueueLevel[] {
    return (best || []).slice(0, 5).map(b => ({
        rank: b.number, bidPrice: b.pMeDem, bidQty: b.qTitMeDem, bidOrders: b.zOrdMeDem,
        askPrice: b.pMeOf, askQty: b.qTitMeOf, askOrders: b.zOrdMeOf,
    }));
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
    if (prefound?.isin) {
        try { return await mofidQuote(prefound); } catch { /* fall through */ }
    }
    try {
        const msym = await mofidResolve(query, false);
        if (msym) return await mofidQuote(msym);
    } catch { /* TSETMC fallback below */ }
    const sym = (prefound?.insCode ? prefound : null) || await findSymbol(query);
    if (!sym) return `نماد «${esc(query)}» پیدا نشد. اسم دقیق نماد رو بفرست، مثلاً: گودی بورس فولاد`;
    const [info, best] = await Promise.all([
        tsetmc(`/ClosingPrice/GetClosingPriceInfo/${sym.insCode}`).catch(() => null),
        tsetmc(`/BestLimits/${sym.insCode}`).catch(() => null),
    ]);
    const c = info?.closingPriceInfo;
    if (!c) return `داده‌ی «${esc(norm(sym.lVal18AFC))}» از بورس گرفته نشد؛ کمی بعد دوباره بفرست.`;
    const t = heven(c.hEven);
    return quoteMessage({
        symbol: sym.lVal18AFC, name: sym.lVal30,
        last: c.pDrCotVal, closing: c.pClosing, prev: c.priceYesterday, low: c.priceMin, high: c.priceMax,
        volume: c.qTotTran5J, value: c.qTotCap, trades: c.zTotTran, queue: queueLevels(best?.bestLimits),
        source: 'TSETMC', note: t ? `زمان داده ${t}؛ ممکنه بازار بسته باشه و داده آخرین معامله باشه` : 'ممکنه بازار بسته باشه و داده آخرین معامله باشه',
    });
}

async function queue(query: string): Promise<string> {
    try {
        const msym = await mofidResolve(query, false);
        if (msym) return await mofidQueue(msym);
    } catch { /* TSETMC fallback below */ }
    const sym = await findSymbol(query);
    if (!sym) return `نماد «${esc(query)}» پیدا نشد. مثلاً: گودی صف فولاد`;
    const best = await tsetmc(`/BestLimits/${sym.insCode}`).catch(() => null);
    const q = queueLevels(best?.bestLimits);
    if (!q.length) return `صف «${esc(norm(sym.lVal18AFC))}» الان داده‌ای نداره؛ شاید بازار بسته‌ست.`;
    return [
        `📊 <b>صف خرید/فروش ${esc(norm(sym.lVal18AFC))} — ${esc(norm(sym.lVal30))}</b>`,
        queueBlock(q, 'سطوح صف'),
        footer('TSETMC'),
    ].join('\n\n');
}

async function index(): Promise<string> {
    try { return await mofidIndex(); } catch { /* TSETMC fallback below */ }
    const data = await tsetmc('/Index/GetIndexB1LastAll/All/1');
    const list: any[] = data?.indexB1 || [];
    const all = list.find(x => norm(x.lVal30) === 'شاخص کل');
    const equal = list.find(x => norm(x.lVal30) === 'شاخص کل (هم وزن)');
    if (!all) return 'شاخص کل از بورس گرفته نشد؛ کمی بعد دوباره بفرست.';
    const t = heven(all.hEven);
    const rows = [
        row('مقدار شاخص', `${code(num(all.xDrNivJIdx004))} واحد`),
        row('تغییر', `${code(`${all.indexChange >= 0 ? '+' : ''}${num(all.indexChange)}`)} واحد (${code(`${all.xVarIdxJRfV >= 0 ? '+' : ''}${Number(all.xVarIdxJRfV).toFixed(2)}%`)})`),
    ];
    if (equal) {
        rows.push(row('شاخص هم‌وزن', `${code(num(equal.xDrNivJIdx004))} واحد (${code(`${equal.xVarIdxJRfV >= 0 ? '+' : ''}${Number(equal.xVarIdxJRfV).toFixed(2)}%`)})`));
    }
    return [
        '📊 <b>شاخص کل بورس تهران</b>',
        rows.join('\n'),
        footer('TSETMC', t ? `زمان داده ${t}؛ ممکنه بازار بسته باشه` : 'ممکنه بازار بسته باشه'),
    ].join('\n\n');
}

export class BourseHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const text = norm(message.text || '');
        if (!text) return null;
        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        try {
            if (/^(?:گودی\s+)?شاخص$/.test(text)) {
                await sender.sendPlainText('📊 دارم شاخص رو از بورس می‌گیرم…').catch(() => undefined);
                return sender.sendRichText(await index(), 'HTML');
            }
            const m = text.match(/^(?:گودی\s+)?(بورس|صف)\s+(.+)$/);
            if (m) {
                const symbol = m[2].trim();
                await sender.sendPlainText(`📈 دارم «${symbol}» رو از بورس می‌گیرم…`).catch(() => undefined);
                return sender.sendRichText(m[1] === 'صف' ? await queue(symbol) : await quote(symbol), 'HTML');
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
                    try {
                        sym = await mofidResolve(cand, true);
                    } catch {
                        sym = await exactSymbol(cand);
                    }
                } catch {
                    // TSETMC drops/slow-walks foreign IPs; never fall through to LLM
                    // for an explicit «گودی <نماد>» — that produced chat answers.
                    if (explicit) return sender.sendPlainText(`بورس الان جواب نداد؛ چند ثانیه بعد دوباره بفرست: گودی ${cand}`);
                    return null;
                }
                if (sym) {
                    return sender.sendRichText(await quote(cand, sym), 'HTML');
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
