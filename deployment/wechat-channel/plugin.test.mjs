import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { __testing, channelPlugin } from "./plugin.mjs";

function sign(token, timestamp, nonce) {
  return createHash("sha1")
    .update([token, timestamp, nonce].sort().join(""))
    .digest("hex");
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function account(port) {
  const now = new Date().toISOString();
  return {
    channel: "wechat",
    accountId: "main",
    displayName: "WeChat test",
    enabled: true,
    dmPolicy: "pairing",
    allowedUsers: [],
    createdAt: now,
    updatedAt: now,
    config: {
      app_id: "wx-test",
      bot_token: "app-secret",
      auth: "verify-token",
      listen_host: "127.0.0.1",
      listen_port: String(port),
      callback_path: "/wechat/callback",
    },
  };
}

test("signature verification matches WeChat SHA-1 sorting", () => {
  const signature = sign("verify-token", "1700000000", "nonce");
  assert.equal(
    __testing.verifySignature("verify-token", "1700000000", "nonce", signature),
    true,
  );
  assert.equal(
    __testing.verifySignature("verify-token", "1700000000", "nonce", "0".repeat(40)),
    false,
  );
});

test("XML parser extracts CDATA text", () => {
  const parsed = __testing.parseInboundXml(`
    <xml>
      <ToUserName><![CDATA[gh_123]]></ToUserName>
      <FromUserName><![CDATA[openid-1]]></FromUserName>
      <CreateTime>1700000000</CreateTime>
      <MsgType><![CDATA[text]]></MsgType>
      <Content><![CDATA[你好 & <world>]]></Content>
      <MsgId>123456</MsgId>
    </xml>`);
  assert.deepEqual(parsed, {
    fromUserName: "openid-1",
    toUserName: "gh_123",
    msgType: "text",
    createTime: 1700000000,
    content: "你好 & <world>",
    msgId: "123456",
  });
});

test("XML parser rejects declarations and duplicate required fields", () => {
  assert.equal(
    __testing.parseInboundXml(`<!DOCTYPE xml><xml>
      <ToUserName>a</ToUserName><FromUserName>b</FromUserName>
      <CreateTime>1</CreateTime><MsgType>text</MsgType>
    </xml>`),
    null,
  );
  assert.equal(
    __testing.parseInboundXml(`<xml>
      <ToUserName>a</ToUserName><FromUserName>b</FromUserName><FromUserName>c</FromUserName>
      <CreateTime>1</CreateTime><MsgType>text</MsgType>
    </xml>`),
    null,
  );
});

test("UTF-8 splitting keeps every chunk under the byte limit", () => {
  const chunks = __testing.splitUtf8("你".repeat(1000), 100);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), "你".repeat(1000));
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 100));
});

test("HTTP callback validates GET and dispatches one deduplicated text message", async () => {
  const port = await reservePort();
  const adapter = channelPlugin.createAdapter(account(port));
  const inbound = [];
  adapter.onMessage = async (message) => {
    inbound.push(message);
  };
  await adapter.start();

  try {
    const timestamp = "1700000000";
    const nonce = "nonce";
    const signature = sign("verify-token", timestamp, nonce);
    const query = new URLSearchParams({ timestamp, nonce, signature });
    const base = `http://127.0.0.1:${port}/wechat/callback?${query}`;

    const verification = await fetch(`${base}&echostr=hello`);
    assert.equal(verification.status, 200);
    assert.equal(await verification.text(), "hello");

    const xml = `<xml>
      <ToUserName><![CDATA[gh_123]]></ToUserName>
      <FromUserName><![CDATA[openid-1]]></FromUserName>
      <CreateTime>1700000000</CreateTime>
      <MsgType><![CDATA[text]]></MsgType>
      <Content><![CDATA[hello Letta]]></Content>
      <MsgId>123456</MsgId>
    </xml>`;
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/xml" },
        body: xml,
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "success");
    }

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(inbound.length, 1);
    assert.equal(inbound[0].channel, "wechat");
    assert.equal(inbound[0].chatId, "openid-1");
    assert.equal(inbound[0].text, "hello Letta");
  } finally {
    await adapter.stop();
  }
});

test("outbound customer-service message caches access token", async () => {
  const port = await reservePort();
  const adapter = channelPlugin.createAdapter(account(port));
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.includes("/cgi-bin/token")) {
      return new Response(JSON.stringify({ access_token: "access", expires_in: 7200 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    await adapter.sendMessage({ channel: "wechat", chatId: "openid-1", text: "first" });
    await adapter.sendMessage({ channel: "wechat", chatId: "openid-1", text: "second" });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requests.filter(({ url }) => url.includes("/cgi-bin/token")).length, 1);
  const sends = requests.filter(({ url }) => url.includes("/message/custom/send"));
  assert.equal(sends.length, 2);
  assert.deepEqual(JSON.parse(sends[0].init.body), {
    touser: "openid-1",
    msgtype: "text",
    text: { content: "first" },
  });
});
