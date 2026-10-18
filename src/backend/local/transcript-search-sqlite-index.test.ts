import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { appendFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tryAcquireFileLock } from "@/utils/file-lock";
import {
  removeIndexFiles,
  searchIndexLockPath,
  searchIndexPath,
} from "./transcript-search-sqlite-db";
import {
  getTranscriptSearchIndexIoStats,
  resetTranscriptSearchIndexIoStats,
  setTranscriptSearchIndexSegmentBytesForTests,
} from "./transcript-search-sqlite-index";
import {
  createSqliteSearchTestContext,
  fixtureTokens,
  jsonl,
  userEntry,
} from "./transcript-search-sqlite-test-support";
import { setTranscriptSearchTokenizerForTests } from "./transcript-search-tokenizer";

const ctx = createSqliteSearchTestContext();
const T = (minute: number) =>
  `2026-03-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

async function twoConversations(storageDir: string) {
  const pathA = await ctx.writeConversation({
    storageDir,
    directory: "conv-a",
    conversationId: "conv-a",
    entries: [
      userEntry("ui-msg-1", "alpha original line", T(1), "entry-aaaa01"),
      userEntry("ui-msg-2", "alpha second line", T(2), "entry-aaaa02"),
      // A long last line keeps the end-of-file check away from earlier lines.
      userEntry(
        "ui-msg-3",
        `closing ${"filler ".repeat(40)}`,
        T(3),
        "entry-aaaa03",
      ),
    ],
  });
  const pathB = await ctx.writeConversation({
    storageDir,
    directory: "conv-b",
    conversationId: "conv-b",
    entries: [userEntry("ui-msg-10", "alpha from another conversation", T(4))],
  });
  return { pathA, pathB };
}

const ids = (results: Array<{ message_id: string }>) =>
  results.map((result) => result.message_id).sort();

describe("SQLite transcript index: normal updates", () => {
  test("announces the first build, then indexes only appended lines", async () => {
    const storageDir = await ctx.createStorage();
    const { pathB } = await twoConversations(storageDir);

    await ctx.search(storageDir, { query: "alpha" });
    expect(ctx.notices[0]).toContain(
      "Building the transcript search index for the first time. This is normal.",
    );
    expect(ctx.notices.at(-1)).toContain("is up to date");

    ctx.notices.length = 0;
    resetTranscriptSearchIndexIoStats();
    await ctx.search(storageDir, { query: "alpha" });
    expect(ctx.notices).toEqual([]);
    expect(getTranscriptSearchIndexIoStats().bytesIndexed).toBe(0);

    const appended = [userEntry("ui-msg-11", "beta appended later", T(5))];
    await ctx.appendEntries(pathB, appended);
    const results = await ctx.search(storageDir, { query: "beta" });

    expect(ids(results)).toEqual(["ui-msg-11"]);
    expect(getTranscriptSearchIndexIoStats().bytesIndexed).toBe(
      Buffer.byteLength(jsonl(appended)),
    );
    expect(ctx.notices).toEqual([]);
  });

  test("leaves a half-written last line until its newline arrives", async () => {
    const storageDir = await ctx.createStorage();
    const { pathB } = await twoConversations(storageDir);
    const line = JSON.stringify(userEntry("ui-msg-12", "gamma pending", T(6)));

    await appendFile(pathB, line.slice(0, 40));
    expect(await ctx.search(storageDir, { query: "gamma" })).toEqual([]);

    await appendFile(pathB, `${line.slice(40)}\n`);
    expect(ids(await ctx.search(storageDir, { query: "gamma" }))).toEqual([
      "ui-msg-12",
    ]);
    expect(ctx.notices.join("\n")).not.toContain("abnormal");
  });

  test("resumes an interrupted first build where it stopped", async () => {
    const storageDir = await ctx.createStorage();
    setTranscriptSearchIndexSegmentBytesForTests(200);
    const { pathA, pathB } = await twoConversations(storageDir);
    let calls = 0;
    setTranscriptSearchTokenizerForTests(async (texts) => {
      calls += 1;
      if (calls === 4) throw new Error("tokenizer stopped");
      return texts.map(fixtureTokens);
    });

    await expect(ctx.search(storageDir, { query: "alpha" })).rejects.toThrow(
      "This is abnormal. No results were returned.",
    );
    expect((await ctx.logEvents()).map((event) => event.type)).toEqual([
      "search-failed",
    ]);

    setTranscriptSearchTokenizerForTests(async (texts) =>
      texts.map(fixtureTokens),
    );
    ctx.notices.length = 0;
    resetTranscriptSearchIndexIoStats();
    const results = await ctx.search(storageDir, { query: "alpha" });

    expect(ctx.notices[0]).toContain("Continuing the first build");
    expect(ids(results)).toEqual(["ui-msg-1", "ui-msg-10", "ui-msg-2"]);
    const total = (await stat(pathA)).size + (await stat(pathB)).size;
    expect(getTranscriptSearchIndexIoStats().bytesIndexed).toBeGreaterThan(0);
    expect(getTranscriptSearchIndexIoStats().bytesIndexed).toBeLessThan(total);
  });

  test("rebuilds automatically when the index format changes", async () => {
    const storageDir = await ctx.createStorage();
    await twoConversations(storageDir);
    await ctx.search(storageDir, { query: "alpha" });
    const database = new Database(searchIndexPath(storageDir));
    database
      .query("UPDATE metadata SET value='1' WHERE key='schema_version'")
      .run();
    database.close();

    ctx.notices.length = 0;
    const results = await ctx.search(storageDir, { query: "alpha" });

    expect(ctx.notices[0]).toContain(
      "The transcript search index format changed from letta-transcript-search-sqlite v1",
    );
    expect(ctx.notices[0]).toContain("This is normal after an upgrade.");
    expect(ids(results)).toEqual(["ui-msg-1", "ui-msg-10", "ui-msg-2"]);
  });

  test("drops deleted conversations and follows hidden changes without re-indexing", async () => {
    const storageDir = await ctx.createStorage();
    const { pathA, pathB } = await twoConversations(storageDir);
    await ctx.search(storageDir, { query: "alpha" });

    await rm(dirname(pathB), { recursive: true });
    await writeFile(
      join(dirname(pathA), "conversation.json"),
      JSON.stringify({ id: "conv-a", agent_id: "agent-a", hidden: true }),
    );
    resetTranscriptSearchIndexIoStats();

    expect(await ctx.search(storageDir, { query: "alpha" })).toEqual([]);
    expect(
      ids(
        await ctx.search(storageDir, { query: "alpha", include_hidden: true }),
      ),
    ).toEqual(["ui-msg-1", "ui-msg-2"]);
    expect(getTranscriptSearchIndexIoStats().bytesIndexed).toBe(0);
    const database = new Database(searchIndexPath(storageDir));
    const count = database
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM sources WHERE directory LIKE '%conv-b'",
      )
      .get();
    database.close();
    expect(count?.n).toBe(0);
  });

  test("tells the model when another process holds the index lock", async () => {
    const storageDir = await ctx.createStorage();
    await twoConversations(storageDir);
    await ctx.search(storageDir, { query: "alpha" });
    const release = await tryAcquireFileLock(searchIndexLockPath(storageDir));
    expect(release).not.toBeNull();

    const pending = ctx.search(storageDir, { query: "alpha" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (ctx.notices.some((notice) => notice.includes("Another process")))
        break;
      await Bun.sleep(10);
    }
    expect(ctx.notices.join("\n")).toContain(
      "Another process is updating the transcript search index",
    );
    await release?.();

    expect(ids(await pending)).toEqual(["ui-msg-1", "ui-msg-10", "ui-msg-2"]);
  });
});

describe("SQLite transcript index: abnormal states", () => {
  test("marks a rewritten transcript out of date instead of rebuilding it", async () => {
    const storageDir = await ctx.createStorage();
    const { pathA } = await twoConversations(storageDir);
    await ctx.search(storageDir, { query: "alpha" });

    await writeFile(
      pathA,
      jsonl([userEntry("ui-msg-1", "alpha rewritten delta", T(1))]),
    );
    ctx.notices.length = 0;
    const results = await ctx.search(storageDir, { query: "alpha" });

    expect(ids(results)).toEqual(["ui-msg-10"]);
    expect(ctx.notices).toHaveLength(1);
    expect(ctx.notices[0]).toContain(
      "Conversation conv-a (agent agent-a) is excluded from these results",
    );
    expect(ctx.notices[0]).toContain("shrank below the indexed position");
    expect(ctx.notices[0]).toContain("This is abnormal.");
    expect(ctx.notices[0]).toContain(
      `Index file: ${searchIndexPath(storageDir)}`,
    );
    expect((await ctx.logEvents()).map((event) => event.type)).toEqual([
      "index-out-of-date",
    ]);

    // It stays excluded, and keeps being reported, until the index is rebuilt.
    ctx.notices.length = 0;
    expect(await ctx.search(storageDir, { query: "delta" })).toEqual([]);
    expect(ctx.notices).toHaveLength(1);
    expect(await ctx.logEvents()).toHaveLength(1);

    removeIndexFiles(searchIndexPath(storageDir));
    ctx.notices.length = 0;
    expect(ids(await ctx.search(storageDir, { query: "delta" }))).toEqual([
      "ui-msg-1",
    ]);
    expect(ctx.notices[0]).toContain("for the first time");
  });

  test("drops a conversation whose line no longer matches on read-back", async () => {
    const storageDir = await ctx.createStorage();
    const { pathA } = await twoConversations(storageDir);
    await ctx.search(storageDir, { query: "alpha" });

    // Same length and same tail: only reading the line back can notice this.
    const original = await readFile(pathA, "utf8");
    await writeFile(pathA, original.replace("entry-aaaa01", "entry-zzzz01"));
    ctx.notices.length = 0;
    const results = await ctx.search(storageDir, { query: "alpha" });

    expect(ids(results)).toEqual(["ui-msg-10"]);
    expect(ctx.notices).toHaveLength(1);
    expect(ctx.notices[0]).toContain(
      "now has entry id entry-zzzz01, but the index recorded entry-aaaa01",
    );
    expect(ctx.notices[0]).toContain("This is abnormal.");
    expect((await ctx.logEvents()).map((event) => event.type)).toEqual([
      "index-out-of-date",
    ]);
  });

  test("reports a damaged index file and leaves it untouched", async () => {
    const storageDir = await ctx.createStorage();
    await twoConversations(storageDir);
    await ctx.search(storageDir, { query: "alpha" });
    const indexPath = searchIndexPath(storageDir);
    removeIndexFiles(indexPath);
    const garbage = "this is not a sqlite database ".repeat(200);
    await writeFile(indexPath, garbage);

    const failure = ctx.search(storageDir, { query: "alpha" });

    await expect(failure).rejects.toThrow(
      "the transcript search index file appears to be damaged",
    );
    await expect(failure).rejects.toThrow(
      "This is abnormal. No results were returned.",
    );
    expect(await readFile(indexPath, "utf8")).toBe(garbage);
    expect((await ctx.logEvents()).map((event) => event.type)).toEqual([
      "index-damaged",
    ]);
  });
});
