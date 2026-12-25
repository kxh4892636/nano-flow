import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LegacyStateError } from "./errors";
import type { LegacyStateBinding, LegacyStateFile } from "./types";

export const LEGACY_LOCAL_DIR = ".agents/.local";
export const LEGACY_STATE_FILE = "legacy-state.json";
export const LEGACY_BACKUP_DIR = "legacy-state-backups";

export const legacyStatePath = (root: string): string =>
  join(resolve(root), LEGACY_LOCAL_DIR, LEGACY_STATE_FILE);

export const legacyBackupDir = (root: string): string =>
  join(resolve(root), LEGACY_LOCAL_DIR, LEGACY_BACKUP_DIR);

export const emptyLegacyState = (): LegacyStateFile => ({
  schemaVersion: 1,
  bindings: [],
  updatedAt: "",
});

export const serializeLegacyState = (state: LegacyStateFile): string =>
  `${JSON.stringify(state, null, 2)}\n`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toBinding = (value: unknown): LegacyStateBinding | null => {
  if (!isRecord(value)) return null;
  const planId = value["planId"];
  const fields = ["sessionId", "legacyPlanPath", "cwd", "boundAt", "source", "importedAt"] as const;
  if (value["origin"] !== "legacy" || value["host"] !== "dsh") return null;
  if (planId !== null && typeof planId !== "string") return null;
  const text: Record<string, string> = {};
  for (const field of fields) {
    const raw = value[field];
    if (typeof raw !== "string") return null;
    text[field] = raw;
  }
  return {
    origin: "legacy",
    host: "dsh",
    sessionId: text["sessionId"] ?? "",
    planId,
    legacyPlanPath: text["legacyPlanPath"] ?? "",
    cwd: text["cwd"] ?? "",
    boundAt: text["boundAt"] ?? "",
    source: text["source"] ?? "",
    importedAt: text["importedAt"] ?? "",
  };
};

export const validateLegacyState = (raw: unknown, file: string): LegacyStateFile => {
  if (!isRecord(raw) || raw["schemaVersion"] !== 1 || !Array.isArray(raw["bindings"]))
    throw new LegacyStateError("legacy-state-invalid", `本机旧状态文件结构无效: ${file}`);
  const bindings = raw["bindings"].map(toBinding);
  if (bindings.some((binding: LegacyStateBinding | null): boolean => binding === null))
    throw new LegacyStateError("legacy-state-invalid", `本机旧状态文件含无效绑定记录: ${file}`);
  return {
    schemaVersion: 1,
    bindings: bindings as LegacyStateBinding[],
    updatedAt: typeof raw["updatedAt"] === "string" ? raw["updatedAt"] : "",
  };
};

export const readLegacyState = (root: string): LegacyStateFile => {
  const file = legacyStatePath(root);
  if (!existsSync(file)) return emptyLegacyState();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LegacyStateError("legacy-state-invalid", `无法解析本机旧状态文件 ${file}: ${reason}`);
  }
  return validateLegacyState(raw, file);
};
