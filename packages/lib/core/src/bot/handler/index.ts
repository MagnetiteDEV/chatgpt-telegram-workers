import type * as Telegram from 'telegram-bot-api-types';
import type { UpdateHandler } from './types';
import { ENV } from '@chatgpt-telegram-workers/config';
import { configureTelegram, Update2MessageHandler } from '@chatgpt-telegram-workers/telegram';
import { WorkerContext } from '../context';
import { GroupMention } from './group';
import { VtScanHandler } from './vtscan';
import { BourseHandler } from './bourse';
import { RepoAuditHandler } from './repoaudit';
import { TwitterHandler } from './twitter';
import { ReminderHandler } from './reminder';
import { FeaturesHandler } from './features';
import { WeatherHandler } from './weather';
import { handleInlineQuery } from './inline';
import { MemoryCaptureHandler, MemoryCommandHandler } from './memory';
import {
    AccessFilter,
    CallbackQueryHandler,
    ChatHandler,
    CommandHandler,
    EnvChecker,
    MessageFilter,
    OldMessageFilter,
    SaveLastMessage,
    ServiceMessageFilter,
} from './handlers';

// 消息处理中间件
const SHARE_HANDLER: UpdateHandler[] = [
    // 服务消息(入群/退群/置顶等)不是用户输入,最先忽略,避免被白名单等中间件误回复
    new ServiceMessageFilter(),
    // 检查环境是否准备好: DATABASE
    new EnvChecker(),
    // 过滤非白名单用户, 提前过滤减少KV消耗
    new AccessFilter(),
    // InlineKeyboard 回调(/models 切换模型等),必须在消息转换之前接管
    new CallbackQueryHandler(),
    // 消息处理
    new Update2MessageHandler([
        // 过滤不支持的消息(抛出异常结束消息处理)
        new MessageFilter(),
        // حافظه: پیام‌های گروه بدون منشن هم یاد گرفته می‌شوند
        new MemoryCaptureHandler(),
        // 处理群消息，判断是否需要响应此条消息
        new GroupMention(),
        // 忽略旧消息
        new OldMessageFilter(),
        // DEBUG: 保存最后一条消息,按照需求自行调整此中间件位置
        new SaveLastMessage(),
        // دستورهای حافظه (گودی حافظه / گودی فراموش کن)
        new MemoryCommandHandler(),
        // VirusTotal file scan (document / /vtupload)
        new VtScanHandler(),
        // Repo audit (گودی ریپو owner/repo)
        new RepoAuditHandler(),
        // Tehran Stock Exchange (بورس/شاخص/صف)
        new BourseHandler(),
        // Tweet reader (گودی توییت <username> / tweet link)
        new TwitterHandler(),
        // Natural reminders (گودی یادم بنداز فردا ساعت ۹ …)
        new ReminderHandler(),
        // Poll/quiz, reply translate, link summary
        new FeaturesHandler(),
        // Complete weather (هوای <شهر>) — before intent routing to /weather
        new WeatherHandler(),
        // 处理命令消息
        new CommandHandler(),
        // 与llm聊天
        new ChatHandler(),
    ]),
];

export async function handleUpdate(token: string, update: Telegram.Update): Promise<Response | null> {
    // 载入全局配置并把宿主环境注入传输层框架
    await ENV.loadConfig();
    configureTelegram({
        apiDomain: ENV.CONFIG.settings.telegramApiDomain,
        defaultParseMode: ENV.CONFIG.settings.defaultParseMode,
        renderMessage: ENV.CUSTOM_MESSAGE_RENDER,
    });
    // Inline queries have no chat: handle before WorkerContext/AccessFilter.
    if (update.inline_query) {
        if (!ENV.DATABASE) return new Response('DATABASE Not Set', { status: 200 });
        return handleInlineQuery(token, update.inline_query);
    }
    const context = WorkerContext.from(token, update);

    for (const handler of SHARE_HANDLER) {
        try {
            const result = await handler.handle(update, context);
            if (result) {
                return result;
            }
        } catch (e) {
            return new Response(
                JSON.stringify({
                    message: (e as Error).message,
                    stack: (e as Error).stack,
                }),
                { status: 500 },
            );
        }
    }
    return null;
}
