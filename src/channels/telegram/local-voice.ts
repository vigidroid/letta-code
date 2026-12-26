import { readFile } from "node:fs/promises";
import type {
  ChannelMessageAttachment,
  InboundChannelMessage,
} from "@/channels/types";

const failures = new Set([
  "no_speech",
  "overheated",
  "sensor_failed",
  "busy",
  "too_large",
  "too_long",
  "invalid_audio",
  "cancelled",
  "unavailable",
  "worker_failed",
  "recognition_failed",
]);

function label(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/^<\||\|>$/g, "").slice(0, 48);
}

async function recognize(attachment: ChannelMessageAttachment): Promise<void> {
  try {
    const port = Number(process.env.LETTA_TELEGRAM_LOCAL_ASR_PORT);
    if (
      !attachment.localPath ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      throw new Error();
    if ((attachment.sizeBytes ?? 0) > 8 * 1024 * 1024) {
      attachment.transcriptionError = "too_large";
      return;
    }
    const audio = await readFile(attachment.localPath);
    const response = await fetch(`http://127.0.0.1:${port}/transcribe`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "audio/ogg" },
      body: new Uint8Array(audio),
      signal: AbortSignal.timeout(150000),
    });
    const result = (await response.json()) as {
      text?: string;
      error?: string;
      model?: string;
      segments?: {
        start: number;
        end: number;
        lang?: string;
        event?: string;
        emotion?: string;
      }[];
    };
    if (!response.ok || !result.text?.trim()) {
      attachment.transcriptionError =
        result.error && failures.has(result.error)
          ? result.error
          : "recognition_failed";
      return;
    }
    attachment.voiceModel = label(result.model);
    if (Array.isArray(result.segments)) {
      attachment.voiceSegments = result.segments
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end))
        .map((s) => ({
          start: s.start,
          end: s.end,
          language: label(s.lang),
          emotion: label(s.emotion),
          event: label(s.event),
        }));
    }
    attachment.transcription = result.text.trim();
  } catch (error) {
    attachment.transcriptionError =
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : "unavailable";
  }
}

export function createTelegramVoiceDelivery() {
  const pending = new Map<string, Promise<void>>();
  const active = new Set<string>();
  return (msg: InboundChannelMessage, deliver: () => void): void => {
    const voices = msg.attachments?.filter((a) => a.localVoice) ?? [];
    const key = JSON.stringify([msg.accountId, msg.chatId, msg.threadId]);
    const id = msg.messageId && `${key}:${msg.messageId}`;
    const previous = pending.get(key);
    if (!previous && !voices.length) {
      deliver();
      return;
    }
    if (id && active.has(id)) return;
    if (id) active.add(id);
    const task = Promise.resolve(previous)
      .then(async () => {
        for (const voice of voices) await recognize(voice);
        deliver();
      })
      .catch(() => console.error("[Telegram] Local voice delivery failed"))
      .finally(() => {
        if (id) active.delete(id);
        if (pending.get(key) === task) pending.delete(key);
      });
    pending.set(key, task);
  };
}
