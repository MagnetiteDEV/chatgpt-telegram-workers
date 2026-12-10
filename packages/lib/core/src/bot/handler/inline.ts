import type * as Telegram from 'telegram-bot-api-types';
import { executeRequest, formatInput } from '@chatgpt-telegram-workers/plugins';
import { ENV } from '@chatgpt-telegram-workers/config';
import { createTelegramBotAPI } from '@chatgpt-telegram-workers/telegram';
import { normalizeFa } from './fautil';
import { fetchWeatherText } from './weather';

/**
 * Inline mode: @Gooudibot ارز | طلا | کریپتو | هوا <شهر>
 * Reuses the existing KV plugin templates (arz/gold/crypto) and the
 * weather handler. Requires BotFather /setinline to be enabled by the owner.
 */

async function runPlugin(command: string, input = ''): Promise<string | null> {
    const plugin = ENV.CONFIG.plugins.find(
        p => p.enabled && p.command.replace(/^\//, '') === command,
    );
    if (!plugin) return null;
    let template = (plugin.template || '').trim();
    if (template.startsWith('http')) {
        template = await fetch(template, { signal: AbortSignal.timeout(10000) }).then(r => r.text());
    }
    const parsed = JSON.parse(template);
    const { content } = await executeRequest(parsed, {
        DATA: formatInput(input, parsed.input?.type),
        ENV: plugin.env,
    });
    // Inline results are plain text: strip any HTML/Markdown the plugin emits.
    return String(content)
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .trim()
        .slice(0, 4000);
}

function article(id: string, title: string, description: string, text: string): Telegram.InlineQueryResult {
    return {
        type: 'article',
        id,
        title,
        description: description.slice(0, 120),
        input_message_content: { message_text: text },
    } as Telegram.InlineQueryResult;
}

const MENU: [string, string, string][] = [
    ['arz', '💱 ارز', 'نرخ ارز بازار آزاد'],
    ['gold', '🥇 طلا و سکه', 'قیمت طلا و سکه'],
    ['crypto', '🪙 کریپتو', 'قیمت ارزهای دیجیتال'],
    ['weather', '🌤️ هوا رم', 'هوای شهر؛ مثلاً بنویس: هوا تهران'],
];

export async function handleInlineQuery(token: string, query: Telegram.InlineQuery): Promise<Response> {
    const api = createTelegramBotAPI(token);
    const answer = (results: Telegram.InlineQueryResult[], cacheTime = 60): Promise<Response> =>
        api.answerInlineQuery({
            inline_query_id: query.id,
            results,
            cache_time: cacheTime,
            is_personal: true,
        } as any).then(() => new Response('OK', { status: 200 }));

    // Inline queries can come from any chat: only whitelisted users get data.
    const settings = ENV.CONFIG.settings;
    const allowed = settings.allowAllUsers ||
        settings.allowedUserIds.includes(`${query.from.id}`) ||
        (!!ENV.ADMIN_ID && `${query.from.id}` === ENV.ADMIN_ID);
    if (!allowed) return answer([], 0);

    const text = normalizeFa(query.query || '').trim();
    try {
        if (!text) {
            return answer(MENU.map(([id, title, desc]) =>
                article(`menu:${id}`, title, desc, `${title} — برای نتیجه زنده بنویس: @Gooudibot ${title.replace(/^\S+\s/, '')}`),
            ), 300);
        }
        const weather = text.match(/^(?:هوا|هوای|آب\s*و\s*هوای)\s+(.+)$/);
        if (weather) {
            const city = weather[1].trim();
            const result = await fetchWeatherText(city);
            return answer([article('weather', `🌤️ هوای ${city}`, result.split('\n')[0], result)]);
        }
        let command: string | null = null;
        let title = '';
        if (/^(ارز|دلار|یورو|پوند|درهم|نرخ)/.test(text)) { command = 'arz'; title = '💱 نرخ ارز'; }
        else if (/^(طلا|سکه|مثقال)/.test(text)) { command = 'gold'; title = '🥇 طلا و سکه'; }
        else if (/^(کریپتو|بیت|اتریوم|دوج|سولانا)/.test(text)) { command = 'crypto'; title = '🪙 کریپتو'; }
        if (command) {
            const content = await runPlugin(command);
            if (content) {
                return answer([article(command, title, content.split('\n').find(l => l.trim()) || title, content)]);
            }
            return answer([article('err', 'پلاگین پیدا نشد', '', 'این پلاگین در تنظیمات بات فعال نیست.')], 0);
        }
        // Unknown query: show the menu filtered by prefix, else full menu.
        return answer(MENU.map(([id, t, desc]) =>
            article(`menu:${id}`, t, desc, `${t} — بنویس: @Gooudibot ${id === 'weather' ? 'هوا تهران' : t.replace(/^\S+\s/, '')}`),
        ), 60);
    } catch (e) {
        console.error('inline query error', e);
        return answer([article('err', 'خطا', '', `الان نشد: ${(e as Error).message}`)], 0);
    }
}
