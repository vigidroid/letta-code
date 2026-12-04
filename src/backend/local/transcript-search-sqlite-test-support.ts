import { afterEach, beforeEach } from "bun:test";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend } from "@/backend/backend";
import { searchMessagesForBackend } from "@/backend/message-search";
import {
  LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_PROVIDER_STACK,
  LOCAL_TRANSCRIPT_SCHEMA_VERSION,
} from "./local-transcript";
import { setTranscriptSearchNoticeOutputForTests } from "./transcript-search-notice";
import { setTranscriptSearchIndexSegmentBytesForTests } from "./transcript-search-sqlite-index";
import { setTranscriptSearchTokenizerForTests } from "./transcript-search-tokenizer";

const FIXTURE_CJK_TERMS = ["路由器", "温度", "你好", "世界"];

/** Deterministic stand-in for jieba: Latin/number words plus a few CJK words. */
export function fixtureTokens(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  return [
    ...(normalized.match(/[\p{Script=Latin}\p{N}]+/gu) ?? []),
    ...FIXTURE_CJK_TERMS.filter((term) => normalized.includes(term)),
  ];
}

type Entry = Record<string, unknown>;

let entrySequence = 0;

function nextEntryId(): string {
  entrySequence += 1;
  return `entry-${entrySequence.toString(16).padStart(6, "0")}`;
}

export function userEntry(
  messageId: string,
  text: string,
  timestamp: string,
  entryId = nextEntryId(),
): Entry {
  return {
    type: "message",
    id: entryId,
    parentId: null,
    timestamp,
    message: {
      id: messageId,
      role: "user",
      content: [{ type: "text", text }],
      metadata: { created_at: timestamp },
    },
  };
}

export function assistantEntry(
  messageId: string,
  parts: Array<
    | { thinking: string }
    | { text: string }
    | { toolCallId: string; name: string; arguments: Record<string, unknown> }
  >,
  timestamp: string,
  entryId = nextEntryId(),
): Entry {
  return {
    type: "message",
    id: entryId,
    parentId: null,
    timestamp,
    message: {
      id: messageId,
      role: "assistant",
      content: parts.map((part) =>
        "thinking" in part
          ? { type: "thinking", thinking: part.thinking }
          : "text" in part
            ? { type: "text", text: part.text }
            : {
                type: "toolCall",
                id: part.toolCallId,
                name: part.name,
                arguments: part.arguments,
              },
      ),
      metadata: { created_at: timestamp },
    },
  };
}

export function toolResultEntry(
  messageId: string,
  toolCallId: string,
  content: unknown[],
  timestamp: string,
  entryId = nextEntryId(),
): Entry {
  return {
    type: "message",
    id: entryId,
    parentId: null,
    timestamp,
    message: {
      id: messageId,
      role: "toolResult",
      toolCallId,
      toolName: "exec_command",
      content,
      metadata: { created_at: timestamp },
    },
  };
}

export function jsonl(entries: unknown[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

type WriteConversationInput = {
  storageDir: string;
  directory: string;
  conversationId: string;
  agentId?: string;
  hidden?: boolean;
  entries: unknown[];
};

export function createSqliteSearchTestContext() {
  const storageDirs: string[] = [];
  const notices: string[] = [];
  let logDir = "";

  beforeEach(async () => {
    notices.length = 0;
    logDir = await mkdtemp(join(tmpdir(), "transcript-search-log-"));
    storageDirs.push(logDir);
    setTranscriptSearchNoticeOutputForTests({
      sink: (text) => notices.push(text),
      logDir,
    });
    setTranscriptSearchTokenizerForTests(async (texts) =>
      texts.map(fixtureTokens),
    );
  });

  afterEach(async () => {
    setTranscriptSearchTokenizerForTests(undefined);
    setTranscriptSearchNoticeOutputForTests({});
    setTranscriptSearchIndexSegmentBytesForTests(undefined);
    await Promise.all(
      storageDirs
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  async function createStorage(backend: "sqlite" | "legacy" = "sqlite") {
    const storageDir = await mkdtemp(
      join(tmpdir(), "transcript-search-sqlite-"),
    );
    storageDirs.push(storageDir);
    await writeFile(
      join(storageDir, "runtime-config.json"),
      JSON.stringify({ transcriptSearch: { backend } }),
    );
    return storageDir;
  }

  async function writeConversation(
    input: WriteConversationInput,
  ): Promise<string> {
    const directory = join(input.storageDir, "conversations", input.directory);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "conversation.json"),
      JSON.stringify({
        id: input.conversationId,
        agent_id: input.agentId ?? "agent-a",
        ...(input.hidden ? { hidden: true } : {}),
      }),
    );
    await writeFile(
      join(directory, "manifest.json"),
      JSON.stringify({
        schema_version: LOCAL_TRANSCRIPT_SCHEMA_VERSION,
        message_format: LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
        provider_stack: LOCAL_TRANSCRIPT_PROVIDER_STACK,
        created_at: "2026-01-01T00:00:00.000Z",
      }),
    );
    await writeFile(
      join(directory, "messages.jsonl"),
      jsonl([
        {
          type: "session",
          version: 3,
          id: input.conversationId,
          timestamp: "2026-01-01T00:00:00.000Z",
        },
        ...input.entries,
      ]),
    );
    return join(directory, "messages.jsonl");
  }

  async function appendEntries(
    path: string,
    entries: unknown[],
  ): Promise<void> {
    await appendFile(path, jsonl(entries));
  }

  function localBackend(storageDir: string): Backend {
    return {
      capabilities: { localModelCatalog: true },
      getLocalStorageDir: () => storageDir,
    } as unknown as Backend;
  }

  async function search(
    storageDir: string,
    body: Record<string, unknown>,
  ): Promise<Array<Record<string, unknown> & { message_id: string }>> {
    return searchMessagesForBackend(body, localBackend(storageDir));
  }

  async function logEvents(): Promise<Array<Record<string, unknown>>> {
    const text = await readFile(join(logDir, "events.jsonl"), "utf8").catch(
      () => "",
    );
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  return {
    appendEntries,
    createStorage,
    localBackend,
    logEvents,
    notices,
    search,
    writeConversation,
  };
}
