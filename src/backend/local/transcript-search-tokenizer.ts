import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { logTranscriptSearchEvent } from "./transcript-search-notice";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BATCH_SIZE = 64;
const DEFAULT_MAX_BATCH_CHARS = 250_000;
const PACKAGED_SCRIPT =
  "/usr/local/lib/node_modules/@letta-ai/letta-code/scripts/transcript-search-jieba.py";

type Pending = {
  expectedRows: number;
  resolve: (tokens: string[][]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type TokenizerResponse = { id?: number; tokens?: unknown; error?: unknown };

function defaultScriptPath(): string {
  if (process.env.LETTA_JIEBA_TOKENIZER_SCRIPT)
    return process.env.LETTA_JIEBA_TOKENIZER_SCRIPT;
  if (existsSync(PACKAGED_SCRIPT)) return PACKAGED_SCRIPT;
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "transcript-search-jieba.py",
  );
}

export type JiebaTokenizerOptions = {
  command?: string;
  args?: readonly string[];
  timeoutMs?: number;
  maxBatchSize?: number;
  maxBatchChars?: number;
  retries?: number;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
};

/** A lazily started JSONL worker. Constructing this class never starts Python. */
export class JiebaTokenizer {
  private child?: ChildProcessWithoutNullStreams;
  private lines?: Interface;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private starting?: Promise<void>;
  private stderr = "";
  private readonly command: string;
  private readonly args: string[];
  private readonly timeoutMs: number;
  private readonly maxBatchSize: number;
  private readonly maxBatchChars: number;
  private readonly retries: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly warn: (message: string) => void;

  constructor(options: JiebaTokenizerOptions = {}) {
    this.command = options.command ?? process.env.LETTA_PYTHON ?? "python3";
    this.args = [...(options.args ?? [defaultScriptPath()])];
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.maxBatchChars = options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
    this.retries = options.retries ?? 1;
    this.env = options.env;
    this.warn =
      options.warn ??
      ((message) =>
        logTranscriptSearchEvent({
          type: "tokenizer-oversized-input",
          detail: message,
        }));
    if (this.timeoutMs <= 0)
      throw new Error("tokenizer timeout must be positive");
    if (this.maxBatchSize <= 0)
      throw new Error("tokenizer batch size must be positive");
    if (this.maxBatchChars <= 0)
      throw new Error("tokenizer batch character limit must be positive");
    if (this.retries < 0)
      throw new Error("tokenizer retries cannot be negative");
  }

  private async start(): Promise<void> {
    if (this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        env: this.env ? { ...process.env, ...this.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.stderr = (this.stderr + chunk).slice(-4096);
      });
      child.once("spawn", resolve);
      child.once("error", (error) => {
        if (this.child === child) this.failWorker(error, false);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        if (this.child !== child) return;
        const suffix = this.stderr.trim();
        this.failWorker(
          new Error(
            `jieba tokenizer exited (${signal ?? code ?? "unknown"})${suffix ? `: ${suffix}` : ""}`,
          ),
          false,
        );
      });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => this.handleLine(line));
      this.child = child;
      this.lines = lines;
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private handleLine(line: string): void {
    let response: TokenizerResponse;
    try {
      response = JSON.parse(line) as TokenizerResponse;
    } catch {
      this.failWorker(new Error("jieba tokenizer returned invalid JSON"));
      return;
    }
    if (typeof response.id !== "number") {
      this.failWorker(new Error("jieba tokenizer response is missing an id"));
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (typeof response.error === "string") {
      pending.reject(new Error(`jieba tokenizer failed: ${response.error}`));
      return;
    }
    if (
      !Array.isArray(response.tokens) ||
      response.tokens.length !== pending.expectedRows ||
      response.tokens.some(
        (row) =>
          !Array.isArray(row) || row.some((token) => typeof token !== "string"),
      )
    ) {
      const error = new Error("jieba tokenizer returned invalid tokens");
      pending.reject(error);
      this.failWorker(error);
      return;
    }
    pending.resolve(response.tokens as string[][]);
  }

  private failWorker(error: Error, kill = true): void {
    const child = this.child;
    this.child = undefined;
    this.lines?.close();
    this.lines = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (kill && child && !child.killed) child.kill("SIGKILL");
  }

  private async writeRequest(
    child: ChildProcessWithoutNullStreams,
    payload: string,
  ): Promise<void> {
    let needsDrain = false;
    const written = new Promise<void>((resolve, reject) => {
      needsDrain = !child.stdin.write(payload, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    if (needsDrain) await Promise.all([written, once(child.stdin, "drain")]);
    else await written;
  }

  private async requestOnce(texts: string[]): Promise<string[][]> {
    await this.start();
    const child = this.child;
    if (!child) throw new Error("jieba tokenizer failed to start");
    const id = this.nextId++;
    const response = new Promise<string[][]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failWorker(
          new Error(`jieba tokenizer timed out after ${this.timeoutMs}ms`),
        );
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        expectedRows: texts.length,
        resolve,
        reject,
        timer,
      });
    });
    try {
      await this.writeRequest(child, `${JSON.stringify({ id, texts })}\n`);
    } catch (error) {
      this.failWorker(
        new Error(
          `jieba tokenizer write failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
    return response;
  }

  private async request(texts: string[]): Promise<string[][]> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        return await this.requestOnce(texts);
      } catch (error) {
        lastError = error;
        this.failWorker(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    throw lastError;
  }

  async tokenize(
    texts: readonly string[],
    sources: readonly string[] = [],
  ): Promise<string[][]> {
    const output: string[][] = [];
    let batch: string[] = [];
    let batchChars = 0;
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      output.push(...(await this.request(batch)));
      batch = [];
      batchChars = 0;
    };
    for (const [index, text] of texts.entries()) {
      if (text.length > this.maxBatchChars) {
        const source = sources[index] ? `; source=${sources[index]}` : "";
        this.warn(
          `Jieba tokenizer input exceeds the batch character limit (${text.length} > ${this.maxBatchChars})${source}; processing it as one batch.`,
        );
      }
      if (
        batch.length > 0 &&
        (batch.length >= this.maxBatchSize ||
          batchChars + text.length > this.maxBatchChars)
      )
        await flush();
      batch.push(text);
      batchChars += text.length;
    }
    await flush();
    return output;
  }

  close(): void {
    this.failWorker(new Error("jieba tokenizer closed"));
  }
}

export type TranscriptSearchTokenizer = (
  texts: readonly string[],
) => Promise<string[][]>;

const tokenizer = new JiebaTokenizer();
let injectedTokenizer: TranscriptSearchTokenizer | undefined;
process.once("exit", () => tokenizer.close());

export async function tokenizeForSearch(
  texts: readonly string[],
  sources: readonly string[] = [],
): Promise<string[][]> {
  if (texts.length === 0) return [];
  const tokens = injectedTokenizer
    ? await injectedTokenizer(texts)
    : await tokenizer.tokenize(texts, sources);
  if (
    !Array.isArray(tokens) ||
    tokens.length !== texts.length ||
    tokens.some(
      (row) =>
        !Array.isArray(row) || row.some((token) => typeof token !== "string"),
    )
  )
    throw new Error("transcript search tokenizer returned an invalid batch");
  return tokens;
}

/** Tests and embedded runtimes may replace the worker without global mocking. */
export function setTranscriptSearchTokenizerForTests(
  replacement?: TranscriptSearchTokenizer,
): void {
  injectedTokenizer = replacement;
}

export function closeTranscriptSearchTokenizer(): void {
  tokenizer.close();
}

export function normalizeJiebaTokens(tokens: readonly string[]): string {
  return tokens
    .map((token) => token.normalize("NFKC").trim().toLowerCase())
    .filter(Boolean)
    .map((token) => token.replaceAll('"', ""))
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .join(" ");
}
