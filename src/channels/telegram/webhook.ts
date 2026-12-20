import { once } from "node:events";
import { createServer } from "node:http";
import type { GrammYModule, TelegramBot } from "./internal-types";

export async function startTelegramWebhook(
  bot: TelegramBot,
  grammy: GrammYModule,
  url: string,
  secret: string | undefined,
  port = 8788,
): Promise<() => Promise<void>> {
  if (typeof url !== "string" || !URL.canParse(url)) {
    throw new Error("[Telegram] Invalid webhook_url.");
  }
  const target = new URL(url);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    target.pathname !== "/telegram/callback"
  ) {
    throw new Error("[Telegram] Expected https://host/telegram/callback.");
  }
  if (
    typeof secret !== "string" ||
    !/^[A-Za-z0-9_-]{32,256}$/.test(secret) ||
    secret === "__letta_channel_secret_present__"
  ) {
    throw new Error("[Telegram] Missing or invalid webhook_secret.");
  }

  const callback = grammy.webhookCallback ?? grammy.default?.webhookCallback;
  if (!callback) throw new Error("[Telegram] Missing grammY webhook support.");
  const handle = callback(bot, "http", { secretToken: secret });
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== target.pathname) {
      res.writeHead(404).end();
      return;
    }
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
      console.error("[Telegram] Webhook update failed.");
    });
  });
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  try {
    const registered = await bot.api.setWebhook(
      target.href,
      {
        secret_token: secret,
        max_connections: 1,
        allowed_updates: ["message", "message_reaction", "callback_query"],
        drop_pending_updates: false,
      },
      AbortSignal.timeout(15000) as unknown as Parameters<
        typeof bot.api.setWebhook
      >[2],
    );
    if (!registered) throw new Error();
  } catch {
    await close();
    throw new Error("[Telegram] Webhook registration failed.");
  }
  return close;
}
