import { existsSync, mkdirSync } from "node:fs";
import { tryAcquireFileLock } from "@/utils/file-lock";
import { LOCAL_TRANSCRIPT_MESSAGE_FORMAT } from "./local-transcript";
import {
  conversationDirectories,
  projectedTranscriptMessages,
} from "./transcript-search";
import {
  emitTranscriptSearchNotice,
  logTranscriptSearchEvent,
} from "./transcript-search-notice";
import {
  createSchema,
  currentFormatDescription,
  describeFormat,
  type IndexDatabase,
  indexFileExists,
  isCurrentFormat,
  isIndexDamageError,
  isKnownIndexFormat,
  openDatabase,
  readMetadata,
  removeIndexFiles,
  searchIndexDir,
  searchIndexLockPath,
  searchIndexPath,
  withBusyRetry,
  writeMetadata,
} from "./transcript-search-sqlite-db";
import {
  transcriptFormat,
  transcriptMessageRows,
} from "./transcript-search-sqlite-rows";
import {
  boundaryGuard,
  readCompleteLines,
  type SourceState,
  sourceState,
  type TranscriptLine,
} from "./transcript-search-sqlite-source";
import {
  searchableMessageText,
  searchCommandToolCallId,
  toolReturnCallId,
} from "./transcript-search-text";
import {
  normalizeJiebaTokens,
  tokenizeForSearch,
} from "./transcript-search-tokenizer";

/** Bytes of transcript indexed per transaction, so progress survives a kill. */
const SEGMENT_BYTES = 4 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 5_000;
const LOCK_WAIT_MS = 30 * 60_000;
const INFERRED_FORMAT = "inferred";

let segmentBytes = SEGMENT_BYTES;

/** Tests use small segments to exercise resumable builds with tiny fixtures. */
export function setTranscriptSearchIndexSegmentBytesForTests(
  bytes?: number,
): void {
  segmentBytes = bytes ?? SEGMENT_BYTES;
}

export type StoredSource = {
  id: number;
  directory: string;
  conversation_id: string;
  agent_id: string;
  hidden: number;
  format: string;
  identity_hash: string;
  dev: number;
  ino: number;
  safe_offset: number;
  file_size: number;
  mtime_ms: number;
  ctime_ms: number;
  boundary_guard: string;
  out_of_date_reason: string | null;
  out_of_date_at: string | null;
};

export type OutOfDateSource = {
  directory: string;
  conversationId: string;
  agentId: string;
  reason: string;
  detectedAt: string;
};

export type PreparedIndex = {
  path: string;
  outOfDate: OutOfDateSource[];
  indexedConversations: number;
};

/** Thrown when the index file is damaged; the caller reports it as abnormal. */
export class TranscriptSearchIndexDamagedError extends Error {}

type UpdateMode = "first-build" | "resume-build" | "format-upgrade" | "update";

export type IndexIoStats = {
  bytesIndexed: number;
  segmentsCommitted: number;
};

const ioStats: IndexIoStats = { bytesIndexed: 0, segmentsCommitted: 0 };

export function getTranscriptSearchIndexIoStats(): IndexIoStats {
  return { ...ioStats };
}

export function resetTranscriptSearchIndexIoStats(): void {
  ioStats.bytesIndexed = 0;
  ioStats.segmentsCommitted = 0;
}

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function seconds(milliseconds: number): string {
  return (milliseconds / 1000).toFixed(1);
}

/** Reports long-running index work so the model knows why it is waiting. */
class ProgressReporter {
  private readonly startedAt = Date.now();
  private lastReportAt = 0;
  private announced = false;
  private doneBytes = 0;
  private doneSources = 0;

  constructor(
    private readonly mode: UpdateMode,
    private readonly previousFormat: string | undefined,
    private readonly sourceCount: number,
    private readonly totalBytes: number,
  ) {}

  start(): void {
    if (this.mode === "update" || this.totalBytes === 0) return;
    const size = `${this.sourceCount} conversations, ${megabytes(this.totalBytes)} MB of transcripts to index`;
    const tail =
      "Search results are returned when it finishes; progress is reported below.";
    if (this.mode === "first-build") {
      this.announce(
        `Building the transcript search index for the first time. This is normal. ${size}. ${tail}`,
      );
    } else if (this.mode === "resume-build") {
      this.announce(
        `Continuing the first build of the transcript search index, which an earlier search started but did not finish. This is normal. ${size}. ${tail}`,
      );
    } else {
      this.announce(
        `The transcript search index format changed from ${this.previousFormat ?? "an older format"} to ${currentFormatDescription()}, so the index is being rebuilt. This is normal after an upgrade. ${size}. ${tail}`,
      );
    }
  }

  addBytes(bytes: number): void {
    this.doneBytes += bytes;
    this.tick();
  }

  finishSource(): void {
    this.doneSources += 1;
    this.tick();
  }

  finish(): void {
    if (!this.announced) return;
    emitTranscriptSearchNotice(
      `The transcript search index is up to date (indexing took ${seconds(Date.now() - this.startedAt)}s).`,
    );
  }

  private announce(text: string): void {
    this.announced = true;
    this.lastReportAt = Date.now();
    emitTranscriptSearchNotice(text);
  }

  private tick(): void {
    const now = Date.now();
    if (!this.announced) {
      if (now - this.startedAt < PROGRESS_INTERVAL_MS) return;
      this.announce(
        `Indexing new transcript content before searching. This is normal. ${megabytes(this.totalBytes)} MB to index; search results are returned when it finishes.`,
      );
    }
    if (now - this.lastReportAt < PROGRESS_INTERVAL_MS) return;
    this.lastReportAt = now;
    emitTranscriptSearchNotice(
      `Indexing progress: ${this.doneSources}/${this.sourceCount} conversations, ${megabytes(this.doneBytes)}/${megabytes(this.totalBytes)} MB, ${seconds(now - this.startedAt)}s elapsed.`,
    );
  }
}

/** Serialize index writers across processes; tell the model when it waits. */
export async function withIndexLock<T>(
  storageDir: string,
  task: () => Promise<T>,
): Promise<T> {
  mkdirSync(searchIndexDir(storageDir), { recursive: true });
  const lockPath = searchIndexLockPath(storageDir);
  const options = { retryMs: 100, reapOnlyDeadOwner: true };
  let release = await tryAcquireFileLock(lockPath, {
    ...options,
    timeoutMs: 0,
  });
  if (!release) {
    emitTranscriptSearchNotice(
      "Another process is updating the transcript search index; waiting for it to finish before searching.",
    );
    release = await tryAcquireFileLock(lockPath, {
      ...options,
      timeoutMs: LOCK_WAIT_MS,
    });
    if (!release) {
      throw new Error(
        `Timed out after ${LOCK_WAIT_MS / 60_000} minutes waiting for the transcript search index lock at ${lockPath}.`,
      );
    }
  }
  try {
    return await task();
  } finally {
    await release();
  }
}

/** The identity of one transcript line; also used to verify read-back. */
export function transcriptEntryKey(
  row: unknown,
  format: string,
  offset: number,
): string {
  if (
    format === LOCAL_TRANSCRIPT_MESSAGE_FORMAT &&
    typeof row === "object" &&
    row !== null &&
    typeof (row as { id?: unknown }).id === "string"
  ) {
    return (row as { id: string }).id;
  }
  return `@${offset}`;
}

async function openForUpdate(path: string): Promise<{
  database: IndexDatabase;
  mode: UpdateMode;
  previousFormat?: string;
}> {
  if (!indexFileExists(path)) {
    const database = await openDatabase(path);
    createSchema(database);
    return { database, mode: "first-build" };
  }
  let database: IndexDatabase | undefined;
  try {
    const opened = await openDatabase(path);
    database = opened;
    const metadata = withBusyRetry(() => readMetadata(opened));
    if (isCurrentFormat(metadata)) {
      return {
        database,
        mode:
          metadata.get("build_complete") === "1" ? "update" : "resume-build",
      };
    }
    if (!isKnownIndexFormat(metadata)) {
      throw new TranscriptSearchIndexDamagedError(
        "the file's metadata does not identify it as a transcript search index",
      );
    }
    database.close();
    database = undefined;
    removeIndexFiles(path);
    const rebuilt = await openDatabase(path);
    createSchema(rebuilt);
    return {
      database: rebuilt,
      mode: "format-upgrade",
      previousFormat: describeFormat(metadata),
    };
  } catch (error) {
    try {
      database?.close();
    } catch {}
    if (error instanceof TranscriptSearchIndexDamagedError) throw error;
    if (isIndexDamageError(error) || /no such table/i.test(String(error))) {
      throw new TranscriptSearchIndexDamagedError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
    throw error;
  }
}

function storedSources(database: IndexDatabase): StoredSource[] {
  return database.query<StoredSource, []>("SELECT * FROM sources").all();
}

export function markSourceOutOfDate(
  database: IndexDatabase,
  source: Pick<
    StoredSource,
    "id" | "directory" | "conversation_id" | "agent_id"
  >,
  reason: string,
): void {
  withBusyRetry(() =>
    database
      .query(
        "UPDATE sources SET out_of_date_reason=?, out_of_date_at=? WHERE id=? AND out_of_date_reason IS NULL",
      )
      .run(reason, new Date().toISOString(), source.id),
  );
  logTranscriptSearchEvent({
    type: "index-out-of-date",
    conversation_id: source.conversation_id,
    agent_id: source.agent_id,
    directory: source.directory,
    reason,
  });
}

function removeSource(database: IndexDatabase, sourceId: number): void {
  withBusyRetry(() =>
    database.transaction(() => {
      database
        .query(
          "DELETE FROM docs_fts WHERE rowid IN (SELECT rowid FROM docs WHERE source_id=?)",
        )
        .run(sourceId);
      database.query("DELETE FROM docs WHERE source_id=?").run(sourceId);
      database
        .query("DELETE FROM search_calls WHERE source_id=?")
        .run(sourceId);
      database.query("DELETE FROM sources WHERE id=?").run(sourceId);
    })(),
  );
}

function insertSource(
  database: IndexDatabase,
  state: SourceState,
): StoredSource {
  withBusyRetry(() =>
    database
      .query(
        `INSERT INTO sources(directory,conversation_id,agent_id,hidden,format,identity_hash,
           dev,ino,safe_offset,file_size,mtime_ms,ctime_ms,boundary_guard)
         VALUES(?,?,?,?,?,?,?,?,0,0,0,0,'')`,
      )
      .run(
        state.directory,
        state.conversation.id,
        state.conversation.agent_id,
        state.hidden ? 1 : 0,
        state.format ?? INFERRED_FORMAT,
        state.identityHash,
        state.dev,
        state.ino,
      ),
  );
  const inserted = database
    .query<StoredSource, [string]>("SELECT * FROM sources WHERE directory=?")
    .get(state.directory);
  if (!inserted) {
    throw new Error(`The index row for ${state.directory} was not written.`);
  }
  return inserted;
}

function rewriteReason(
  state: SourceState,
  previous: StoredSource,
): string | undefined {
  if (previous.identity_hash !== state.identityHash) {
    return "the conversation's identity or message format recorded in conversation.json/manifest.json changed";
  }
  if (previous.dev !== state.dev || previous.ino !== state.ino) {
    return "messages.jsonl was replaced by a different file";
  }
  if (state.size < previous.safe_offset) {
    return `messages.jsonl shrank below the indexed position (${previous.safe_offset} bytes were indexed, the file now has ${state.size} bytes)`;
  }
  if (
    boundaryGuard(state.messagesPath, previous.safe_offset) !==
    previous.boundary_guard
  ) {
    return `the content of messages.jsonl before the indexed position (byte ${previous.safe_offset}) changed`;
  }
  return undefined;
}

type PreparedDoc = {
  key: string;
  line: TranscriptLine;
  text: string;
  createdAtMs: number | null;
  isUser: boolean;
  searchCallIds: string[];
  toolCallId?: string;
};

function prepareDocs(
  parsed: Array<{ line: TranscriptLine; row: unknown }>,
  format: string,
  state: SourceState,
): PreparedDoc[] {
  const docs: PreparedDoc[] = [];
  for (const { line, row } of parsed) {
    const [messageRow] = transcriptMessageRows([row], format as never);
    if (!messageRow) continue;
    const pieces = projectedTranscriptMessages({
      row: messageRow,
      agentId: state.conversation.agent_id,
      conversationId: state.conversation.id,
    });
    const text = pieces.map(searchableMessageText).filter(Boolean).join("\n");
    if (!text || !pieces[0]) continue;
    const createdAtMs = Date.parse(pieces[0].date);
    docs.push({
      key: transcriptEntryKey(row, format, line.offset),
      line,
      text,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
      isUser: pieces[0].message_type === "user_message",
      searchCallIds: pieces
        .map(searchCommandToolCallId)
        .filter((id): id is string => typeof id === "string"),
      toolCallId: pieces.map(toolReturnCallId).find(Boolean),
    });
  }
  return docs;
}

function writeSegment(
  database: IndexDatabase,
  sourceId: number,
  state: SourceState,
  format: string,
  docs: PreparedDoc[],
  tokens: string[],
  nextOffset: number,
): void {
  withBusyRetry(() =>
    database.transaction(() => {
      const insertDoc = database.query(
        `INSERT INTO docs(source_id,entry_key,byte_offset,byte_length,created_at_ms,
           is_user,is_search_command,tool_call_id) VALUES(?,?,?,?,?,?,?,?)`,
      );
      const insertTokens = database.query(
        "INSERT INTO docs_fts(rowid,tokens) VALUES(last_insert_rowid(),?)",
      );
      const insertCall = database.query(
        "INSERT OR IGNORE INTO search_calls(source_id,tool_call_id) VALUES(?,?)",
      );
      docs.forEach((doc, index) => {
        for (const id of doc.searchCallIds) insertCall.run(sourceId, id);
        if (!tokens[index]) return;
        insertDoc.run(
          sourceId,
          doc.key,
          doc.line.offset,
          doc.line.length,
          doc.createdAtMs,
          doc.isUser ? 1 : 0,
          doc.searchCallIds.length > 0 ? 1 : 0,
          doc.toolCallId ?? null,
        );
        insertTokens.run(tokens[index]);
      });
      database
        .query(
          `UPDATE sources SET format=?, safe_offset=?, file_size=?, mtime_ms=?, ctime_ms=?,
             boundary_guard=? WHERE id=?`,
        )
        .run(
          format,
          nextOffset,
          state.size,
          state.mtimeMs,
          state.ctimeMs,
          boundaryGuard(state.messagesPath, nextOffset),
          sourceId,
        );
    })(),
  );
}

/** Index complete lines from `start` to the end, one committed segment at a time. */
async function indexTail(
  database: IndexDatabase,
  source: StoredSource,
  state: SourceState,
  progress: ProgressReporter,
): Promise<void> {
  let position = source.safe_offset;
  let format = source.format;
  while (position < state.size) {
    const read = readCompleteLines(state.messagesPath, position, segmentBytes);
    if (read.nextOffset === position) return;
    const parsed: Array<{ line: TranscriptLine; row: unknown }> = [];
    for (const line of read.lines) {
      try {
        parsed.push({ line, row: JSON.parse(line.text) as unknown });
      } catch {
        markSourceOutOfDate(
          database,
          source,
          `the line of messages.jsonl at byte ${line.offset} is not valid JSON`,
        );
        return;
      }
    }
    if (format === INFERRED_FORMAT) {
      format =
        transcriptFormat(
          undefined,
          parsed.map((item) => item.row),
        ) ?? format;
    }
    if (format === INFERRED_FORMAT) {
      const hasData = parsed.some(
        ({ row }) =>
          !(
            typeof row === "object" &&
            row !== null &&
            (row as { type?: unknown }).type === "session"
          ),
      );
      if (hasData) {
        markSourceOutOfDate(
          database,
          source,
          "the transcript format of messages.jsonl is not recognized",
        );
        return;
      }
    }
    const docs = prepareDocs(parsed, format, state);
    const tokenRows = await tokenizeForSearch(
      docs.map((doc) => doc.text),
      docs.map((doc) => `${state.messagesPath} byte=${doc.line.offset}`),
    );
    const tokens = tokenRows.map((row) => normalizeJiebaTokens(row));
    try {
      writeSegment(
        database,
        source.id,
        state,
        format,
        docs,
        tokens,
        read.nextOffset,
      );
    } catch (error) {
      if (!/UNIQUE constraint failed/i.test(String(error))) throw error;
      markSourceOutOfDate(
        database,
        source,
        "two lines of messages.jsonl share the same entry id, so they cannot be told apart",
      );
      return;
    }
    ioStats.bytesIndexed += read.nextOffset - position;
    ioStats.segmentsCommitted += 1;
    progress.addBytes(read.nextOffset - position);
    position = read.nextOffset;
  }
}

async function updateSource(
  database: IndexDatabase,
  state: SourceState,
  previous: StoredSource | undefined,
  progress: ProgressReporter,
): Promise<void> {
  if (!previous) {
    await indexTail(database, insertSource(database, state), state, progress);
    return;
  }
  if (previous.hidden !== (state.hidden ? 1 : 0)) {
    withBusyRetry(() =>
      database
        .query("UPDATE sources SET hidden=? WHERE id=?")
        .run(state.hidden ? 1 : 0, previous.id),
    );
  }
  if (previous.out_of_date_reason) return;
  const statUnchanged =
    state.size === previous.file_size &&
    state.mtimeMs === previous.mtime_ms &&
    state.ctimeMs === previous.ctime_ms;
  if (statUnchanged && previous.safe_offset >= state.size) return;
  if (!statUnchanged) {
    const reason = rewriteReason(state, previous);
    if (reason) {
      markSourceOutOfDate(database, previous, reason);
      return;
    }
  }
  await indexTail(database, previous, state, progress);
}

function pendingBytes(
  state: SourceState,
  previous: StoredSource | undefined,
): number {
  if (!previous) return state.size;
  if (previous.out_of_date_reason) return 0;
  return Math.max(0, state.size - previous.safe_offset);
}

function outOfDateSources(database: IndexDatabase): OutOfDateSource[] {
  return database
    .query<StoredSource, []>(
      "SELECT * FROM sources WHERE out_of_date_reason IS NOT NULL ORDER BY directory",
    )
    .all()
    .map((source) => ({
      directory: source.directory,
      conversationId: source.conversation_id,
      agentId: source.agent_id,
      reason: source.out_of_date_reason ?? "",
      detectedAt: source.out_of_date_at ?? "",
    }));
}

async function catchUp(
  database: IndexDatabase,
  storageDir: string,
  mode: UpdateMode,
  previousFormat: string | undefined,
): Promise<{ outOfDate: OutOfDateSource[]; indexedConversations: number }> {
  const directories = conversationDirectories(storageDir);
  const present = new Set(directories);
  const stored = new Map(
    storedSources(database).map((source) => [source.directory, source]),
  );
  for (const source of stored.values()) {
    if (!present.has(source.directory) && !existsSync(source.directory)) {
      removeSource(database, source.id);
      stored.delete(source.directory);
    }
  }
  const work = directories
    .map((directory) => sourceState(directory))
    .filter((state): state is SourceState => state !== undefined)
    .map((state) => ({ state, previous: stored.get(state.directory) }));
  const pending = work.filter(
    ({ state, previous }) => pendingBytes(state, previous) > 0,
  );
  const progress = new ProgressReporter(
    mode,
    previousFormat,
    pending.length,
    pending.reduce(
      (sum, { state, previous }) => sum + pendingBytes(state, previous),
      0,
    ),
  );
  progress.start();
  for (const { state, previous } of work) {
    await updateSource(database, state, previous, progress);
    if (pendingBytes(state, previous) > 0) progress.finishSource();
  }
  if (mode !== "update") {
    withBusyRetry(() => writeMetadata(database, "build_complete", "1"));
  }
  progress.finish();
  return {
    outOfDate: outOfDateSources(database),
    indexedConversations: work.length,
  };
}

/**
 * Bring the index up to date with every transcript before a search. A first
 * build or format upgrade runs here as well and is resumable: each segment is
 * committed, so a process killed mid-build loses at most one segment.
 */
export async function prepareSearchIndex(
  storageDir: string,
): Promise<PreparedIndex> {
  return withIndexLock(storageDir, async () => {
    const path = searchIndexPath(storageDir);
    const { database, mode, previousFormat } = await openForUpdate(path);
    try {
      const result = await catchUp(database, storageDir, mode, previousFormat);
      return { path, ...result };
    } catch (error) {
      if (isIndexDamageError(error)) {
        throw new TranscriptSearchIndexDamagedError(
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      }
      throw error;
    } finally {
      database.close();
    }
  });
}
