import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWrite, safeSegment, withLock } from "../files";
import {
  dreamStatePath,
  mergeLegacyDreamState,
  readDreamStateRaw,
  serializeDreamState,
} from "./dream-state";
import { LegacyStateError } from "./errors";
import { previewLegacyImport } from "./preview";
import {
  legacyBackupDir,
  legacyStatePath,
  readLegacyState,
  serializeLegacyState,
  validateLegacyState,
} from "./state-file";
import type {
  LegacyBackupFile,
  LegacyBindingPreviewItem,
  LegacyDreamEntry,
  LegacyDreamPreviewItem,
  LegacyDreamSessionState,
  LegacyImportOptions,
  LegacyImportResult,
  LegacyRollbackOptions,
  LegacyRollbackResult,
  LegacyStateBinding,
  LegacyStateFile,
} from "./types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sha256 = (content: string): string => createHash("sha256").update(content).digest("hex");

const bindingKey = (binding: {
  readonly sessionId: string;
  readonly legacyPlanPath: string;
  readonly boundAt: string;
}): string => `${binding.sessionId}\u0000${binding.legacyPlanPath}\u0000${binding.boundAt}`;

const nextLegacyState = (
  current: LegacyStateFile,
  items: readonly LegacyBindingPreviewItem[],
  now: string,
): LegacyStateFile => {
  const map = new Map<string, LegacyStateBinding>();
  for (const binding of current.bindings) map.set(bindingKey(binding), binding);
  for (const item of items)
    if ((item.action === "add" || item.action === "update") && item.record !== undefined)
      map.set(bindingKey(item.record), item.record);
  const bindings = [...map.values()].sort((a, b) => bindingKey(a).localeCompare(bindingKey(b)));
  return { schemaVersion: 1, bindings, updatedAt: now };
};

interface MutableDreamEntry {
  originalPlanPath: string;
  planId: string | null;
  planName: string | null;
  lifecycle: string | null;
  sessions: Record<string, LegacyDreamSessionState>;
}

const dreamEntries = (items: readonly LegacyDreamPreviewItem[]): LegacyDreamEntry[] => {
  const map = new Map<string, MutableDreamEntry>();
  for (const item of items) {
    if (item.action !== "add" && item.action !== "update") continue;
    const entry: MutableDreamEntry = map.get(item.originalPlanPath) ?? {
      originalPlanPath: item.originalPlanPath,
      planId: item.planId,
      planName: item.planName,
      lifecycle: item.lifecycle,
      sessions: {},
    };
    entry.planId = item.planId ?? entry.planId;
    entry.planName = item.planName ?? entry.planName;
    entry.lifecycle = item.lifecycle ?? entry.lifecycle;
    entry.sessions[item.sessionId] = {
      lastTurn: item.lastTurn,
      ...(item.updatedAt !== null && { updatedAt: item.updatedAt }),
    };
    map.set(item.originalPlanPath, entry);
  }
  return [...map.values()];
};

const restoreFiles = (root: string, backup: LegacyBackupFile): void => {
  if (backup.written.legacyState) {
    const file = legacyStatePath(root);
    const before = backup.before.legacyState;
    const beforeHash = before === null ? null : sha256(serializeLegacyState(before));
    if (fileHash(file) !== beforeHash) {
      if (before === null) rmSync(file, { force: true });
      else atomicWrite(file, serializeLegacyState(before));
    }
  }
  if (backup.written.dreamState) {
    const file = dreamStatePath(root);
    const before = backup.before.dreamState;
    const beforeHash = before === null ? null : sha256(serializeDreamState(before));
    if (fileHash(file) !== beforeHash) {
      if (before === null) rmSync(file, { force: true });
      else atomicWrite(file, serializeDreamState(before));
    }
  }
};

export const importLegacyState = (options: LegacyImportOptions): LegacyImportResult => {
  const root = resolve(options.root);
  return withLock(root, (): LegacyImportResult => {
    const preview = previewLegacyImport({ ...options, root });
    const currentState = readLegacyState(root);
    if (!preview.changed)
      return {
        ...preview,
        backupFile: null,
        written: false,
        legacyStateWritten: false,
        dreamStateWritten: false,
        state: currentState,
      };
    const bindingsChanged = preview.bindings.some(
      (item: LegacyBindingPreviewItem): boolean =>
        item.action === "add" || item.action === "update",
    );
    const dreamChanged = preview.dream.some(
      (item: LegacyDreamPreviewItem): boolean => item.action === "add" || item.action === "update",
    );
    const nextState = bindingsChanged
      ? nextLegacyState(currentState, preview.bindings, preview.now)
      : currentState;
    const currentDreamRaw = readDreamStateRaw(root);
    const nextDreamRaw =
      dreamChanged && preview.sources.dreamFile !== null
        ? mergeLegacyDreamState(currentDreamRaw, dreamEntries(preview.dream), {
            sourceFile: preview.sources.dreamFile,
            importedAt: preview.now,
          })
        : currentDreamRaw;
    const stateFile = legacyStatePath(root);
    const legacyContent = bindingsChanged ? serializeLegacyState(nextState) : null;
    const dreamContent =
      dreamChanged && nextDreamRaw !== null ? serializeDreamState(nextDreamRaw) : null;
    const backupFile = join(legacyBackupDir(root), `${safeSegment(preview.importId)}.json`);
    if (existsSync(backupFile))
      throw new LegacyStateError("backup-exists", `导入备份已存在: ${backupFile}`);
    const backup: LegacyBackupFile = {
      schemaVersion: 1,
      importId: preview.importId,
      createdAt: preview.now,
      before: {
        legacyState: bindingsChanged && existsSync(stateFile) ? currentState : null,
        dreamState: dreamChanged ? currentDreamRaw : null,
      },
      afterHash: {
        legacyState: legacyContent === null ? null : sha256(legacyContent),
        dreamState: dreamContent === null ? null : sha256(dreamContent),
      },
      written: { legacyState: bindingsChanged, dreamState: dreamChanged },
      status: "applied",
    };
    atomicWrite(backupFile, `${JSON.stringify(backup, null, 2)}\n`);
    try {
      if (legacyContent !== null) atomicWrite(stateFile, legacyContent);
      if (dreamContent !== null) atomicWrite(dreamStatePath(root), dreamContent);
    } catch (error) {
      restoreFiles(root, backup);
      throw error;
    }
    return {
      ...preview,
      backupFile,
      written: true,
      legacyStateWritten: bindingsChanged,
      dreamStateWritten: dreamChanged,
      state: nextState,
    };
  });
};

const isHashOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const readBackup = (file: string): LegacyBackupFile => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LegacyStateError("backup-invalid", `无法解析导入备份 ${file}: ${reason}`);
  }
  if (
    !isRecord(raw) ||
    raw["schemaVersion"] !== 1 ||
    typeof raw["importId"] !== "string" ||
    typeof raw["createdAt"] !== "string" ||
    (raw["status"] !== "applied" && raw["status"] !== "rolled-back")
  )
    throw new LegacyStateError("backup-invalid", `导入备份结构无效: ${file}`);
  const before = isRecord(raw["before"]) ? raw["before"] : null;
  const afterHash = isRecord(raw["afterHash"]) ? raw["afterHash"] : null;
  const written = isRecord(raw["written"]) ? raw["written"] : null;
  if (
    before === null ||
    afterHash === null ||
    written === null ||
    typeof written["legacyState"] !== "boolean" ||
    typeof written["dreamState"] !== "boolean" ||
    !isHashOrNull(afterHash["legacyState"]) ||
    !isHashOrNull(afterHash["dreamState"])
  )
    throw new LegacyStateError("backup-invalid", `导入备份字段不完整: ${file}`);
  const legacyState =
    before["legacyState"] === null ? null : validateLegacyState(before["legacyState"], file);
  const dreamStateRaw = before["dreamState"];
  if (dreamStateRaw !== null && !isRecord(dreamStateRaw))
    throw new LegacyStateError("backup-invalid", `导入备份的 Dream 快照无效: ${file}`);
  const rolledBackAt = typeof raw["rolledBackAt"] === "string" ? raw["rolledBackAt"] : undefined;
  return {
    schemaVersion: 1,
    importId: raw["importId"],
    createdAt: raw["createdAt"],
    before: { legacyState, dreamState: dreamStateRaw as Record<string, unknown> | null },
    afterHash: {
      legacyState: afterHash["legacyState"],
      dreamState: afterHash["dreamState"],
    },
    written: {
      legacyState: written["legacyState"],
      dreamState: written["dreamState"],
    },
    status: raw["status"],
    ...(rolledBackAt !== undefined && { rolledBackAt }),
  };
};

const fileHash = (file: string): string | null =>
  existsSync(file) ? sha256(readFileSync(file, "utf8")) : null;

const beforeHashOf = (
  backup: LegacyBackupFile,
  key: "legacyState" | "dreamState",
): string | null => {
  if (key === "legacyState") {
    const before = backup.before.legacyState;
    return before === null ? null : sha256(serializeLegacyState(before));
  }
  const before = backup.before.dreamState;
  return before === null ? null : sha256(serializeDreamState(before));
};

const checkRollbackFile = (
  current: string | null,
  after: string | null,
  before: string | null,
  message: string,
): void => {
  if (current === after || current === before) return;
  throw new LegacyStateError("rollback-conflict", message);
};

const verifyCurrentHashes = (root: string, backup: LegacyBackupFile): void => {
  if (backup.written.legacyState)
    checkRollbackFile(
      fileHash(legacyStatePath(root)),
      backup.afterHash.legacyState,
      beforeHashOf(backup, "legacyState"),
      "本机旧状态已在本导入之后变化，拒绝覆盖；请先回滚后续导入",
    );
  if (backup.written.dreamState)
    checkRollbackFile(
      fileHash(dreamStatePath(root)),
      backup.afterHash.dreamState,
      beforeHashOf(backup, "dreamState"),
      "Dream 状态已在本导入之后变化，拒绝覆盖；请先回滚后续导入",
    );
};

const currentStateOrNull = (root: string): LegacyStateFile | null =>
  existsSync(legacyStatePath(root)) ? readLegacyState(root) : null;

export const rollbackLegacyImport = (options: LegacyRollbackOptions): LegacyRollbackResult => {
  const root = resolve(options.root);
  const importId = options.importId.trim();
  if (importId === "") throw new LegacyStateError("invalid-import-id", "importId 必填");
  const backupFile = join(legacyBackupDir(root), `${safeSegment(importId)}.json`);
  return withLock(root, (): LegacyRollbackResult => {
    if (!existsSync(backupFile))
      throw new LegacyStateError("backup-not-found", `找不到导入备份: ${backupFile}`);
    const backup = readBackup(backupFile);
    if (backup.status === "rolled-back")
      return {
        importId: backup.importId,
        restored: false,
        alreadyRolledBack: true,
        backupFile,
        state: currentStateOrNull(root),
      };
    verifyCurrentHashes(root, backup);
    restoreFiles(root, backup);
    const next: LegacyBackupFile = {
      ...backup,
      status: "rolled-back",
      rolledBackAt: options.now ?? new Date().toISOString(),
    };
    atomicWrite(backupFile, `${JSON.stringify(next, null, 2)}\n`);
    return {
      importId: backup.importId,
      restored: true,
      alreadyRolledBack: false,
      backupFile,
      state: currentStateOrNull(root),
    };
  });
};
