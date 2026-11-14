import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JiebaTokenizer,
  normalizeJiebaTokens,
} from "./transcript-search-tokenizer";

const temporaryDirectories: string[] = [];
const workers: JiebaTokenizer[] = [];
const pythonCommand = process.env.LETTA_PYTHON ?? "python3";
const pythonWorkerScript = fileURLToPath(
  new URL("./transcript-search-jieba.py", import.meta.url),
);
const realJiebaTest =
  spawnSync(pythonCommand, [
    "-c",
    "import jieba; assert jieba.__version__ == '0.42.1'",
  ]).status === 0
    ? test
    : test.skip;

afterEach(async () => {
  for (const worker of workers.splice(0)) worker.close();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function workerFixture(): Promise<{
  directory: string;
  script: string;
  marker: string;
  log: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "letta-jieba-worker-"));
  temporaryDirectories.push(directory);
  const script = join(directory, "worker.cjs");
  const marker = join(directory, "marker");
  const log = join(directory, "requests.log");
  await writeFile(
    script,
    String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const mode = process.env.WORKER_MODE || "normal";
const marker = process.env.WORKER_MARKER;
const log = process.env.WORKER_LOG;
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (log) fs.appendFileSync(log, request.texts.length + ":" + request.texts.reduce((n, text) => n + text.length, 0) + "\n");
  const first = marker && !fs.existsSync(marker);
  if (first && mode !== "normal") fs.writeFileSync(marker, mode);
  if (first && mode === "crash-once") process.exit(7);
  if (first && mode === "invalid-json-once") {
    process.stdout.write("not-json\n");
    return;
  }
  if (first && mode === "timeout-once") return;
  if (mode === "invalid-tokens") {
    process.stdout.write(JSON.stringify({ id: request.id, tokens: [42] }) + "\n");
    return;
  }
  const response = () => process.stdout.write(JSON.stringify({
    id: request.id,
    tokens: request.texts.map((text) => text.toLowerCase().split(/\s+/).filter(Boolean)),
  }) + "\n");
  setTimeout(response, request.texts.includes("slow") ? 40 : 0);
});
`,
  );
  return { directory, script, marker, log };
}

function createWorker(
  script: string,
  options: {
    mode?: string;
    marker?: string;
    log?: string;
    timeoutMs?: number;
    maxBatchSize?: number;
    maxBatchChars?: number;
    retries?: number;
    warn?: (message: string) => void;
  } = {},
): JiebaTokenizer {
  const worker = new JiebaTokenizer({
    command: process.execPath,
    args: [script],
    timeoutMs: options.timeoutMs ?? 250,
    maxBatchSize: options.maxBatchSize,
    maxBatchChars: options.maxBatchChars,
    retries: options.retries,
    warn: options.warn ?? (() => undefined),
    env: {
      WORKER_MODE: options.mode ?? "normal",
      WORKER_MARKER: options.marker,
      WORKER_LOG: options.log,
    },
  });
  workers.push(worker);
  return worker;
}

describe("JiebaTokenizer", () => {
  realJiebaTest(
    "runs the packaged Python worker with the pinned jieba version",
    async () => {
      const worker = new JiebaTokenizer({ command: pythonCommand });
      workers.push(worker);
      const [tokens] = await worker.tokenize(["中文搜索 OpenWrt"]);
      expect(tokens).toEqual(
        expect.arrayContaining(["中文", "搜索", "openwrt"]),
      );
    },
  );

  realJiebaTest("transports Unicode through strict UTF-8 JSON lines", () => {
    const normal = "中文搜索 OpenWrt 👤 😀";
    const input = [
      { id: 1, texts: [normal] },
      { id: 2, texts: ["\udc64 \ud83d"] },
      { id: 3, texts: [normal] },
    ]
      .map((request) => JSON.stringify(request))
      .join("\n");
    const result = spawnSync(pythonCommand, [pythonWorkerScript], {
      input: `${input}\n`,
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8:strict" },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(
      Array.from(result.stdout).every(
        (character) => character.charCodeAt(0) < 128,
      ),
    ).toBe(true);
    const responses = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(responses.map((response) => response.id)).toEqual([1, 2, 3]);
    expect(responses[0].tokens[0]).toEqual(
      expect.arrayContaining(["中文", "搜索", "openwrt", "👤", "😀"]),
    );
    expect(responses[1].tokens[0]).toEqual(
      expect.arrayContaining(["\udc64", "\ud83d"]),
    );
    expect(responses[2].tokens).toEqual(responses[0].tokens);
  });

  realJiebaTest(
    "keeps the real worker usable after lone surrogate tokens without retrying",
    async () => {
      const worker = new JiebaTokenizer({
        command: pythonCommand,
        args: [pythonWorkerScript],
        retries: 0,
        env: { PYTHONIOENCODING: "utf-8:strict" },
      });
      workers.push(worker);
      const before = await worker.tokenize(["中文搜索 OpenWrt 👤 😀"]);
      const [tokens] = await worker.tokenize(["\udc64 \ud83d"]);
      expect(tokens).toEqual(expect.arrayContaining(["\udc64", "\ud83d"]));
      expect(await worker.tokenize(["中文搜索 OpenWrt 👤 😀"])).toEqual(before);
    },
  );

  test("normalizes terms and drops punctuation-only tokens", () => {
    expect(
      normalizeJiebaTokens([" 中文 ", "/", "ＦＴＳ５", '"', "OpenWrt"]),
    ).toBe("中文 fts5 openwrt");
  });

  test("is lazy and does not probe the command during construction", () => {
    const worker = new JiebaTokenizer({ command: "/definitely/not/python" });
    workers.push(worker);
    worker.close();
  });

  test("correlates concurrent responses by request id", async () => {
    const fixture = await workerFixture();
    const worker = createWorker(fixture.script);
    const [slow, fast] = await Promise.all([
      worker.tokenize(["slow"]),
      worker.tokenize(["FAST value"]),
    ]);
    expect(slow).toEqual([["slow"]]);
    expect(fast).toEqual([["fast", "value"]]);
  });

  for (const mode of ["crash-once", "invalid-json-once", "timeout-once"]) {
    test(`restarts and retries once after ${mode}`, async () => {
      const fixture = await workerFixture();
      const worker = createWorker(fixture.script, {
        mode,
        marker: fixture.marker,
      });
      expect(await worker.tokenize(["Retry Me"])).toEqual([["retry", "me"]]);
    });
  }

  test("rejects an invalid token matrix after the bounded retry", async () => {
    const fixture = await workerFixture();
    const worker = createWorker(fixture.script, {
      mode: "invalid-tokens",
      retries: 1,
    });
    await expect(worker.tokenize(["value"])).rejects.toThrow("invalid tokens");
  });

  test("bounds batches by both row count and total characters", async () => {
    const fixture = await workerFixture();
    const worker = createWorker(fixture.script, {
      log: fixture.log,
      maxBatchSize: 2,
      maxBatchChars: 5,
    });
    expect(await worker.tokenize(["aa", "bb", "cccccc", "d"])).toEqual([
      ["aa"],
      ["bb"],
      ["cccccc"],
      ["d"],
    ]);
    expect((await readFile(fixture.log, "utf8")).trim().split("\n")).toEqual([
      "2:4",
      "1:6",
      "1:1",
    ]);
  });

  test("uses the production row and character batch defaults", async () => {
    const fixture = await workerFixture();
    const worker = createWorker(fixture.script, { log: fixture.log });
    await worker.tokenize(Array.from({ length: 65 }, () => "a"));
    await worker.tokenize(["x".repeat(125_001), "y".repeat(125_001)]);
    expect((await readFile(fixture.log, "utf8")).trim().split("\n")).toEqual([
      "64:64",
      "1:1",
      "1:125001",
      "1:125001",
    ]);
  });

  test("warns without splitting or truncating one oversized input", async () => {
    const fixture = await workerFixture();
    const warnings: string[] = [];
    const worker = createWorker(fixture.script, {
      log: fixture.log,
      maxBatchChars: 5,
      warn: (message) => warnings.push(message),
    });
    expect(await worker.tokenize(["123456"], ["message=example"])).toEqual([
      ["123456"],
    ]);
    expect(await readFile(fixture.log, "utf8")).toBe("1:6\n");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("6 > 5");
    expect(warnings[0]).toContain("source=message=example");
  });

  realJiebaTest("paces all requests inside the shared Python worker", () => {
    const harness = String.raw`
import importlib.util
import io
import json

spec = importlib.util.spec_from_file_location("worker", ${JSON.stringify(pythonWorkerScript)})
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
clock = iter([0.0, 3.0, 3.0, 6.0])
sleeps = []
output = io.StringIO()
requests = "".join(json.dumps({"id": value, "texts": ["中文搜索"]}) + "\n" for value in [1, 2])
worker.serve(io.StringIO(requests), output, lambda: next(clock), sleeps.append, 5.0, 1.0)
print(json.dumps({"sleeps": sleeps, "responses": len(output.getvalue().splitlines())}))
`;
    const result = spawnSync(pythonCommand, ["-c", harness], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      sleeps: [1],
      responses: 2,
    });
  });
});
