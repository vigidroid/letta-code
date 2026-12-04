import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { LocalTranscriptManifest } from "./local-transcript";
import {
  conversationSearchRecord,
  type LocalConversationSearchRecord,
} from "./transcript-search";

const BOUNDARY_BYTES = 128;
const READ_STEP_BYTES = 1024 * 1024;

export type SourceState = {
  directory: string;
  conversation: LocalConversationSearchRecord;
  hidden: boolean;
  messagesPath: string;
  format?: string;
  /** Identity of the transcript: conversation, agent and message format. */
  identityHash: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

export type TranscriptLine = {
  /** Byte position of the first byte of the line. */
  offset: number;
  /** Byte length of the line, without the trailing newline. */
  length: number;
  text: string;
};

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sourceState(directory: string): SourceState | undefined {
  const conversationPath = join(directory, "conversation.json");
  const manifestPath = join(directory, "manifest.json");
  const messagesPath = join(directory, "messages.jsonl");
  try {
    const conversation = conversationSearchRecord(
      JSON.parse(readFileSync(conversationPath, "utf8")) as unknown,
    );
    if (!conversation) return undefined;
    const manifest = existsSync(manifestPath)
      ? (JSON.parse(
          readFileSync(manifestPath, "utf8"),
        ) as LocalTranscriptManifest)
      : undefined;
    const stat = statSync(messagesPath);
    const format =
      typeof manifest?.message_format === "string"
        ? manifest.message_format
        : undefined;
    return {
      directory,
      conversation,
      hidden: conversation.hidden === true,
      messagesPath,
      format,
      identityHash: hashText(
        JSON.stringify({
          id: conversation.id,
          agent_id: conversation.agent_id,
          message_format: format ?? null,
        }),
      ),
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  } catch {
    return undefined;
  }
}

/** The bytes just before `offset`, used to notice rewritten history. */
export function boundaryGuard(path: string, offset: number): string {
  if (offset <= 0) return "";
  const start = Math.max(0, offset - BOUNDARY_BYTES);
  const buffer = Buffer.alloc(offset - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("base64");
}

/**
 * Read complete lines starting at `start`, stopping after roughly `maxBytes`.
 * A line is never split: reading continues to its newline even when one line
 * is larger than `maxBytes`. A trailing line without a newline is left unread
 * because the writer may still be appending it.
 */
export function readCompleteLines(
  path: string,
  start: number,
  maxBytes: number,
): { lines: TranscriptLine[]; nextOffset: number; bytesRead: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const chunks: Buffer[] = [];
    let position = start;
    let lastNewline = -1;
    // The segment ends at the first newline at or past maxBytes.
    let cut = -1;
    let total = 0;
    while (position < size && cut < 0) {
      const length = Math.min(READ_STEP_BYTES, size - position);
      const chunk = Buffer.alloc(length);
      const read = readSync(fd, chunk, 0, length, position);
      if (read <= 0) break;
      const filled = chunk.subarray(0, read);
      const from = Math.max(0, maxBytes - 1 - total);
      if (from < read) {
        const newline = filled.indexOf(0x0a, from);
        if (newline >= 0) cut = total + newline;
      }
      const newline = filled.lastIndexOf(0x0a);
      if (newline >= 0) lastNewline = total + newline;
      chunks.push(filled);
      total += read;
      position += read;
    }
    const end = cut >= 0 ? cut : lastNewline;
    if (end < 0) return { lines: [], nextOffset: start, bytesRead: total };
    const buffer = Buffer.concat(chunks, total).subarray(0, end + 1);
    const lines: TranscriptLine[] = [];
    let lineStart = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      const line = buffer.subarray(lineStart, index);
      const text = line.toString("utf8");
      if (text.trim()) {
        lines.push({ offset: start + lineStart, length: line.length, text });
      }
      lineStart = index + 1;
    }
    return { lines, nextOffset: start + buffer.length, bytesRead: total };
  } finally {
    closeSync(fd);
  }
}

/** Read one line by its recorded position; undefined when it is gone. */
export function readLineAt(
  path: string,
  offset: number,
  length: number,
): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    if (offset + length > fstatSync(fd).size) return undefined;
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, offset);
    return read === length ? buffer.toString("utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}
