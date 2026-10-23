import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const CHANNEL_ID = "wechat";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;
const DEFAULT_CALLBACK_PATH = "/wechat/callback";
const MAX_BODY_BYTES = 64 * 1024;
const DEDUPE_TTL_MS = 48 * 60 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 10_000;
const MAX_WECHAT_TEXT_BYTES = 1900;
const API_TIMEOUT_MS = 10_000;

function readString(config, key) {
  const value = config[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function readPort(config) {
  const raw = readString(config, "listen_port");
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`[WeChat] Invalid listen_port: ${raw}`);
  }
  return port;
}

function readCallbackPath(config) {
  const value = readString(config, "callback_path") ?? DEFAULT_CALLBACK_PATH;
  if (!value.startsWith("/") || value.includes("?") || value.includes("#")) {
    throw new Error("[WeChat] callback_path must start with '/' and contain no query or fragment.");
  }
  return value;
}

function sha1Hex(value) {
  return createHash("sha1").update(value).digest("hex");
}

function safeEqualHex(actual, expected) {
  if (!/^[0-9a-f]{40}$/i.test(actual) || !/^[0-9a-f]{40}$/i.test(expected)) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(actual.toLowerCase(), "ascii"),
    Buffer.from(expected.toLowerCase(), "ascii"),
  );
}

function verifySignature(token, timestamp, nonce, signature) {
  if (!timestamp || !nonce || !signature) return false;
  const expected = sha1Hex([token, timestamp, nonce].sort().join(""));
  return safeEqualHex(signature, expected);
}

function decodeXmlEntities(value) {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function extractXmlValue(xml, field) {
  const matches = [...xml.matchAll(new RegExp(`<${field}>([\\s\\S]*?)</${field}>`, "g"))];
  if (matches.length !== 1) return null;
  const raw = matches[0][1].trim();
  const cdata = raw.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  return decodeXmlEntities(cdata ? cdata[1] : raw);
}

function parseInboundXml(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return null;
  const fromUserName = extractXmlValue(xml, "FromUserName");
  const toUserName = extractXmlValue(xml, "ToUserName");
  const msgType = extractXmlValue(xml, "MsgType");
  const createTimeRaw = extractXmlValue(xml, "CreateTime");
  if (!fromUserName || !toUserName || !msgType || !createTimeRaw) return null;

  const createTime = Number(createTimeRaw);
  if (!Number.isFinite(createTime)) return null;

  return {
    fromUserName,
    toUserName,
    msgType: msgType.toLowerCase(),
    createTime,
    content: extractXmlValue(xml, "Content") ?? "",
    msgId: extractXmlValue(xml, "MsgId"),
  };
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("request body too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeText(res, statusCode, text) {
  const body = Buffer.from(text, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function splitUtf8(text, maxBytes = MAX_WECHAT_TEXT_BYTES) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const chunks = [];
  let current = "";
  let currentBytes = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += character;
    currentBytes += bytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

function buildDedupeKey(message) {
  if (message.msgId) return `msg:${message.msgId}`;
  const digest = createHash("sha256")
    .update(`${message.fromUserName}\n${message.createTime}\n${message.msgType}\n${message.content}`)
    .digest("hex");
  return `fallback:${digest}`;
}

function createDedupeCache() {
  const seen = new Map();
  return {
    hasOrAdd(key) {
      const now = Date.now();
      for (const [candidate, expiresAt] of seen) {
        if (expiresAt <= now) seen.delete(candidate);
      }
      if ((seen.get(key) ?? 0) > now) return true;
      if (seen.size >= DEDUPE_MAX_ENTRIES) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.set(key, now + DEDUPE_TTL_MS);
      return false;
    },
    clear() {
      seen.clear();
    },
  };
}

function parseJsonResponse(text, context) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`[WeChat] ${context} returned invalid JSON.`);
  }
}

function describeApiError(payload, context) {
  const code = typeof payload?.errcode === "number" ? payload.errcode : "unknown";
  const message = typeof payload?.errmsg === "string" ? payload.errmsg : "unknown error";
  return new Error(`[WeChat] ${context} failed (${code}): ${message}`);
}

export const channelPlugin = {
  metadata: {
    id: CHANNEL_ID,
    displayName: "WeChat",
    runtimePackages: [],
    runtimeModules: [],
  },

  createAdapter(account) {
    const config = account.config ?? {};
    const host = readString(config, "listen_host") ?? DEFAULT_HOST;
    const port = readPort(config);
    const callbackPath = readCallbackPath(config);
    const appId = readString(config, "app_id");
    const appSecret = readString(config, "bot_token");
    const verificationToken = readString(config, "auth");

    let server = null;
    let running = false;
    let cachedAccessToken = null;
    let accessTokenExpiresAt = 0;
    let accessTokenPromise = null;
    const dedupe = createDedupeCache();

    function requireConfig() {
      if (!appId) throw new Error("[WeChat] Missing account.config.app_id.");
      if (!appSecret) throw new Error("[WeChat] Missing account.config.bot_token (AppSecret).");
      if (!verificationToken) throw new Error("[WeChat] Missing account.config.auth (verification token).");
    }

    async function requestAccessToken() {
      const url = new URL("https://api.weixin.qq.com/cgi-bin/token");
      url.searchParams.set("grant_type", "client_credential");
      url.searchParams.set("appid", appId);
      url.searchParams.set("secret", appSecret);

      const response = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      const text = await response.text();
      const payload = parseJsonResponse(text, "access token endpoint");
      if (!response.ok || typeof payload.access_token !== "string") {
        throw describeApiError(payload, "access token request");
      }

      const expiresIn = Number(payload.expires_in);
      const safeLifetimeSeconds = Number.isFinite(expiresIn)
        ? Math.max(60, expiresIn - 300)
        : 6900;
      cachedAccessToken = payload.access_token;
      accessTokenExpiresAt = Date.now() + safeLifetimeSeconds * 1000;
      return cachedAccessToken;
    }

    async function getAccessToken() {
      if (cachedAccessToken && accessTokenExpiresAt > Date.now()) {
        return cachedAccessToken;
      }
      if (!accessTokenPromise) {
        accessTokenPromise = requestAccessToken().finally(() => {
          accessTokenPromise = null;
        });
      }
      return accessTokenPromise;
    }

    async function sendTextChunk(chatId, text, canRetry = true) {
      const accessToken = await getAccessToken();
      const url = new URL("https://api.weixin.qq.com/cgi-bin/message/custom/send");
      url.searchParams.set("access_token", accessToken);

      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          touser: chatId,
          msgtype: "text",
          text: { content: text },
        }),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const responseText = await response.text();
      const payload = parseJsonResponse(responseText, "customer service endpoint");
      const errcode = Number(payload.errcode ?? 0);
      if (response.ok && errcode === 0) return;

      if (canRetry && [40001, 40014, 42001].includes(errcode)) {
        cachedAccessToken = null;
        accessTokenExpiresAt = 0;
        await sendTextChunk(chatId, text, false);
        return;
      }
      throw describeApiError(payload, "customer service message");
    }

    async function deliver(chatId, text) {
      requireConfig();
      if (!chatId?.trim()) throw new Error("[WeChat] Missing recipient OpenID.");
      if (!text?.trim()) throw new Error("[WeChat] Cannot send an empty text message.");
      for (const chunk of splitUtf8(text)) {
        await sendTextChunk(chatId, chunk);
      }
      return { messageId: randomUUID() };
    }

    async function handleRequest(req, res) {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (url.pathname !== callbackPath) {
        writeText(res, 404, "not found");
        return;
      }
      if (req.method !== "GET" && req.method !== "POST") {
        res.setHeader("Allow", "GET, POST");
        writeText(res, 405, "method not allowed");
        return;
      }

      const timestamp = url.searchParams.get("timestamp") ?? "";
      const nonce = url.searchParams.get("nonce") ?? "";
      const signature = url.searchParams.get("signature") ?? "";
      if (!verifySignature(verificationToken, timestamp, nonce, signature)) {
        writeText(res, 403, "invalid signature");
        return;
      }

      if (req.method === "GET") {
        const echo = url.searchParams.get("echostr");
        if (!echo) {
          writeText(res, 400, "missing echostr");
          return;
        }
        writeText(res, 200, echo);
        return;
      }

      let xml;
      try {
        xml = await readBody(req, MAX_BODY_BYTES);
      } catch {
        writeText(res, 413, "payload too large");
        return;
      }
      const message = parseInboundXml(xml);
      if (!message) {
        writeText(res, 400, "invalid xml");
        return;
      }

      // WeChat expects a response within five seconds. Acknowledge before the
      // Letta turn runs, then let the gateway deliver the eventual reply via
      // the customer-service message API.
      writeText(res, 200, "success");

      const queryOpenId = url.searchParams.get("openid");
      if (queryOpenId && queryOpenId !== message.fromUserName) return;
      if (message.msgType !== "text" || !message.content.trim()) return;
      if (dedupe.hasOrAdd(buildDedupeKey(message))) return;
      if (!adapter.onMessage) {
        console.error("[WeChat] Inbound text arrived before the gateway registered onMessage.");
        return;
      }

      const inbound = {
        channel: CHANNEL_ID,
        accountId: account.accountId,
        chatId: message.fromUserName,
        senderId: message.fromUserName,
        text: message.content,
        timestamp: message.createTime * 1000,
        messageId: message.msgId ?? undefined,
        chatType: "direct",
        raw: {
          msgType: message.msgType,
          toUserName: message.toUserName,
        },
      };
      void adapter.onMessage(inbound).catch((error) => {
        console.error(
          "[WeChat] Failed to deliver inbound message:",
          error instanceof Error ? error.message : String(error),
        );
      });
    }

    const adapter = {
      id: `${CHANNEL_ID}:${account.accountId}`,
      channelId: CHANNEL_ID,
      accountId: account.accountId,
      name: account.displayName ?? "WeChat",
      onMessage: undefined,

      async start(options) {
        if (running) return;
        requireConfig();
        server = createServer((req, res) => {
          void handleRequest(req, res).catch((error) => {
            console.error(
              "[WeChat] HTTP callback failed:",
              error instanceof Error ? error.message : String(error),
            );
            if (!res.headersSent) writeText(res, 500, "internal error");
            else res.end();
          });
        });
        server.on("clientError", (_error, socket) => {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        });

        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server?.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server?.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, host);
        });
        running = true;
        options?.logger?.(
          `wechat/${account.accountId}: listening on http://${host}:${port}${callbackPath}`,
        );
      },

      async stop() {
        if (!server) {
          running = false;
          return;
        }
        const current = server;
        server = null;
        running = false;
        await new Promise((resolve) => current.close(() => resolve()));
        dedupe.clear();
      },

      isRunning() {
        return running;
      },

      async sendMessage(message) {
        return deliver(message.chatId, message.text);
      },

      async sendDirectReply(chatId, text) {
        await deliver(chatId, text);
      },
    };

    return adapter;
  },

  messageActions: {
    describeMessageTool() {
      return { actions: ["send"] };
    },

    async handleAction({ adapter, request, route, formatText }) {
      if (request.action !== "send") {
        return `Error: Action "${request.action}" is not supported on wechat.`;
      }
      const text = request.message ?? "";
      if (!text.trim()) return "Error: WeChat send requires a message.";
      const formatted = formatText(text);
      const result = await adapter.sendMessage({
        channel: CHANNEL_ID,
        accountId: route.accountId,
        chatId: request.chatId ?? route.chatId,
        text: formatted.text,
        replyToMessageId: request.replyToMessageId,
      });
      return `Message sent to wechat (message_id: ${result.messageId})`;
    },
  },
};

export const __testing = {
  extractXmlValue,
  parseInboundXml,
  splitUtf8,
  verifySignature,
};
