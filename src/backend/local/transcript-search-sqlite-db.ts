import type { Database as BunDatabase } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

// The SQLite file is a locator, not a copy of the transcripts: it stores where
// each transcript line lives plus the jieba words FTS5 needs for BM25. Message
// text is always read back from messages.jsonl.

export const SEARCH_INDEX_FORMAT = "letta-transcript-search-sqlite";
export const SEARCH_INDEX_SCHEMA_VERSION = 2;
export const SEARCH_INDEX_TOKENIZER =
  "jieba-0.42.1-cut-for-search-hmm-unicode61";
const SEARCH_INDEX_DIR = "search-index";
const SEARCH_INDEX_FILE = "messages.sqlite";

export type IndexDatabase = BunDatabase;

export function searchIndexDir(storageDir: string): string {
  return join(storageDir, SEARCH_INDEX_DIR);
}

export function searchIndexPath(storageDir: string): string {
  return join(searchIndexDir(storageDir), SEARCH_INDEX_FILE);
}

export function searchIndexLockPath(storageDir: string): string {
  return join(searchIndexDir(storageDir), `${SEARCH_INDEX_FILE}.lock`);
}

function nodeDatabaseAdapter(nodeDatabase: {
  exec(sql: string): unknown;
  prepare(sql: string): unknown;
  close(): void;
}): BunDatabase {
  return {
    exec: (sql: string) => nodeDatabase.exec(sql),
    query: (sql: string) => nodeDatabase.prepare(sql),
    transaction:
      <T extends unknown[], R>(callback: (...args: T) => R) =>
      (...args: T): R => {
        nodeDatabase.exec("BEGIN IMMEDIATE");
        try {
          const result = callback(...args);
          nodeDatabase.exec("COMMIT");
          return result;
        } catch (error) {
          nodeDatabase.exec("ROLLBACK");
          throw error;
        }
      },
    close: () => nodeDatabase.close(),
  } as unknown as BunDatabase;
}

/** Bun runs the source in development; the published bundle runs on Node. */
export async function openDatabase(path: string): Promise<IndexDatabase> {
  const dynamicImport = (specifier: string) => import(specifier);
  let database: IndexDatabase;
  if (typeof process.versions.bun === "string") {
    const sqlite = (await dynamicImport(
      "bun:sqlite",
    )) as typeof import("bun:sqlite");
    database = new sqlite.Database(path, { create: true, readwrite: true });
  } else {
    const sqlite = await dynamicImport("node:sqlite");
    database = nodeDatabaseAdapter(new sqlite.DatabaseSync(path));
  }
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA synchronous = NORMAL");
  return database;
}

export function createSchema(database: IndexDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sources(
      id INTEGER PRIMARY KEY,
      directory TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      hidden INTEGER NOT NULL,
      format TEXT NOT NULL,
      identity_hash TEXT NOT NULL,
      dev INTEGER NOT NULL,
      ino INTEGER NOT NULL,
      safe_offset INTEGER NOT NULL,
      file_size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      ctime_ms REAL NOT NULL,
      boundary_guard TEXT NOT NULL,
      out_of_date_reason TEXT,
      out_of_date_at TEXT
    );
    CREATE TABLE IF NOT EXISTS docs(
      rowid INTEGER PRIMARY KEY,
      source_id INTEGER NOT NULL,
      entry_key TEXT NOT NULL,
      byte_offset INTEGER NOT NULL,
      byte_length INTEGER NOT NULL,
      created_at_ms INTEGER,
      is_user INTEGER NOT NULL,
      is_search_command INTEGER NOT NULL,
      tool_call_id TEXT,
      UNIQUE(source_id, entry_key)
    );
    CREATE INDEX IF NOT EXISTS docs_latest_user ON docs(source_id, is_user, created_at_ms);
    CREATE TABLE IF NOT EXISTS search_calls(
      source_id INTEGER NOT NULL,
      tool_call_id TEXT NOT NULL,
      PRIMARY KEY(source_id, tool_call_id)
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
    );
  `);
  const write = database.query(
    "INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)",
  );
  write.run("format", SEARCH_INDEX_FORMAT);
  write.run("schema_version", String(SEARCH_INDEX_SCHEMA_VERSION));
  write.run("tokenizer", SEARCH_INDEX_TOKENIZER);
}

export function readMetadata(database: IndexDatabase): Map<string, string> {
  const rows = database
    .query<{ key: string; value: string }, []>(
      "SELECT key, value FROM metadata",
    )
    .all();
  return new Map(rows.map((row) => [row.key, row.value]));
}

export function writeMetadata(
  database: IndexDatabase,
  key: string,
  value: string,
): void {
  database
    .query("INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)")
    .run(key, value);
}

export function describeFormat(metadata: Map<string, string>): string {
  return `${metadata.get("format") ?? "unknown"} v${metadata.get("schema_version") ?? "?"} (${metadata.get("tokenizer") ?? "unknown tokenizer"})`;
}

export function currentFormatDescription(): string {
  return `${SEARCH_INDEX_FORMAT} v${SEARCH_INDEX_SCHEMA_VERSION} (${SEARCH_INDEX_TOKENIZER})`;
}

/** Whether an existing index was written in the format this code expects. */
export function isCurrentFormat(metadata: Map<string, string>): boolean {
  return (
    metadata.get("format") === SEARCH_INDEX_FORMAT &&
    metadata.get("schema_version") === String(SEARCH_INDEX_SCHEMA_VERSION) &&
    metadata.get("tokenizer") === SEARCH_INDEX_TOKENIZER
  );
}

/** Whether metadata comes from some version of this index (vs. any SQLite). */
export function isKnownIndexFormat(metadata: Map<string, string>): boolean {
  return metadata.get("format") === SEARCH_INDEX_FORMAT;
}

export function removeIndexFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

export function indexFileExists(path: string): boolean {
  return existsSync(path);
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; current !== undefined && depth < 8; depth += 1) {
    chain.push(current);
    current =
      current instanceof Error
        ? (current as Error & { cause?: unknown }).cause
        : undefined;
  }
  return chain;
}

/** SQLite errors that mean the index file itself is damaged. */
export function isIndexDamageError(error: unknown): boolean {
  return errorChain(error).some((candidate) => {
    const code =
      typeof candidate === "object" && candidate !== null && "code" in candidate
        ? String((candidate as { code?: unknown }).code ?? "")
        : "";
    return (
      /SQLITE_(?:CORRUPT|NOTADB)/i.test(code) ||
      /database disk image is malformed|file is not a database|malformed database schema/i.test(
        String(candidate),
      )
    );
  });
}

export function withBusyRetry<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (
        attempt >= 5 ||
        !/SQLITE_BUSY|database is locked/i.test(String(error))
      )
        throw error;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        10 * 2 ** attempt,
      );
    }
  }
}
