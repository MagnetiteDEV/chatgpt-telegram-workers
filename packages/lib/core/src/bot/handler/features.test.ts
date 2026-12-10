import { describe, expect, it } from 'vitest';
import { parsePoll, isPublicHttpUrl, htmlToText, extractUrl } from './features';
import { parseReminder } from './reminder';
import { parseWeatherCity } from './weather';

// Fixed "now": 2026-12-11 01:30 Europe/Rome (CET, UTC+1) = 2026-12-11T00:30:00Z
const NOW = Date.UTC(2026, 11, 11, 0, 30);

describe('parseReminder', () => {
    it('relative minutes with Persian digits', () => {
        const r = parseReminder('۱۰ دقیقه دیگه چای بخورم', NOW);
        expect(r?.dueAt).toBe(NOW + 10 * 60_000);
        expect(r?.text).toBe('چای بخورم');
    });
    it('relative hours, word number', () => {
        const r = parseReminder('دو ساعت دیگه زنگ بزنم', NOW);
        expect(r?.dueAt).toBe(NOW + 2 * 3600_000);
        expect(r?.text).toBe('زنگ بزنم');
    });
    it('نیم ساعت دیگه and ساعت و نیم دیگه', () => {
        expect(parseReminder('نیم ساعت دیگه برم', NOW)?.dueAt).toBe(NOW + 30 * 60_000);
        expect(parseReminder('۱ ساعت و نیم دیگه برم', NOW)?.dueAt).toBe(NOW + 90 * 60_000);
    });
    it('tomorrow at 9 Rome time', () => {
        const r = parseReminder('فردا ساعت ۹ زنگ بزنم', NOW);
        // 2026-12-12 09:00 CET = 08:00 UTC
        expect(r?.dueAt).toBe(Date.UTC(2026, 11, 12, 8, 0));
        expect(r?.text).toBe('زنگ بزنم');
    });
    it('today HH:MM with Persian digits', () => {
        const r = parseReminder('امروز ساعت ۲۱:۳۰ فیلم ببینم', NOW);
        expect(r?.dueAt).toBe(Date.UTC(2026, 11, 11, 20, 30));
        expect(r?.text).toBe('فیلم ببینم');
    });
    it('evening daypart and و نیم', () => {
        const r = parseReminder('ساعت ۹ و نیم شب دارو بخورم', NOW);
        expect(r?.dueAt).toBe(Date.UTC(2026, 11, 11, 20, 30));
        expect(r?.text).toBe('دارو بخورم');
    });
    it('امشب ساعت ۱۰ means 22:00', () => {
        expect(parseReminder('امشب ساعت ۱۰ بخوابم', NOW)?.dueAt).toBe(Date.UTC(2026, 11, 11, 21, 0));
    });
    it('bare ساعت already past rolls to tomorrow', () => {
        // 01:30 Rome now; ساعت ۱ already past today
        expect(parseReminder('ساعت ۱ بیدار شم', NOW)?.dueAt).toBe(Date.UTC(2026, 11, 12, 0, 0));
    });
    it('فردا with no time defaults to 09:00', () => {
        expect(parseReminder('فردا خرید کنم', NOW)?.dueAt).toBe(Date.UTC(2026, 11, 12, 8, 0));
    });
    it('no time expression -> null', () => {
        expect(parseReminder('زنگ بزنم', NOW)).toBeNull();
    });
    it('summer DST offset (CEST UTC+2)', () => {
        const summer = Date.UTC(2026, 6, 1, 10, 0); // 12:00 Rome
        expect(parseReminder('فردا ساعت ۹ برم', summer)?.dueAt).toBe(Date.UTC(2026, 6, 2, 7, 0));
    });
});

describe('parsePoll', () => {
    it('splits question and options on ،', () => {
        const p = parsePoll('کجا بریم؟ رم، میلان، ونیز', false);
        expect(p).toEqual({ question: 'کجا بریم؟', options: ['رم', 'میلان', 'ونیز'], correctIndex: null });
    });
    it('quiz marks correct option with *', () => {
        const p = parsePoll('پایتخت ایتالیا؟ میلان، *رم، ونیز', true);
        expect(p).toEqual({ question: 'پایتخت ایتالیا؟', options: ['میلان', 'رم', 'ونیز'], correctIndex: 1 });
    });
    it('rejects <2 options and quiz without correct mark', () => {
        expect('error' in parsePoll('سؤال؟ فقط یکی', false)).toBe(true);
        expect('error' in parsePoll('سؤال؟ الف، ب', true)).toBe(true);
    });
    it('rejects >10 options', () => {
        const many = Array.from({ length: 11 }, (_, i) => `گزینه${i}`).join('، ');
        expect('error' in parsePoll(`سؤال؟ ${many}`, false)).toBe(true);
    });
});

describe('isPublicHttpUrl (SSRF guard)', () => {
    it('allows public https', () => {
        expect(isPublicHttpUrl('https://example.com/a')).not.toBeNull();
        expect(isPublicHttpUrl('https://8.8.8.8/')).not.toBeNull();
    });
    it('blocks private/local/metadata', () => {
        for (const u of [
            'http://127.0.0.1/admin', 'http://10.0.0.5/', 'http://192.168.1.1/',
            'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data/',
            'http://localhost:8787/', 'http://foo.local/', 'http://[::1]/',
            'http://[fe80::1]/', 'file:///etc/passwd', 'ftp://example.com/',
            'http://0x7f000001/', 'http://intranet/',
        ]) {
            expect(isPublicHttpUrl(u), u).toBeNull();
        }
    });
});

describe('htmlToText / extractUrl / parseWeatherCity', () => {
    it('strips scripts/nav and extracts title', () => {
        const { title, text } = htmlToText(
            '<html><head><title>خبر &amp; روز</title><script>alert(1)</script></head>' +
            '<body><nav>منو</nav><p>متن اصلی خبر اینجاست.</p></body></html>',
        );
        expect(title).toBe('خبر & روز');
        expect(text).toContain('متن اصلی خبر');
        expect(text).not.toContain('alert');
        expect(text).not.toContain('منو');
    });
    it('extracts url without trailing punctuation', () => {
        expect(extractUrl('ببین https://example.com/x.')).toBe('https://example.com/x');
    });
    it('weather city parsing', () => {
        expect(parseWeatherCity('گودی هوای رم چطوره')).toBe('رم');
        expect(parseWeatherCity('آب‌وهوای تهران')).toBe('تهران');
        expect(parseWeatherCity('هوا چطوره')).toBeNull();
        expect(parseWeatherCity('سلام خوبی')).toBeNull();
    });
});
