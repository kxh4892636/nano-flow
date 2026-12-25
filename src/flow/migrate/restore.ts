import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { atomicWrite, lstatOrUndefined } from "../files";
import { LegacyStateError, rollbackLegacyImport } from "../legacy-state";
import { MigrationConflictError } from "./errors";
import {
  assertRelativePath,
  readRecord,
  removeRecordDir,
  writeRecord,
  type CreatedRecord,
  type EditRecord,
  type MigrationRecord,
  type MoveRecord,
} from "./record";

export const domainsPrefix = ".agents/domains/";

export const absInside = (root: string, rel: string): string =>
  assertRelativePath(root, rel, "path");

export const backupAbsFor = (root: string, backupRel: string, oldRel: string): string => {
  const suffix = oldRel.startsWith(domainsPrefix) ? oldRel.slice(domainsPrefix.length) : oldRel;
  return absInside(root, path.posix.join(backupRel, suffix));
};

export const oldPathForMove = (
  record: { readonly moves: readonly MoveRecord[] },
  rel: string,
): string => {
  for (const move of record.moves) {
    if (rel === move.to) return move.from;
    if (rel.startsWith(`${move.to}/`)) return `${move.from}${rel.slice(move.to.length)}`;
  }
  return rel;
};

const currentPathForMove = (
  record: { readonly moves: readonly MoveRecord[] },
  rel: string,
): string => {
  for (const move of record.moves) {
    if (rel === move.from) return move.to;
    if (rel.startsWith(`${move.from}/`)) return `${move.to}${rel.slice(move.from.length)}`;
  }
  return rel;
};

const readIfFile = (file: string): string | null => {
  const stat = lstatOrUndefined(file);
  return stat?.isFile() === true ? readFileSync(file, "utf8") : null;
};

const validateEdits = (root: string, record: MigrationRecord): void => {
  const grouped = new Map<string, EditRecord[]>();
  for (const edit of record.edits) {
    const list = grouped.get(edit.oldPath) ?? [];
    list.push(edit);
    grouped.set(edit.oldPath, list);
  }
  for (const [oldPath, edits] of grouped) {
    const currentRel = currentPathForMove(record, oldPath);
    const current = readIfFile(absInside(root, currentRel));
    if (current === null) throw new MigrationConflictError(`edit target missing: ${oldPath}`);
    const states = new Set<string>([
      edits[0]?.before ?? "",
      ...edits.map((e: EditRecord) => e.after),
    ]);
    if (!states.has(current))
      throw new MigrationConflictError(`${oldPath} changed after migration`);
  }
};

const validateCreated = (root: string, record: MigrationRecord): void => {
  for (const created of record.created) {
    if (created.kind !== "file") continue;
    const newAbs = absInside(root, created.path);
    const oldAbs = absInside(root, oldPathForMove(record, created.path));
    const existing = lstatOrUndefined(newAbs) !== undefined ? newAbs : oldAbs;
    const current = readIfFile(existing);
    if (current === null) continue;
    if (created.content !== undefined && current !== created.content) {
      throw new MigrationConflictError(`created file changed: ${created.path}`);
    }
  }
};

interface RestorePlan {
  readonly backupAbs: string;
  readonly domainsAbs: string;
  readonly backupExists: boolean;
}

const validateMoves = (root: string, record: MigrationRecord, backupExists: boolean): void => {
  const domainsExists =
    lstatOrUndefined(absInside(root, ".agents/domains"))?.isDirectory() === true;
  for (const move of record.moves) {
    if (lstatOrUndefined(absInside(root, move.to)) !== undefined) {
      for (const file of move.files ?? []) {
        if (lstatOrUndefined(absInside(root, path.posix.join(move.to, file))) === undefined) {
          throw new MigrationConflictError(`moved source missing: ${move.to}/${file}`);
        }
      }
      continue;
    }
    const oldExists = backupExists
      ? lstatOrUndefined(backupAbsFor(root, record.backupPath, move.from)) !== undefined
      : domainsExists && lstatOrUndefined(absInside(root, move.from)) !== undefined;
    if (!oldExists) throw new MigrationConflictError(`moved source missing: ${move.to}`);
  }
};

const validateRollback = (root: string, record: MigrationRecord): RestorePlan => {
  const backupAbs = absInside(root, record.backupPath);
  const backupStat = lstatOrUndefined(backupAbs);
  const backupExists = backupStat?.isDirectory() === true;
  if (backupStat !== undefined && !backupExists) {
    throw new MigrationConflictError(`backup path is not a directory: ${record.backupPath}`);
  }
  validateMoves(root, record, backupExists);
  validateEdits(root, record);
  validateCreated(root, record);
  return { backupAbs, domainsAbs: absInside(root, ".agents/domains"), backupExists };
};

const rollbackLegacyForRecord = (root: string, record: MigrationRecord): void => {
  try {
    rollbackLegacyImport({ root, importId: record.stateImport?.importId ?? record.recordId });
  } catch (error) {
    if (error instanceof LegacyStateError && error.code === "backup-not-found") return;
    const message = error instanceof Error ? error.message : String(error);
    throw new MigrationConflictError(`legacy state: ${message}`);
  }
};

const ensureLocalIgnored = (root: string): boolean => {
  const ignoreAbs = path.join(path.resolve(root), ".gitignore");
  const existing = readIfFile(ignoreAbs);
  const lines = (existing ?? "").split(/\r?\n/u).map((line: string): string => line.trim());
  const ignored = lines.some(
    (line: string): boolean =>
      line === "*.local" ||
      line === ".local" ||
      line === ".local/" ||
      line === "/.agents/.local" ||
      line === "/.agents/.local/" ||
      line === ".agents/.local" ||
      line === ".agents/.local/" ||
      /(^|\/)\.local\/?$/u.test(line),
  );
  if (ignored) return false;
  const prefix =
    existing === null || existing === "" || existing.endsWith("\n")
      ? (existing ?? "")
      : `${existing}\n`;
  atomicWrite(ignoreAbs, `${prefix}/.agents/.local/\n`);
  return true;
};

const removeLegacyBackup = (root: string, record: MigrationRecord): void => {
  const candidates = [
    record.stateImport?.backupFile ?? null,
    path.join(
      path.resolve(root),
      ".agents",
      ".local",
      "legacy-state-backups",
      `${record.stateImport?.importId ?? record.recordId}.json`,
    ),
  ];
  for (const candidate of candidates) {
    if (candidate === null) continue;
    const rel = path.relative(path.resolve(root), candidate);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (lstatOrUndefined(candidate)?.isFile() === true) rmSync(candidate, { force: true });
  }
};

const markRolledBack = (root: string, record: MigrationRecord): void => {
  const existing = readRecord(root, record.recordId);
  if (existing !== null) {
    writeRecord(root, {
      ...existing,
      status: "rolled-back",
      rolledBackAt: new Date().toISOString(),
    });
  }
  removeRecordDir(root, record.recordId);
};

export interface RestoreResult {
  readonly keptDirs: readonly string[];
  readonly keptPrivateIgnore: boolean;
}

export const restoreMigration = (root: string, record: MigrationRecord): RestoreResult => {
  const plan = validateRollback(root, record);
  rollbackLegacyForRecord(root, record);
  for (const move of [...record.moves].reverse()) {
    const fromAbs = absInside(root, move.to);
    if (lstatOrUndefined(fromAbs) === undefined) continue;
    const suffix = move.from.startsWith(domainsPrefix)
      ? move.from.slice(domainsPrefix.length)
      : move.from;
    const toAbs = plan.backupExists
      ? backupAbsFor(root, record.backupPath, move.from)
      : absInside(root, move.from);
    void suffix;
    mkdirSync(path.dirname(toAbs), { recursive: true });
    renameSync(fromAbs, toAbs);
  }
  if (plan.backupExists && lstatOrUndefined(plan.domainsAbs) === undefined) {
    renameSync(plan.backupAbs, plan.domainsAbs);
  }
  for (const edit of [...record.edits].reverse()) {
    atomicWrite(absInside(root, edit.oldPath), edit.before);
  }
  const keptDirs: string[] = [];
  for (const created of [...record.created].reverse()) {
    const rel = oldPathForMove(record, created.path);
    const target = absInside(root, rel);
    if (created.kind === "file") {
      if (lstatOrUndefined(target) !== undefined) rmSync(target, { force: true });
      continue;
    }
    if (lstatOrUndefined(target)?.isDirectory() !== true) continue;
    try {
      rmdirSync(target);
    } catch {
      keptDirs.push(rel);
    }
  }
  const keptPrivateIgnore = ensureLocalIgnored(root);
  removeLegacyBackup(root, record);
  markRolledBack(root, record);
  return { keptDirs, keptPrivateIgnore };
};

export type { CreatedRecord };
