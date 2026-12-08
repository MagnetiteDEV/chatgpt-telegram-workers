import { ASK_CITY, routePluginIntent } from './intent';

describe('routePluginIntent', () => {
    it('routes button labels', () => {
        expect(routePluginIntent('ارز')).toBe('/arz');
        expect(routePluginIntent('طلا')).toBe('/gold');
        expect(routePluginIntent('آب‌وهوا')).toBe(ASK_CITY);
        expect(routePluginIntent('مدل‌ها')).toBe('/models');
        expect(routePluginIntent('چت جدید')).toBe('/new');
    });

    it('routes natural price questions, with or without the wake word', () => {
        expect(routePluginIntent('قیمت ارز گودی')).toBe('/arz');
        expect(routePluginIntent('گودی قیمت طلا چنده')).toBe('/gold');
        expect(routePluginIntent('دلار چنده')).toBe('/arz');
        expect(routePluginIntent('قیمت بیت‌کوین چنده')).toBe('/crypto');
    });

    it('routes weather, news and poem requests', () => {
        expect(routePluginIntent('هوای رم چطوره')).toBe('/weather رم');
        expect(routePluginIntent('خبر چیه')).toBe('/news');
        expect(routePluginIntent('یه شعر بگو')).toBe('/sher');
    });

    it('leaves normal conversation to the LLM', () => {
        expect(routePluginIntent('دیروز دلار خریدم و امروز فروختمش خیلی سود کردم')).toBeNull();
        expect(routePluginIntent('به نظرت قیمت دلار تا آخر سال چقدر میشه و چرا')).toBeNull();
        expect(routePluginIntent('سلام گودی چطوری')).toBeNull();
        expect(routePluginIntent('/arz')).toBeNull();
    });
});
