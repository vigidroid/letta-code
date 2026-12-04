import { isRecord } from "@/utils/type-guards";
import type { StoredMessage } from "./local-types";

// Searchable text for the SQLite transcript index. It follows the official
// extraction in transcript-search.ts, which stays untouched for the legacy
// path, but drops embedded image payloads: base64 image data carries no
// searchable words and can be millions of characters long.

function isBase64ImageSource(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "base64" &&
    typeof value.media_type === "string" &&
    value.media_type.toLowerCase().startsWith("image/") &&
    typeof value.data === "string"
  );
}

function isImageValue(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (
    value.type === "image" ||
    value.type === "image_url" ||
    value.type === "input_image"
  ) {
    return true;
  }
  return isBase64ImageSource(value) || isBase64ImageSource(value.source);
}

const IMAGE_DESCRIPTION_KEYS = new Set([
  "alt",
  "caption",
  "description",
  "name",
  "text",
  "title",
]);

function readableImageMetadata(
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const metadata = Object.fromEntries(
    Object.entries(value).filter(([key]) => IMAGE_DESCRIPTION_KEYS.has(key)),
  );
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

const IMAGE_DATA_URL = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}/gi;

function isClearlyBase64Binary(value: string): boolean {
  return (
    value.length >= 1_024 &&
    value.length % 4 === 0 &&
    /^[a-z0-9+/]+={0,2}$/i.test(value)
  );
}

function sanitizeString(value: string): string {
  const withoutImageDataUrls = value.replace(IMAGE_DATA_URL, "").trim();
  return isClearlyBase64Binary(withoutImageDataUrls)
    ? ""
    : withoutImageDataUrls;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return sanitizeString(content);
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (isImageValue(part)) return "";
      if (isRecord(part) && typeof part.text === "string") {
        return sanitizeString(part.text);
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function stringifyValue(value: unknown): string {
  if (typeof value === "string") return sanitizeString(value);
  if (value === null || value === undefined) return "";
  try {
    return (
      JSON.stringify(value, (_key, nestedValue) => {
        if (isBase64ImageSource(nestedValue)) return undefined;
        if (isImageValue(nestedValue))
          return readableImageMetadata(nestedValue);
        if (typeof nestedValue === "string") {
          return sanitizeString(nestedValue) || undefined;
        }
        return nestedValue;
      }) ?? ""
    );
  } catch {
    return String(value);
  }
}

/** Searchable text of one projected message, without image payloads. */
export function searchableMessageText(message: StoredMessage): string {
  const localMessage = message as StoredMessage & {
    message_type?: string;
    content?: unknown;
    reasoning?: string;
    summary?: string;
    tool_call?: { name?: string; arguments?: string };
    tool_calls?: Array<{ name?: string; arguments?: string }>;
    tool_return?: unknown;
    func_response?: unknown;
  };
  const toolCalls = Array.isArray(localMessage.tool_calls)
    ? localMessage.tool_calls
    : localMessage.tool_call
      ? [localMessage.tool_call]
      : [];
  return [
    localMessage.message_type,
    textFromContent(localMessage.content),
    localMessage.reasoning,
    localMessage.summary,
    ...toolCalls.flatMap((call) => [call.name, call.arguments]),
    stringifyValue(localMessage.tool_return),
    stringifyValue(localMessage.func_response),
  ]
    .filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    )
    .join("\n");
}

/**
 * The tool call ID of a `letta messages search` command, which the official
 * search demotes (together with its result) so recall does not find itself.
 */
export function searchCommandToolCallId(
  message: StoredMessage,
): string | undefined {
  const candidate = message as StoredMessage & {
    message_type?: string;
    tool_call?: { tool_call_id?: string; name?: string; arguments?: string };
  };
  if (
    candidate.message_type === "approval_request_message" &&
    (candidate.tool_call?.name === "Bash" ||
      candidate.tool_call?.name === "exec_command") &&
    typeof candidate.tool_call.arguments === "string" &&
    /\bmessages\s+search\b/i.test(candidate.tool_call.arguments)
  ) {
    return candidate.tool_call.tool_call_id;
  }
  return undefined;
}

export function toolReturnCallId(message: StoredMessage): string | undefined {
  const candidate = message as StoredMessage & {
    message_type?: string;
    tool_call_id?: string;
  };
  return candidate.message_type === "tool_return_message"
    ? candidate.tool_call_id
    : undefined;
}
