import { join } from "node:path";
import type { MessageSearchResponse } from "@letta-ai/letta-client/resources/messages";
import type { StoredMessage } from "./local-types";
import {
  type LocalTranscriptSearchBody,
  type LocalTranscriptSearchOptions,
  matchesPhrase,
  normalizeText,
  type ParsedQuery,
  parseQuery,
  projectedTranscriptMessages,
  toSearchResult,
} from "./transcript-search";
import {
  emitTranscriptSearchNotice,
  logTranscriptSearchEvent,
  transcriptSearchLogPath,
} from "./transcript-search-notice";
import {
  type IndexDatabase,
  isIndexDamageError,
  openDatabase,
  searchIndexPath,
} from "./transcript-search-sqlite-db";
import {
  markSourceOutOfDate,
  type OutOfDateSource,
  prepareSearchIndex,
  TranscriptSearchIndexDamagedError,
  transcriptEntryKey,
  withIndexLock,
} from "./transcript-search-sqlite-index";
import { transcriptMessageRows } from "./transcript-search-sqlite-rows";
import { readLineAt } from "./transcript-search-sqlite-source";
import { searchableMessageText } from "./transcript-search-text";
import {
  normalizeJiebaTokens,
  tokenizeForSearch,
} from "./transcript-search-tokenizer";

/** Candidates fetched per query page while phrase checks filter them. */
const PHRASE_PAGE_SIZE = 200;
/** Same weight the official search gives its own search echoes. */
const SEARCH_ECHO_WEIGHT = 0.1;

export type LocalTranscriptSearchWarmResult = {
  collection: string;
  status: "local-sqlite-ready";
  warmed: true;
  indexed_conversations: number;
};

type CandidateRow = {
  rowid: number;
  source_id: number;
  directory: string;
  conversation_id: string;
  agent_id: string;
  format: string;
  entry_key: string;
  byte_offset: number;
  byte_length: number;
};

type QueryPlan = {
  match: string;
  phrases: string[];
};

const storageQueues = new Map<string, Promise<void>>();

/** Searches in one process run one at a time per storage directory. */
async function serialized<T>(
  storageDir: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = storageQueues.get(storageDir) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  storageQueues.set(storageDir, tail);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (storageQueues.get(storageDir) === tail)
      storageQueues.delete(storageDir);
  }
}

function quoteFts(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

/** Words of a phrase that contain no other word of it (see SPEC §7). */
function minimalWords(tokens: string[]): string[] {
  const unique = [...new Set(tokens)];
  return unique.filter(
    (token) =>
      !unique.some((other) => other !== token && token.includes(other)),
  );
}

async function queryPlan(query: ParsedQuery): Promise<QueryPlan> {
  const values = [...query.phrases, ...query.terms];
  const tokenRows = await tokenizeForSearch(
    values,
    values.map((_value, index) => `query value=${index}`),
  );
  const words = tokenRows.map((tokens) =>
    normalizeJiebaTokens(tokens).split(" ").filter(Boolean),
  );
  const phraseWords = words.slice(0, query.phrases.length);
  const termWords = words.slice(query.phrases.length).flat();
  if (phraseWords.some((tokens) => tokens.length === 0)) {
    return { match: "", phrases: query.phrases };
  }
  // Every phrase word must appear; unquoted words are optional but still
  // count toward the BM25 score, as in the official search.
  const required = [...new Set(phraseWords.flatMap(minimalWords))];
  const optional = [...new Set([...required, ...termWords])];
  if (optional.length === 0) return { match: "", phrases: query.phrases };
  const anyWord = optional.map(quoteFts).join(" OR ");
  const match = required.length
    ? `${required.map(quoteFts).join(" AND ")} AND (${anyWord})`
    : anyWord;
  return { match, phrases: query.phrases };
}

function scopeFilter(body: LocalTranscriptSearchBody): {
  sql: string;
  params: Array<string | number>;
} {
  const filters = ["s.out_of_date_reason IS NULL"];
  const params: Array<string | number> = [];
  if (body.include_hidden !== true) filters.push("s.hidden = 0");
  if (typeof body.agent_id === "string") {
    filters.push("s.agent_id = ?");
    params.push(body.agent_id);
  }
  if (typeof body.conversation_id === "string") {
    filters.push("s.conversation_id = ?");
    params.push(body.conversation_id);
  }
  // Like the official search, an unparsable bound disables date filtering
  // and messages without a date always pass.
  const start =
    typeof body.start_date === "string"
      ? Date.parse(body.start_date)
      : undefined;
  const end =
    typeof body.end_date === "string" ? Date.parse(body.end_date) : undefined;
  const validBounds =
    (start === undefined || Number.isFinite(start)) &&
    (end === undefined || Number.isFinite(end));
  if (validBounds && start !== undefined) {
    filters.push("(d.created_at_ms IS NULL OR d.created_at_ms >= ?)");
    params.push(start);
  }
  if (validBounds && end !== undefined) {
    filters.push("(d.created_at_ms IS NULL OR d.created_at_ms <= ?)");
    params.push(end);
  }
  return { sql: filters.join(" AND "), params };
}

/** The current conversation's newest user line, demoted like the official search. */
function latestCurrentUserRow(
  database: IndexDatabase,
  body: LocalTranscriptSearchBody,
  options: LocalTranscriptSearchOptions,
): number {
  if (
    typeof body.conversation_id === "string" ||
    !options.currentConversationId
  )
    return -1;
  const row = database
    .query<{ rowid: number }, [string]>(
      `SELECT d.rowid FROM docs d JOIN sources s ON s.id = d.source_id
       WHERE s.conversation_id = ? AND d.is_user = 1 AND s.out_of_date_reason IS NULL
       ORDER BY d.created_at_ms DESC, d.rowid DESC LIMIT 1`,
    )
    .get(options.currentConversationId);
  return row?.rowid ?? -1;
}

function candidatePage(
  database: IndexDatabase,
  plan: QueryPlan,
  scope: { sql: string; params: Array<string | number> },
  demotedRow: number,
  limit: number,
  offset: number,
): CandidateRow[] {
  return database
    .query<CandidateRow, Array<string | number>>(
      `SELECT d.rowid, d.source_id, s.directory, s.conversation_id, s.agent_id, s.format,
              d.entry_key, d.byte_offset, d.byte_length
       FROM docs_fts f
       JOIN docs d ON d.rowid = f.rowid
       JOIN sources s ON s.id = d.source_id
       WHERE docs_fts MATCH ? AND ${scope.sql}
       ORDER BY bm25(docs_fts) * CASE
           WHEN d.is_search_command = 1 THEN ${SEARCH_ECHO_WEIGHT}
           WHEN d.tool_call_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM search_calls c
             WHERE c.source_id = d.source_id AND c.tool_call_id = d.tool_call_id
           ) THEN ${SEARCH_ECHO_WEIGHT}
           WHEN d.rowid = ? THEN ${SEARCH_ECHO_WEIGHT}
           ELSE 1 END ASC,
         d.created_at_ms DESC, d.rowid DESC
       LIMIT ? OFFSET ?`,
    )
    .all(plan.match, ...scope.params, demotedRow, limit, offset);
}

type ReadBack =
  | { ok: true; messages: StoredMessage[]; text: string }
  | { ok: false; reason: string };

/** Read one hit from messages.jsonl and project it the official way. */
function readBack(candidate: CandidateRow): ReadBack {
  const messagesPath = join(candidate.directory, "messages.jsonl");
  const where = `the line at byte ${candidate.byte_offset} of messages.jsonl`;
  const text = readLineAt(
    messagesPath,
    candidate.byte_offset,
    candidate.byte_length,
  );
  if (text === undefined) {
    return {
      ok: false,
      reason: `${where} could not be read back (the file is shorter than recorded)`,
    };
  }
  let row: unknown;
  try {
    row = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, reason: `${where} is no longer a complete JSON line` };
  }
  const key = transcriptEntryKey(row, candidate.format, candidate.byte_offset);
  if (key !== candidate.entry_key) {
    return {
      ok: false,
      reason: `${where} now has entry id ${key}, but the index recorded ${candidate.entry_key}`,
    };
  }
  const [messageRow] = transcriptMessageRows([row], candidate.format as never);
  if (!messageRow) {
    return { ok: false, reason: `${where} is no longer a transcript message` };
  }
  const messages = projectedTranscriptMessages({
    row: messageRow,
    agentId: candidate.agent_id,
    conversationId: candidate.conversation_id,
  }).filter((message) => searchableMessageText(message).length > 0);
  return {
    ok: true,
    messages,
    text: messages.map(searchableMessageText).join("\n"),
  };
}

function outOfDateNotice(source: OutOfDateSource, indexPath: string): string {
  return `Conversation ${source.conversationId} (agent ${source.agentId}) is excluded from these results because its transcript search index is out of date: ${source.reason} (detected ${source.detectedAt}). This is abnormal. Transcript: ${join(source.directory, "messages.jsonl")}. Index file: ${indexPath}.`;
}

async function runSearch(
  storageDir: string,
  body: LocalTranscriptSearchBody,
  options: LocalTranscriptSearchOptions,
  query: ParsedQuery,
  limit: number,
): Promise<MessageSearchResponse> {
  const plan = await queryPlan(query);
  if (!plan.match) return [];
  const prepared = await prepareSearchIndex(storageDir);
  const database = await openDatabase(prepared.path);
  const hitsBySource: Array<{ sourceId: number; messages: StoredMessage[] }> =
    [];
  const mismatches = new Map<
    number,
    { candidate: CandidateRow; reason: string }
  >();
  try {
    const scope = scopeFilter(body);
    const demotedRow = latestCurrentUserRow(database, body, options);
    const phrases = plan.phrases.map(normalizeText);
    const pageSize = phrases.length ? PHRASE_PAGE_SIZE : limit;
    let hits = 0;
    for (let offset = 0; hits < limit; offset += pageSize) {
      const page = candidatePage(
        database,
        plan,
        scope,
        demotedRow,
        pageSize,
        offset,
      );
      for (const candidate of page) {
        if (hits >= limit) break;
        if (mismatches.has(candidate.source_id)) continue;
        const line = readBack(candidate);
        if (!line.ok) {
          mismatches.set(candidate.source_id, {
            candidate,
            reason: line.reason,
          });
          continue;
        }
        if (phrases.length) {
          const normalized = normalizeText(line.text);
          if (!phrases.every((phrase) => matchesPhrase(normalized, phrase)))
            continue;
        }
        if (line.messages.length === 0) continue;
        hits += 1;
        hitsBySource.push({
          sourceId: candidate.source_id,
          messages: line.messages,
        });
      }
      if (page.length < pageSize) break;
    }
  } finally {
    database.close();
  }
  // A failed read-back means the conversation's index no longer matches its
  // transcript, so none of its hits are returned, including verified ones.
  const results: MessageSearchResponse = hitsBySource
    .filter((hit) => !mismatches.has(hit.sourceId))
    .flatMap((hit) => hit.messages.map((message) => toSearchResult(message)));
  let outOfDate = prepared.outOfDate;
  if (mismatches.size > 0) {
    outOfDate = await withIndexLock(storageDir, async () => {
      const writable = await openDatabase(prepared.path);
      try {
        for (const { candidate, reason } of mismatches.values()) {
          markSourceOutOfDate(
            writable,
            {
              id: candidate.source_id,
              directory: candidate.directory,
              conversation_id: candidate.conversation_id,
              agent_id: candidate.agent_id,
            },
            reason,
          );
        }
      } finally {
        writable.close();
      }
      const detectedAt = new Date().toISOString();
      return [
        ...prepared.outOfDate,
        ...[...mismatches.values()].map(({ candidate, reason }) => ({
          directory: candidate.directory,
          conversationId: candidate.conversation_id,
          agentId: candidate.agent_id,
          reason,
          detectedAt,
        })),
      ];
    });
  }
  for (const source of outOfDate) {
    emitTranscriptSearchNotice(outOfDateNotice(source, prepared.path));
  }
  return results;
}

function abnormalFailure(storageDir: string, error: unknown): Error {
  const indexPath = searchIndexPath(storageDir);
  const detail = error instanceof Error ? error.message : String(error);
  const damaged =
    error instanceof TranscriptSearchIndexDamagedError ||
    isIndexDamageError(error);
  logTranscriptSearchEvent({
    type: damaged ? "index-damaged" : "search-failed",
    index_path: indexPath,
    error: detail.slice(0, 2_000),
  });
  const what = damaged
    ? `the transcript search index file appears to be damaged (${detail})`
    : `the SQLite transcript search failed (${detail})`;
  return new Error(
    `Transcript search failed: ${what}. This is abnormal. No results were returned. Index file: ${indexPath}. Log: ${transcriptSearchLogPath()}.`,
    { cause: error },
  );
}

export async function searchLocalTranscriptMessagesSqlite(
  storageDir: string,
  body: LocalTranscriptSearchBody,
  options: LocalTranscriptSearchOptions = {},
): Promise<MessageSearchResponse> {
  if (body.search_mode === "vector" || body.search_mode === "hybrid") {
    throw new Error(
      `Local backend does not support "${body.search_mode}" message search. Use "fts".`,
    );
  }
  const queryText = typeof body.query === "string" ? body.query.trim() : "";
  if (!queryText) return [];
  const query = parseQuery(queryText);
  if (query.terms.length === 0 && query.phrases.length === 0) return [];
  const limit = typeof body.limit === "number" ? Math.max(0, body.limit) : 100;
  if (limit === 0) return [];
  if (body.conversation_id === "default" && typeof body.agent_id !== "string") {
    return [];
  }
  return serialized(storageDir, async () => {
    try {
      return await runSearch(storageDir, body, options, query, limit);
    } catch (error) {
      throw abnormalFailure(storageDir, error);
    }
  });
}

export async function warmLocalTranscriptSqliteSearchIndex(
  storageDir: string,
  collection = "messages",
): Promise<LocalTranscriptSearchWarmResult> {
  return serialized(storageDir, async () => {
    try {
      const prepared = await prepareSearchIndex(storageDir);
      return {
        collection,
        status: "local-sqlite-ready",
        warmed: true,
        indexed_conversations: prepared.indexedConversations,
      };
    } catch (error) {
      throw abnormalFailure(storageDir, error);
    }
  });
}
