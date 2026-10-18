import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Notices tell the model what the SQLite transcript search is doing or what
// went wrong. They state facts only; deciding what to do is left to the user.
// They go to stderr so the JSON results on stdout stay parseable.

export type TranscriptSearchLogEvent = {
  type:
    | "index-out-of-date"
    | "index-damaged"
    | "search-failed"
    | "tokenizer-oversized-input";
  [key: string]: string | number | boolean | undefined;
};

type NoticeSink = (text: string) => void;

const NOTICE_PREFIX = "[transcript-search]";

let noticeSink: NoticeSink | undefined;
let logDirOverride: string | undefined;

export function transcriptSearchLogDir(): string {
  return (
    logDirOverride ?? join(homedir(), ".letta", "logs", "transcript-search")
  );
}

export function transcriptSearchLogPath(): string {
  return join(transcriptSearchLogDir(), "events.jsonl");
}

export function emitTranscriptSearchNotice(text: string): void {
  const line = `${NOTICE_PREFIX} ${text}`;
  if (noticeSink) {
    noticeSink(line);
    return;
  }
  process.stderr.write(`${line}\n`);
}

/** Append one event to the shared log. Never records message text. */
export function logTranscriptSearchEvent(
  event: TranscriptSearchLogEvent,
): void {
  try {
    mkdirSync(transcriptSearchLogDir(), { recursive: true });
    appendFileSync(
      transcriptSearchLogPath(),
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`,
      "utf8",
    );
  } catch (error) {
    // Logging must never break a search; surface the failure instead.
    emitTranscriptSearchNotice(
      `Could not write the transcript search log at ${transcriptSearchLogPath()}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Tests capture notices and keep logs out of the real home directory. */
export function setTranscriptSearchNoticeOutputForTests(options: {
  sink?: NoticeSink;
  logDir?: string;
}): void {
  noticeSink = options.sink;
  logDirOverride = options.logDir;
}
