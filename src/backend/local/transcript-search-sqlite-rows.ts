import { isRecord } from "@/utils/type-guards";
import {
  LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  type LocalTranscriptManifest,
  type LocalTranscriptMessageFormat,
} from "./local-transcript";
import {
  transcriptFormatFromManifest,
  transcriptMessageRow,
} from "./transcript-search";

/**
 * SQLite checkpoints may encounter an unversioned transcript over several
 * segments. Keep its format inference independent of the legacy search's
 * streaming query state, while sharing the official single-row parser.
 */
export function transcriptFormat(
  manifest: LocalTranscriptManifest | undefined,
  rows: readonly unknown[],
): LocalTranscriptMessageFormat | undefined {
  const declared = transcriptFormatFromManifest(manifest);
  if (declared) return declared;

  const firstDataRow = rows.find((row) =>
    Boolean(isRecord(row) && row.type !== "session"),
  );
  if (isRecord(firstDataRow) && "message" in firstDataRow) {
    return LOCAL_TRANSCRIPT_MESSAGE_FORMAT;
  }
  if (
    rows.some((row) =>
      Boolean(
        transcriptMessageRow(row, 0, LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT),
      ),
    )
  ) {
    return LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT;
  }
  return undefined;
}

/** Preserve physical row positions, including gaps left by skipped headers. */
export function transcriptMessageRows(
  rows: readonly unknown[],
  format: LocalTranscriptMessageFormat,
): Array<NonNullable<ReturnType<typeof transcriptMessageRow>>> {
  return rows.flatMap((row, sourceIndex) => {
    const parsed = transcriptMessageRow(row, sourceIndex, format);
    return parsed ? [parsed] : [];
  });
}
