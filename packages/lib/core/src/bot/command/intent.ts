import type * as Telegram from 'telegram-bot-api-types';

/**
 * Persistent reply keyboard shown in private chat (sent on /start, /new, /help).
 * Button taps arrive as plain text messages with the label as text;
 * routePluginIntent maps those labels to plugin/system commands.
 * Reply keyboards are private-chat only here: in groups everyone would see
 * the keyboard, so group users use natural phrases with the wake word instead.
 */
export const PLUGIN_KEYBOARD: Telegram.ReplyKeyboardMarkup = {
    keyboard: [
        [{ text: 'ارز' }, { text: 'طلا' }, { text: 'کریپتو' }],
        [{ text: 'آب‌وهوا' }, { text: 'خبر' }, { text: 'شعر' }],
        [{ text: 'مدل‌ها' }, { text: 'چت جدید' }, { text: 'راهنما' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
};

/** Returned when the user asked for weather without naming a city. */
export const ASK_CITY = '__ask_city__';

const BUTTON_ROUTES: Record<string, string> = {
    'ارز': '/arz',
    'طلا': '/gold',
    'کریپتو': '/crypto',
    'آب و هوا': ASK_CITY,
    'خبر': '/news',
    'اخبار': '/news',
    'شعر': '/sher',
    'مدل ها': '/models',
    'چت جدید': '/new',
    'راهنما': '/help',
};

function normalize(raw: string): string {
    return raw
        .toLowerCase()
        .replace(/ي/g, 'ی')
        .replace(/ك/g, 'ک')
        .replace(/‌/g, ' ')
        .replace(/[؟?!،.؛:«»"'()\-]/g, ' ')
        .replace(/(?:^|\s)(?:گودی|goodi)(?=\s|$)/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/آب وهوا/g, 'آب و هوا')
        .trim();
}

const PRICE_WORDS = /(?:^|\s)(?:قیمت|نرخ|چنده|چند شده|چقدره|چقدر شده)(?:\s|$)/;

/**
 * Conservative natural-language routing to existing plugin commands.
 * Only short, clearly data-seeking messages route; anything else returns
 * null and falls through to the LLM as normal conversation.
 */
export function routePluginIntent(raw: string): string | null {
    if (raw.trim().startsWith('/')) {
        return null;
    }
    const text = normalize(raw);
    if (!text) {
        return null;
    }
    if (BUTTON_ROUTES[text]) {
        return BUTTON_ROUTES[text];
    }
    const words = text.split(' ');
    if (words.length > 7 || text.length > 60) {
        return null;
    }
    const has = (re: RegExp): boolean => re.test(text);

    // Weather: «هوای رم چطوره», «آب و هوای تهران», «هوا چطوره» (no city)
    if (has(/(?:^|\s)(?:آب و هوا|هوای|هوا)(?:\s|$)/) && has(/(?:چطور|چنده|امروز|آب و هوا|هوای)/)) {
        const city = text
            .replace(/^(?:آب و هوای|آب و هوا|هوای|هوا)\s*/, '')
            .replace(/\s*(?:چطوره|چطور است|چطور|چنده|امروز|فردا|است|هست)\s*$/g, '')
            .trim();
        return city ? `/weather ${city}` : ASK_CITY;
    }

    if (PRICE_WORDS.test(text)) {
        if (has(/بیت کوین|اتریوم|کریپتو|ارز دیجیتال|دوج|سولانا/)) {
            return '/crypto';
        }
        if (has(/(?:^|\s)(?:طلا|طلای|سکه|مثقال)(?:\s|$)/)) {
            return '/gold';
        }
        if (has(/(?:^|\s)(?:ارز|دلار|یورو|پوند|درهم|لیر|یوان|روبل)(?:\s|$)/)) {
            return '/arz';
        }
    }

    // News: «خبر چیه», «اخبار امروز», «اخبار ورزشی»
    if (has(/^(?:خبر|اخبار)(?:\s|$)/) && has(/(?:چیه|امروز|جدید|بده|بگو|خبر|اخبار)/)) {
        const topic = text.replace(/^(?:خبر|اخبار)\s*/, '').replace(/^(?:امروز|چیه|جدید)\s*/, '').trim();
        return topic && topic !== 'امروز' ? `/news ${topic}` : '/news';
    }

    // Poem: «یه شعر بگو», «شعر بخون»
    if (has(/(?:^|\s)شعر(?:\s|$)/) && has(/(?:بگو|بخون|بخوان|بده|یه|یک)/)) {
        return '/sher';
    }

    return null;
}
