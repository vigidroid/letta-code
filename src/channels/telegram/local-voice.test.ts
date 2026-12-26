import { expect, test } from "bun:test";
import type { InboundChannelMessage } from "@/channels/types";
import { buildChannelNotificationXml } from "@/channels/xml";
import { createTelegramVoiceDelivery } from "./local-voice";

function message(): InboundChannelMessage {
  return {
    channel: "telegram",
    chatId: "1",
    senderId: "2",
    timestamp: 0,
    text: "",
    messageId: "3",
    attachments: [
      { kind: "audio", localVoice: true, localPath: import.meta.path },
    ],
  };
}

test("local voice delivers once in order and escapes recognition without changing the command text", async () => {
  const original = globalThis.fetch;
  const before = process.env.LETTA_TELEGRAM_LOCAL_ASR_PORT;
  try {
    process.env.LETTA_TELEGRAM_LOCAL_ASR_PORT = "18761";
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({
        text: "/stop <voice>",
        model: "test",
        segments: [
          {
            start: 0,
            end: 2,
            lang: "<|zh|>",
            emotion: "NEUTRAL",
            event: "Speech",
          },
        ],
      });
    }) as typeof fetch;
    const queue = createTelegramVoiceDelivery();
    const msg = message();
    const seen: string[] = [];
    await new Promise<void>((done) => {
      queue(msg, () => seen.push("voice"));
      queue(msg, () => seen.push("duplicate"));
      queue({ ...msg, messageId: "4", attachments: [] }, () => {
        seen.push("next");
        done();
      });
      expect(seen).toEqual([]);
    });
    expect(calls).toEqual(["http://127.0.0.1:18761/transcribe"]);
    expect(seen).toEqual(["voice", "next"]);
    expect(msg.text).toBe("");
    const xml = buildChannelNotificationXml(msg);
    expect(xml).toContain('source="voice"');
    expect(xml).toContain('"language":"zh"');
    expect(xml).toContain(
      "<attempted_transcription>/stop &lt;voice&gt;</attempted_transcription>",
    );
    globalThis.fetch = (async () =>
      Response.json(
        { error: "overheated" },
        { status: 503 },
      )) as unknown as typeof fetch;
    const failure = message();
    failure.messageId = "5";
    await new Promise<void>((done) => queue(failure, done));
    expect(buildChannelNotificationXml(failure)).toContain(
      "<attempted_transcription_error>overheated</attempted_transcription_error>",
    );
  } finally {
    globalThis.fetch = original;
    if (before === undefined) delete process.env.LETTA_TELEGRAM_LOCAL_ASR_PORT;
    else process.env.LETTA_TELEGRAM_LOCAL_ASR_PORT = before;
  }
});
