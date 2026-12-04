import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { searchLocalTranscriptMessages } from "./transcript-search";
import { searchIndexPath } from "./transcript-search-sqlite-db";
import {
  assistantEntry,
  createSqliteSearchTestContext,
  fixtureTokens,
  toolResultEntry,
  userEntry,
} from "./transcript-search-sqlite-test-support";
import { setTranscriptSearchTokenizerForTests } from "./transcript-search-tokenizer";

const ctx = createSqliteSearchTestContext();
const T = (minute: number) =>
  `2026-03-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

describe("SQLite transcript search: results", () => {
  test("returns a hit line in the official format with official message ids", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        userEntry("ui-msg-1", "please check the router", T(1)),
        assistantEntry(
          "ui-msg-2",
          [
            { thinking: "Inspecting router logs" },
            {
              toolCallId: "call-1",
              name: "exec_command",
              arguments: { cmd: "logread" },
            },
          ],
          T(2),
        ),
      ],
    });

    const results = await ctx.search(storageDir, { query: "logs", limit: 10 });
    const official = searchLocalTranscriptMessages(storageDir, {
      query: "logread",
      limit: 10,
    });

    // One line is one document: the whole assistant line comes back, split
    // into the same pieces the official search returns.
    expect(results.map((result) => result.message_type)).toEqual([
      "reasoning_message",
      "approval_request_message",
    ]);
    expect(results[1]?.message_id).toBe(official[0]?.message_id);
    expect(results[1]?.date).toBe(
      (official[0] as { date?: string } | undefined)?.date,
    );
    expect(results[0]?.conversation_id).toBe("conv-a");
    expect(results[0]?.agent_id).toBe("agent-a");
  });

  test("limit counts transcript lines, not projected pieces", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        assistantEntry(
          "ui-msg-1",
          [{ thinking: "alpha one" }, { text: "alpha two" }],
          T(1),
        ),
        assistantEntry(
          "ui-msg-2",
          [{ thinking: "alpha three" }, { text: "alpha four" }],
          T(2),
        ),
      ],
    });

    const results = await ctx.search(storageDir, { query: "alpha", limit: 1 });

    expect(results).toHaveLength(2);
    expect(
      new Set(results.map((result) => result.message_id.split(":")[0])),
    ).toEqual(new Set(["ui-msg-2"]));
  });

  test("any query word makes a candidate and BM25 ranks lines with more words first", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        userEntry("ui-msg-1", "今天路由器的温度到了80度", T(1)),
        userEntry("ui-msg-2", "路由器 needs a reboot", T(2)),
        userEntry("ui-msg-3", "unrelated chat", T(3)),
      ],
    });

    const results = await ctx.search(storageDir, {
      query: "路由器温度",
      limit: 10,
    });

    // The official search requires the literal run "路由器温度" and finds
    // nothing here; the index matches words instead.
    expect(
      searchLocalTranscriptMessages(storageDir, { query: "路由器温度" }),
    ).toEqual([]);
    expect(results.map((result) => result.message_id)).toEqual([
      "ui-msg-1",
      "ui-msg-2",
    ]);
  });

  test("quoted phrases must appear verbatim in the transcript line", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        userEntry("ui-msg-1", "the tree pose is hard", T(1)),
        userEntry("ui-msg-2", "a pose near the tree", T(2)),
        userEntry("ui-msg-3", "notree pose", T(3)),
      ],
    });

    const phrase = await ctx.search(storageDir, { query: '"tree pose"' });
    const mixed = await ctx.search(storageDir, { query: '"tree pose" hard' });
    const twoPhrases = await ctx.search(storageDir, {
      query: '"tree pose" "near the"',
    });

    expect(phrase.map((result) => result.message_id)).toEqual(["ui-msg-1"]);
    expect(mixed.map((result) => result.message_id)).toEqual(["ui-msg-1"]);
    expect(twoPhrases).toEqual([]);
  });

  test("applies agent, conversation and date filters like the official search", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      agentId: "agent-a",
      entries: [userEntry("ui-msg-1", "shared keyword early", T(1))],
    });
    await ctx.writeConversation({
      storageDir,
      directory: "conv-b",
      conversationId: "conv-b",
      agentId: "agent-b",
      entries: [userEntry("ui-msg-2", "shared keyword late", T(30))],
    });

    const ids = async (body: Record<string, unknown>) =>
      (await ctx.search(storageDir, { query: "keyword", ...body })).map(
        (result) => result.message_id,
      );

    expect(await ids({ agent_id: "agent-b" })).toEqual(["ui-msg-2"]);
    expect(await ids({ conversation_id: "conv-a" })).toEqual(["ui-msg-1"]);
    expect(await ids({ start_date: T(10) })).toEqual(["ui-msg-2"]);
    expect(await ids({ end_date: T(10) })).toEqual(["ui-msg-1"]);
    expect(await ids({ start_date: "not a date" })).toHaveLength(2);
    expect(await ids({ conversation_id: "default" })).toEqual([]);
  });

  test("hidden conversations are indexed but only searched with include_hidden", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-visible",
      conversationId: "conv-visible",
      entries: [userEntry("ui-msg-1", "secret plan visible", T(1))],
    });
    await ctx.writeConversation({
      storageDir,
      directory: "conv-hidden",
      conversationId: "conv-hidden",
      hidden: true,
      entries: [userEntry("ui-msg-2", "secret plan hidden", T(2))],
    });

    const normal = await ctx.search(storageDir, { query: "secret" });
    const withHidden = await ctx.search(storageDir, {
      query: "secret",
      include_hidden: true,
    });

    expect(normal.map((result) => result.message_id)).toEqual(["ui-msg-1"]);
    expect(withHidden.map((result) => result.message_id).sort()).toEqual([
      "ui-msg-1",
      "ui-msg-2",
    ]);
  });

  test("demotes search commands, their results and the current question", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        userEntry("ui-msg-1", "zebra facts from last week", T(1)),
        assistantEntry(
          "ui-msg-2",
          [
            {
              toolCallId: "call-search",
              name: "exec_command",
              arguments: {
                cmd: "letta messages search --query zebra zebra zebra",
              },
            },
          ],
          T(2),
        ),
        toolResultEntry(
          "ui-msg-3",
          "call-search",
          [{ type: "text", text: "zebra zebra zebra" }],
          T(3),
        ),
        userEntry("ui-msg-4", "what did we say about zebra zebra zebra", T(4)),
      ],
    });

    const results = await ctx.search(storageDir, { query: "zebra", limit: 10 });
    const scoped = await (async () => {
      const { searchMessagesForBackend } = await import(
        "@/backend/message-search"
      );
      process.env.LETTA_CONVERSATION_ID = "conv-a";
      try {
        return await searchMessagesForBackend<Array<{ message_id: string }>>(
          { query: "zebra", limit: 10 },
          ctx.localBackend(storageDir),
        );
      } finally {
        delete process.env.LETTA_CONVERSATION_ID;
      }
    })();

    expect(results[0]?.message_id).toBe("ui-msg-4");
    expect(
      results.slice(-2).map((result) => result.message_id.split(":")[0]),
    ).toEqual(["ui-msg-3", "ui-msg-2"]);
    // Inside conversation conv-a its newest user message is the question
    // being asked, so it no longer outranks the older answer.
    expect(scoped[0]?.message_id).toBe("ui-msg-1");
  });

  test("indexes every line even when lines reuse one inner message id", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        assistantEntry(
          "ui-msg-9",
          [{ thinking: "failed attempt diagnostics" }],
          T(1),
        ),
        assistantEntry(
          "ui-msg-9",
          [{ thinking: "retried attempt logs" }],
          T(2),
        ),
      ],
    });

    expect(await ctx.search(storageDir, { query: "diagnostics" })).toHaveLength(
      1,
    );
    expect(await ctx.search(storageDir, { query: "logs" })).toHaveLength(1);
    expect(await ctx.search(storageDir, { query: "attempt" })).toHaveLength(2);
  });

  test("does not send image payloads to the tokenizer", async () => {
    const storageDir = await ctx.createStorage();
    const seen: string[] = [];
    setTranscriptSearchTokenizerForTests(async (texts) => {
      seen.push(...texts);
      return texts.map(fixtureTokens);
    });
    const imageData = "A".repeat(200_000);
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        toolResultEntry(
          "ui-msg-1",
          "call-1",
          [
            { type: "text", text: "dashboard screenshot taken" },
            { type: "image", data: imageData, mimeType: "image/png" },
          ],
          T(1),
        ),
      ],
    });

    const results = await ctx.search(storageDir, { query: "dashboard" });

    expect(results).toHaveLength(1);
    expect(seen.join("\n")).not.toContain(imageData.slice(0, 2_000));
  });
});

describe("SQLite transcript search: switch", () => {
  test("legacy mode runs the official search and never builds an index", async () => {
    const storageDir = await ctx.createStorage("legacy");
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [userEntry("ui-msg-1", "legacy keyword", T(1))],
    });

    const results = await ctx.search(storageDir, { query: "keyword" });

    expect(results.map((result) => result.message_id)).toEqual(["ui-msg-1"]);
    expect(existsSync(searchIndexPath(storageDir))).toBe(false);
  });

  test("an unreadable runtime config falls back to the official search", async () => {
    const storageDir = await ctx.createStorage();
    await writeFile(join(storageDir, "runtime-config.json"), "{ not json");
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [userEntry("ui-msg-1", "fallback keyword", T(1))],
    });

    const results = await ctx.search(storageDir, { query: "keyword" });

    expect(results.map((result) => result.message_id)).toEqual(["ui-msg-1"]);
    expect(existsSync(searchIndexPath(storageDir))).toBe(false);
  });

  test("rejects vector and hybrid modes like the official search", async () => {
    const storageDir = await ctx.createStorage();
    await expect(
      ctx.search(storageDir, { query: "x", search_mode: "vector" }),
    ).rejects.toThrow(
      'Local backend does not support "vector" message search.',
    );
  });
});
