import { readFileSync } from "node:fs";
import { join } from "node:path";

export const LOCAL_RUNTIME_CONFIG_FILE = "runtime-config.json";

export type LocalRuntimeConfig = {
  transcriptSearch?: unknown;
  [key: string]: unknown;
};

export function localRuntimeConfigPath(storageDir: string): string {
  return join(storageDir, LOCAL_RUNTIME_CONFIG_FILE);
}

export function readLocalRuntimeConfig(storageDir: string): LocalRuntimeConfig {
  const path = localRuntimeConfigPath(storageDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw new Error(
      `Unable to read local runtime config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON in local runtime config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Local runtime config at ${path} must be a JSON object.`);
  }
  return value as LocalRuntimeConfig;
}
