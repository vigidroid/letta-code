import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "../../..");
const timestamp = "2026-03-01T10:00:00.000Z";
const cases = ["sqlite-success", "sqlite-compact", "sqlite-damaged", "legacy"];

test.each(cases)(
  "local messages search drains and exits: %s",
  async (scenario) => {
    const home = await mkdtemp(join(tmpdir(), "letta-search-exit-"));
    const storage = join(home, "backend");
    const conversation = join(storage, "conversations", "conv-search-exit");
    const probe = join(home, "exit-probe.cjs");
    const indexPath = join(storage, "search-index", "messages.sqlite");
    const damaged = "synthetic damaged index ".repeat(200);
    const messageText = `路由器 routeralpha ${"word ".repeat(110).trimEnd()}`;
    await mkdir(conversation, { recursive: true });
    await writeFile(
      join(storage, "runtime-config.json"),
      JSON.stringify({
        transcriptSearch: {
          backend: scenario === "legacy" ? "legacy" : "sqlite",
        },
      }),
    );
    await writeFile(
      join(conversation, "conversation.json"),
      JSON.stringify({
        id: "conv-search-exit",
        agent_id: "agent-local-search-exit",
      }),
    );
    await writeFile(
      join(conversation, "manifest.json"),
      JSON.stringify({
        schema_version: 2,
        message_format: "pi-session-entry-jsonl",
        provider_stack: "pi-ai",
        created_at: timestamp,
      }),
    );
    await writeFile(
      join(conversation, "messages.jsonl"),
      `${JSON.stringify({
        type: "message",
        id: "entry-search-exit",
        timestamp,
        message: {
          id: "ui-search-exit",
          role: "user",
          timestamp: Date.parse(timestamp),
          content: [{ type: "text", text: messageText }],
          metadata: { created_at: timestamp },
        },
      })}\n`,
    );
    await writeFile(
      probe,
      'process.once("beforeExit", () => { setTimeout(() => process.stderr.write("search-async-work-drained\\n"), 10); });',
    );
    if (scenario === "sqlite-damaged") {
      await mkdir(dirname(indexPath), { recursive: true });
      await writeFile(indexPath, damaged);
    }

    const bundle = process.env.LETTA_TEST_CLI_BUNDLE;
    const worker = bundle
      ? join(dirname(resolve(bundle)), "scripts/transcript-search-jieba.py")
      : join(projectRoot, "src/backend/local/transcript-search-jieba.py");
    const child = spawn(
      bundle ? "node" : process.execPath,
      [
        "--require",
        probe,
        bundle || "src/index.ts",
        "--backend",
        "local",
        "messages",
        "search",
        "--all-agents",
        "--query",
        "routeralpha",
        ...(scenario === "sqlite-compact" ? ["--compact"] : []),
      ],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: home,
          LETTA_CONFIG_DIR: join(home, ".letta"),
          LETTA_LOCAL_BACKEND_DIR: storage,
          LETTA_JIEBA_TOKENIZER_SCRIPT: worker,
          LETTA_SKIP_KEYCHAIN_CHECK: "1",
          DISABLE_AUTOUPDATER: "1",
          NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr?.setEncoding("utf8").on("data", (data) => {
      stderr += data;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      const code = await exited;
      expect(code, stderr).toBe(scenario === "sqlite-damaged" ? 1 : 0);
      expect(stderr).toContain("search-async-work-drained");
      if (scenario === "sqlite-damaged") {
        expect(stderr).toContain("index file appears to be damaged");
        expect(await readFile(indexPath, "utf8")).toBe(damaged);
      } else {
        const result = JSON.parse(stdout);
        expect(result).toHaveLength(1);
        expect(result[0].message_id).toBe("ui-search-exit");
        if (scenario === "sqlite-compact") {
          expect(result[0].content).toBe(`${messageText.slice(0, 499)}…`);
        }
        expect(existsSync(indexPath)).toBe(scenario !== "legacy");
      }
    } finally {
      clearTimeout(timeout);
      child.kill("SIGKILL");
      await rm(home, { recursive: true, force: true });
    }
  },
  15_000,
);
