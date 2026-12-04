import { describe, expect, test } from "bun:test";
import type { LocalUserMessage } from "./local-message";
import {
  LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_PROVIDER_STACK,
  LOCAL_TRANSCRIPT_SCHEMA_VERSION,
  type LocalTranscriptManifest,
} from "./local-transcript";
import {
  projectedTranscriptMessages,
  transcriptMessageRow,
} from "./transcript-search";
import {
  transcriptFormat,
  transcriptMessageRows,
} from "./transcript-search-sqlite-rows";

const timestamp = "2026-03-01T10:00:00.000Z";
const message: LocalUserMessage = {
  id: "message-row",
  role: "user",
  content: [{ type: "text", text: "router history" }],
  timestamp: Date.parse(timestamp),
  metadata: { created_at: timestamp },
};
const entry = { type: "message", timestamp, message };
const manifest: LocalTranscriptManifest = {
  schema_version: LOCAL_TRANSCRIPT_SCHEMA_VERSION,
  message_format: LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  provider_stack: LOCAL_TRANSCRIPT_PROVIDER_STACK,
  created_at: timestamp,
};

describe("SQLite row compatibility with streaming transcript search", () => {
  test("declared format takes precedence over row inference", () => {
    expect(transcriptFormat(manifest, [message])).toBe(
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    );
    expect(
      transcriptFormat(
        { ...manifest, message_format: LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT },
        [entry],
      ),
    ).toBe(LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT);
  });

  test("infers wrapped rows after a session header", () => {
    expect(
      transcriptFormat(undefined, [{ type: "session" }, null, entry]),
    ).toBe(LOCAL_TRANSCRIPT_MESSAGE_FORMAT);
  });

  test("can defer inference until a later indexing segment", () => {
    expect(
      transcriptFormat(undefined, [{ type: "session" }, null]),
    ).toBeUndefined();
    expect(transcriptFormat(undefined, [entry])).toBe(
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    );
  });

  test("infers unversioned bare messages without a manifest", () => {
    expect(transcriptFormat(undefined, [{ ignored: true }, message])).toBe(
      LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
    );
  });

  test("invalid rows alone do not establish a bare-message format", () => {
    expect(
      transcriptFormat(undefined, [null, { id: "invalid", role: "system" }]),
    ).toBeUndefined();
  });

  test("keeps physical row positions when headers and malformed rows are skipped", () => {
    const rows = [
      { type: "session" },
      entry,
      null,
      { ...entry, type: "compaction" },
    ];
    const parsed = transcriptMessageRows(rows, LOCAL_TRANSCRIPT_MESSAGE_FORMAT);
    expect(parsed.map((row) => row.sourceIndex)).toEqual([1, 3]);
    const first = transcriptMessageRow(
      rows[1],
      1,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    );
    const last = transcriptMessageRow(
      rows[3],
      3,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    );
    expect(first).toBeDefined();
    expect(last).toBeDefined();
    if (!first || !last) throw new Error("Expected canonical transcript rows");
    expect(parsed).toEqual([first, last]);
  });

  test("keeps bare-message timestamps and duplicate physical records", () => {
    const parsed = transcriptMessageRows(
      [null, message, message],
      LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
    );
    expect(parsed.map((row) => row.sourceIndex)).toEqual([1, 2]);
    expect(parsed.map((row) => row.timestamp)).toEqual([timestamp, timestamp]);
    expect(parsed[0]?.message).toBe(message);
    expect(parsed[1]?.message).toBe(message);
  });

  test("skips unsupported wrapped entry kinds and malformed nested messages", () => {
    expect(
      transcriptMessageRows(
        [{ ...entry, type: "session" }, { ...entry, message: {} }, null],
        LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      ),
    ).toEqual([]);
  });

  test("preserves indexing and hit-readback projection identity", () => {
    const [indexed] = transcriptMessageRows(
      [entry],
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    );
    const [readback] = transcriptMessageRows(
      [JSON.parse(JSON.stringify(entry))],
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    );
    expect(indexed).toBeDefined();
    expect(readback).toBeDefined();
    if (!indexed || !readback)
      throw new Error("Expected parsed transcript rows");
    const scope = {
      agentId: "agent-search",
      conversationId: "conversation-search",
    };
    const projected = projectedTranscriptMessages({ row: indexed, ...scope });
    expect(projectedTranscriptMessages({ row: readback, ...scope })).toEqual(
      projected,
    );
    expect(projected[0]?.id).toBe(message.id);
    expect(projected[0]?.date).toBe(timestamp);
  });
});
