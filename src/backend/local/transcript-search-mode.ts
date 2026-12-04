import {
  localRuntimeConfigPath,
  readLocalRuntimeConfig,
} from "./runtime-config";

export const LOCAL_TRANSCRIPT_SEARCH_BACKEND_ENV =
  "LETTA_LOCAL_TRANSCRIPT_SEARCH_BACKEND";

export type LocalTranscriptSearchBackend = "legacy" | "sqlite";

const warnedResolutionFailures = new Set<string>();

function warnLegacyFallback(error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  const warning = `Unable to resolve the local transcript search backend: ${detail} Falling back to the official legacy search.`;
  if (warnedResolutionFailures.has(warning)) return;
  warnedResolutionFailures.add(warning);
  console.warn(warning);
}

function parseLocalTranscriptSearchBackend(
  value: unknown,
  source: string,
): LocalTranscriptSearchBackend {
  if (value === undefined || value === "legacy") {
    return "legacy";
  }
  if (value === "sqlite") return "sqlite";
  throw new Error(
    `${source} must be "legacy" or "sqlite" (received ${JSON.stringify(value)}).`,
  );
}

export function resolveLocalTranscriptSearchBackend(
  storageDir: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalTranscriptSearchBackend {
  try {
    const config = readLocalRuntimeConfig(storageDir);
    if (config.transcriptSearch !== undefined) {
      if (
        typeof config.transcriptSearch !== "object" ||
        config.transcriptSearch === null ||
        Array.isArray(config.transcriptSearch)
      ) {
        throw new Error(
          `${localRuntimeConfigPath(storageDir)} transcriptSearch must be a JSON object.`,
        );
      }
      const backend = (config.transcriptSearch as Record<string, unknown>)
        .backend;
      if (backend !== undefined) {
        return parseLocalTranscriptSearchBackend(
          backend,
          `${localRuntimeConfigPath(storageDir)} transcriptSearch.backend`,
        );
      }
    }
    const environmentValue = env[LOCAL_TRANSCRIPT_SEARCH_BACKEND_ENV];
    return parseLocalTranscriptSearchBackend(
      environmentValue === "" ? undefined : environmentValue,
      LOCAL_TRANSCRIPT_SEARCH_BACKEND_ENV,
    );
  } catch (error) {
    warnLegacyFallback(error);
    return "legacy";
  }
}
