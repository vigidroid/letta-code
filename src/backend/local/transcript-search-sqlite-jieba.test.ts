import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  createSqliteSearchTestContext,
  userEntry,
} from "./transcript-search-sqlite-test-support";
import {
  closeTranscriptSearchTokenizer,
  setTranscriptSearchTokenizerForTests,
} from "./transcript-search-tokenizer";

// End-to-end with the real Python jieba worker. Skipped where the configured
// Python cannot import jieba; the Docker build installs it and runs this.
const python = process.env.LETTA_PYTHON ?? "python3";
const jiebaAvailable =
  spawnSync(python, ["-c", "import jieba"], { stdio: "ignore" }).status === 0;

const ctx = createSqliteSearchTestContext();

describe.skipIf(!jiebaAvailable)("SQLite transcript search with jieba", () => {
  beforeEach(() => {
    setTranscriptSearchTokenizerForTests(undefined);
  });

  afterAll(() => {
    closeTranscriptSearchTokenizer();
  });

  test("matches Chinese words and checks quoted phrases verbatim", async () => {
    const storageDir = await ctx.createStorage();
    await ctx.writeConversation({
      storageDir,
      directory: "conv-a",
      conversationId: "conv-a",
      entries: [
        userEntry(
          "ui-msg-1",
          "今天路由器的温度到了80度",
          "2026-03-01T10:01:00.000Z",
        ),
        userEntry(
          "ui-msg-2",
          "路由器温度过高，需要散热",
          "2026-03-01T10:02:00.000Z",
        ),
        userEntry("ui-msg-3", "中华人民共和国成立", "2026-03-01T10:03:00.000Z"),
        userEntry("ui-msg-4", "温度计放在桌上", "2026-03-01T10:04:00.000Z"),
      ],
    });
    const ids = async (query: string) =>
      (await ctx.search(storageDir, { query })).map(
        (result) => result.message_id,
      );

    expect((await ids("路由器的温度"))[0]).toBe("ui-msg-1");
    expect(new Set(await ids("路由器温度"))).toEqual(
      new Set(["ui-msg-1", "ui-msg-2", "ui-msg-4"]),
    );
    expect(await ids('"路由器温度"')).toEqual(["ui-msg-2"]);
    expect(await ids('"人民共和国"')).toEqual(["ui-msg-3"]);
    expect(await ids('"温度计"')).toEqual(["ui-msg-4"]);
  });
});
