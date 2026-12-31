import { runScheduledDigests } from "./digests";
import { SheetsError } from "./sheets-error";
import { acknowledge, registerBotMenu, type TelegramUpdate } from "./telegram";
export { ExpenseLedger } from "./ledger";

async function sameSecret(actual: string | null, expected: string): Promise<boolean> {
  if (!actual || !expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([actual, expected].map(value =>
    crypto.subtle.digest("SHA-256", encoder.encode(value))));
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") return new Response("telegram-finance-agent bot is up");
    if (request.method !== "POST" || url.pathname !== "/telegram") return new Response("not found", { status: 404 });
    if (!await sameSecret(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET)) {
      return new Response("forbidden", { status: 403 });
    }
    let update: TelegramUpdate;
    try { update = await request.json<TelegramUpdate>(); }
    catch { return new Response("invalid JSON", { status: 400 }); }
    if (!update || !Number.isSafeInteger(update.update_id)) return new Response("invalid update", { status: 400 });
    const callback = update.callback_query;
    if (callback) {
      if (!callback.from || String(callback.from.id) !== env.TELEGRAM_ALLOWED_USER_ID ||
        !callback.message || !callback.data || callback.message.chat?.id !== callback.from.id) return new Response("ok");
      update.message = { message_id: callback.message.message_id, chat: callback.message.chat,
        from: callback.from, action: callback.data };
      await acknowledge(env.TELEGRAM_BOT_TOKEN, callback.id).catch(() => console.warn("Callback acknowledgement failed"));
    } else if (update.message) delete update.message.action;
    const message = update.message;
    if (!message?.from || String(message.from.id) !== env.TELEGRAM_ALLOWED_USER_ID) return new Response("ok");
    if (!Number.isSafeInteger(message.chat?.id)) return new Response("invalid chat", { status: 400 });
    if (message.chat.id !== message.from.id || (message.chat.type && message.chat.type !== "private")) {
      return new Response("ok");
    }
    try {
      if (await env.KV.get("telegram:menu:v9") !== "ok") {
        await registerBotMenu(env.TELEGRAM_BOT_TOKEN, { url: request.url, secret: env.TELEGRAM_WEBHOOK_SECRET });
        await env.KV.put("telegram:menu:v9", "ok");
      }
    } catch { console.error("Could not register bot commands"); }
    await env.LEDGER.getByName(env.GOOGLE_SHEET_ID).process(update);
    return new Response("ok");
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledDigests(env).catch(error =>
      console.error("Scheduled digest failed", error instanceof SheetsError ? error.details : {})));
  },
} satisfies ExportedHandler<Env>;
