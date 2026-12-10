import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import type { MessageHandler } from './types';
import { MessageSender } from '@chatgpt-telegram-workers/telegram';
import { normalizeFa, stripWakeWord } from './fautil';

/**
 * Complete weather: «هوای <شهر>» with Persian city names.
 * Open-Meteo geocoding (language=fa) + forecast + air quality;
 * MET Norway (api.met.no) as forecast fallback. Existing /weather and
 * /meteo plugins are untouched.
 */
const UA = 'GooudiBot/1.0 (Telegram bot; weather) github.com/MagnetiteDEV/chatgpt-telegram-workers';

// Persian names whose fa-geocoding top hit is a small Iranian village
// (e.g. میلان) or that geocode poorly; search the Latin name, display Persian.
const CITY_ALIASES: Record<string, string> = {
    'میلان': 'Milan', 'رم': 'Rome', 'ونیز': 'Venice', 'فلورانس': 'Florence',
    'ناپل': 'Naples', 'تورین': 'Turin', 'بولونیا': 'Bologna', 'جنوا': 'Genoa',
    'پالرمو': 'Palermo', 'پاریس': 'Paris', 'لندن': 'London', 'مادرید': 'Madrid',
    'بارسلونا': 'Barcelona', 'آمستردام': 'Amsterdam', 'وین': 'Vienna',
    'زوریخ': 'Zurich', 'مونیخ': 'Munich', 'هامبورگ': 'Hamburg', 'کلن': 'Cologne',
    'فرانکفورت': 'Frankfurt', 'بروکسل': 'Brussels', 'استکهلم': 'Stockholm',
    'کپنهاگ': 'Copenhagen', 'اسلو': 'Oslo', 'هلسینکی': 'Helsinki',
    'دوبلین': 'Dublin', 'لیسبون': 'Lisbon', 'آتن': 'Athens', 'استانبول': 'Istanbul',
    'آنکارا': 'Ankara', 'دبی': 'Dubai', 'دوحه': 'Doha', 'نیویورک': 'New York',
    'تورنتو': 'Toronto', 'ونکوور': 'Vancouver', 'سیدنی': 'Sydney', 'توکیو': 'Tokyo',
    'پکن': 'Beijing', 'شانگهای': 'Shanghai', 'مسکو': 'Moscow', 'کی یف': 'Kyiv',
    'برلین': 'Berlin', 'پراگ': 'Prague', 'بوداپست': 'Budapest', 'ورشو': 'Warsaw',
};

const WMO: Record<number, [string, string]> = {
    0: ['☀️', 'آفتابی'], 1: ['🌤️', 'عمدتاً آفتابی'], 2: ['⛅', 'نیمه‌ابری'], 3: ['☁️', 'ابری'],
    45: ['🌫️', 'مه'], 48: ['🌫️', 'مه یخ‌زده'],
    51: ['🌦️', 'نم‌نم باران'], 53: ['🌦️', 'نم‌نم باران'], 55: ['🌦️', 'نم‌نم شدید'],
    56: ['🌧️', 'نم‌نم یخ‌زده'], 57: ['🌧️', 'نم‌نم یخ‌زده'],
    61: ['🌧️', 'باران سبک'], 63: ['🌧️', 'بارانی'], 65: ['🌧️', 'باران شدید'],
    66: ['🌧️', 'باران یخ‌زده'], 67: ['🌧️', 'باران یخ‌زده'],
    71: ['🌨️', 'برف سبک'], 73: ['🌨️', 'برفی'], 75: ['❄️', 'برف شدید'], 77: ['🌨️', 'دانه‌های برف'],
    80: ['🌦️', 'رگبار سبک'], 81: ['🌦️', 'رگبار'], 82: ['⛈️', 'رگبار شدید'],
    85: ['🌨️', 'رگبار برف'], 86: ['🌨️', 'رگبار برف شدید'],
    95: ['⛈️', 'رعدوبرق'], 96: ['⛈️', 'رعدوبرق و تگرگ'], 99: ['⛈️', 'رعدوبرق و تگرگ شدید'],
};

function wmo(code: unknown): [string, string] {
    return WMO[Number(code)] || ['🌡️', ''];
}

async function getJson(url: string, timeoutMs = 10000): Promise<any> {
    const resp = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return resp.json();
}

const COUNTRY_FA: Record<string, string> = {
    IT: 'ایتالیا', DE: 'آلمان', FR: 'فرانسه', ES: 'اسپانیا', GB: 'بریتانیا',
    NL: 'هلند', AT: 'اتریش', CH: 'سوئیس', BE: 'بلژیک', SE: 'سوئد', NO: 'نروژ',
    DK: 'دانمارک', FI: 'فنلاند', IE: 'ایرلند', PT: 'پرتغال', GR: 'یونان',
    TR: 'ترکیه', AE: 'امارات', QA: 'قطر', US: 'آمریکا', CA: 'کانادا',
    AU: 'استرالیا', JP: 'ژاپن', CN: 'چین', RU: 'روسیه', UA: 'اوکراین',
    CZ: 'چک', HU: 'مجارستان', PL: 'لهستان', IR: 'ایران',
};

interface Place {
    name: string;
    country: string;
    lat: number;
    lon: number;
}

async function geocode(city: string): Promise<Place | null> {
    const alias = CITY_ALIASES[city];
    const query = alias || city;
    const lang = alias ? 'en' : 'fa';
    const data = await getJson(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=5&language=${lang}&format=json`,
    );
    const results: any[] = data?.results || [];
    if (!results.length) return null;
    // Highest population wins: «رم» the capital, not a village of the same name.
    const best = [...results].sort((a, b) => (b.population || 0) - (a.population || 0))[0];
    return {
        name: alias ? city : best.name,
        country: COUNTRY_FA[best.country_code] || best.country || '',
        lat: best.latitude,
        lon: best.longitude,
    };
}

function aqiLabel(aqi: number): string {
    if (aqi <= 50) return 'خوب 🟢';
    if (aqi <= 100) return 'متوسط 🟡';
    if (aqi <= 150) return 'ناسالم برای گروه‌های حساس 🟠';
    if (aqi <= 200) return 'ناسالم 🔴';
    if (aqi <= 300) return 'بسیار ناسالم 🟣';
    return 'خطرناک ⚫';
}

async function openMeteoText(place: Place): Promise<string> {
    const forecastUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}` +
        '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m' +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
        '&forecast_days=4&timezone=auto';
    const aqUrl =
        `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${place.lat}&longitude=${place.lon}` +
        '&current=pm2_5,pm10,us_aqi&timezone=auto';
    const [fc, aq] = await Promise.all([
        getJson(forecastUrl),
        getJson(aqUrl).catch(() => null),
    ]);
    const cur = fc.current || {};
    const [icon, label] = wmo(cur.weather_code);
    const lines = [
        `${icon} هوای ${place.name}${place.country ? ` (${place.country})` : ''}: ${Math.round(cur.temperature_2m)}° ${label}`,
        `حس واقعی ${Math.round(cur.apparent_temperature)}° · رطوبت ${Math.round(cur.relative_humidity_2m)}٪ · باد ${Math.round(cur.wind_speed_10m)} km/h`,
    ];
    const daily = fc.daily || {};
    const dayNames = ['امروز', 'فردا', 'پس‌فردا'];
    for (let i = 0; i < Math.min(3, (daily.time || []).length); i++) {
        const [dIcon, dLabel] = wmo(daily.weather_code?.[i]);
        const rain = daily.precipitation_probability_max?.[i];
        lines.push(
            `${dayNames[i]}: ${dIcon} ${dLabel} ${Math.round(daily.temperature_2m_min[i])}° تا ${Math.round(daily.temperature_2m_max[i])}°` +
            (rain != null ? ` · احتمال بارش ${Math.round(rain)}٪` : ''),
        );
    }
    const aqCur = aq?.current;
    if (aqCur && (aqCur.us_aqi != null || aqCur.pm2_5 != null)) {
        const parts: string[] = [];
        if (aqCur.us_aqi != null) parts.push(`AQI ${Math.round(aqCur.us_aqi)} (${aqiLabel(aqCur.us_aqi)})`);
        if (aqCur.pm2_5 != null) parts.push(`PM2.5 ${Math.round(aqCur.pm2_5)} µg/m³`);
        if (aqCur.pm10 != null) parts.push(`PM10 ${Math.round(aqCur.pm10)} µg/m³`);
        lines.push(`🌫️ کیفیت هوا: ${parts.join(' · ')}`);
    }
    return lines.join('\n');
}

/** MET Norway fallback (requires identifying User-Agent per their ToS). */
async function metNorwayText(place: Place): Promise<string> {
    const data = await getJson(
        `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${place.lat.toFixed(4)}&lon=${place.lon.toFixed(4)}`,
    );
    const series: any[] = data?.properties?.timeseries || [];
    if (!series.length) throw new Error('empty MET Norway response');
    const now = series[0].data?.instant?.details || {};
    const symbol = series[0].data?.next_1_hours?.summary?.symbol_code || '';
    const lines = [
        `🌡️ هوای ${place.name}${place.country ? ` (${place.country})` : ''}: ${Math.round(now.air_temperature)}° ${symbol.replace(/_/g, ' ')}`,
        `رطوبت ${Math.round(now.relative_humidity)}٪ · باد ${Math.round((now.wind_speed || 0) * 3.6)} km/h`,
    ];
    // Daily min/max from the hourly series for the next 3 days (UTC dates, approximate).
    const byDay = new Map<string, number[]>();
    for (const entry of series) {
        const day = String(entry.time).slice(0, 10);
        const t = entry.data?.instant?.details?.air_temperature;
        if (typeof t === 'number') byDay.set(day, [...(byDay.get(day) || []), t]);
    }
    const dayNames = ['امروز', 'فردا', 'پس‌فردا'];
    [...byDay.entries()].slice(0, 3).forEach(([, temps], i) => {
        lines.push(`${dayNames[i]}: ${Math.round(Math.min(...temps))}° تا ${Math.round(Math.max(...temps))}°`);
    });
    lines.push('(منبع جایگزین: MET Norway)');
    return lines.join('\n');
}

export async function fetchWeatherText(cityRaw: string): Promise<string> {
    const city = normalizeFa(cityRaw).trim();
    const place = await geocode(city).catch(() => null);
    if (!place) {
        return `شهر «${city}» رو پیدا نکردم؛ اسمش رو دقیق‌تر بفرست، مثلاً: هوای رم`;
    }
    try {
        return await openMeteoText(place);
    } catch {
        return metNorwayText(place);
    }
}

const WEATHER_RE = /^(?:آب\s*و\s*هوای|آب\s*و\s*هوا|هوای)\s+(.+)$/;

export function parseWeatherCity(raw: string): string | null {
    const text = stripWakeWord(normalizeFa(raw).trim());
    const m = text.match(WEATHER_RE);
    if (!m) return null;
    const city = m[1]
        .replace(/[؟?!]+$/g, '')
        .replace(/\s+(?:چطوره|چطور\s*است|چطور|چنده|امروز|فردا|است|هست|چه\s*جوریه)$/g, '')
        .trim();
    if (!city || city.split(/\s+/).length > 3) return null;
    return city;
}

export class WeatherHandler implements MessageHandler {
    handle = async (message: Telegram.Message, context: WorkerContext): Promise<Response | null> => {
        const raw = (message.text || '').trim();
        if (!raw || raw.startsWith('/')) return null; // /weather & /meteo plugins stay as-is
        const city = parseWeatherCity(raw);
        if (!city) return null;
        const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
        try {
            return sender.sendPlainText(await fetchWeatherText(city));
        } catch (e) {
            return sender.sendPlainText(`سرویس آب‌وهوا الان جواب نداد (${(e as Error).message})؛ کمی بعد دوباره بفرست.`);
        }
    };
}
