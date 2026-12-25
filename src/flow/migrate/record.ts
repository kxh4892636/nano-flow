import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { atomicWrite, isMissingError, lstatOrUndefined, safeSegment } from "../files";

export type MoveKind = "plan" | "domain-doc";
export type RecordStatus = "applying" | "applied" | "rolled-back";

export interface MoveRecord {
  readonly from: string;
  readonly to: string;
  readonly kind: MoveKind;
  readonly files?: readonly string[];
}

export interface EditRecord {
  readonly oldPath: string;
  readonly newPath: string;
  readonly before: string;
  readonly after: string;
}

export interface CreatedRecord {
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly content?: string;
}

export interface StateImportRecord {
  readonly importId: string;
  readonly written: boolean;
  readonly backupFile: string | null;
}

export interface MigrationRecord {
  readonly schemaVersion: 1;
  readonly recordId: string;
  readonly createdAt: string;
  readonly status: RecordStatus;
  readonly rolledBackAt?: string;
  readonly backupPath: string;
  readonly moves: readonly MoveRecord[];
  readonly edits: readonly EditRecord[];
  readonly created: readonly CreatedRecord[];
  readonly stateImport: StateImportRecord | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const checkedRecordId = (recordId: string): string => safeSegment(recordId.trim());

export const migrateLocalDir = (root: string): string =>
  path.join(path.resolve(root), ".agents", ".local", "migrate");

export const recordFilePath = (root: string, recordId: string): string =>
  path.join(migrateLocalDir(root), `${checkedRecordId(recordId)}.json`);

export const backupRelativePath = (recordId: string): string =>
  `.agents/.local/migrate/${checkedRecordId(recordId)}/domains`;

export const makeRecordId = (now: Date = new Date()): string => {
  const stamp = now
    .toISOString()
    .replace(/[-:TZ.]/gu, "")
    .slice(0, 14);
  return `${stamp}-${randomUUID().slice(0, 8)}`;
};

export const assertRelativePath = (root: string, rel: unknown, label: string): string => {
  if (typeof rel !== "string" || rel.trim() === "") {
    throw new Error(`Migration record ${label} is not a valid relative path: ${String(rel)}`);
  }
  const normalized = rel.replaceAll("\\", "/");
  if (
    path.isAbsolute(rel) ||
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    normalized.split("/").some((segment: string): boolean => segment === ".." || segment === ".")
  ) {
    throw new Error(`Migration record ${label} escapes workspace: ${rel}`);
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, rel);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Migration record ${label} escapes workspace: ${rel}`);
  }
  return resolved;
};

const expectString = (value: unknown, label: string): string => {
  if (typeof value !== "string") throw new Error(`Migration record ${label} must be a string`);
  return value;
};

const validateMoves = (root: string, raw: unknown): MoveRecord[] => {
  if (!Array.isArray(raw)) throw new Error("Migration record moves must be an array");
  return raw.map((item: unknown, index: number): MoveRecord => {
    if (!isRecord(item)) throw new Error(`Migration record moves[${index}] must be an object`);
    const from = expectString(item["from"], `moves[${index}].from`);
    const to = expectString(item["to"], `moves[${index}].to`);
    assertRelativePath(root, from, `moves[${index}].from`);
    assertRelativePath(root, to, `moves[${index}].to`);
    const filesRaw = item["files"];
    if (filesRaw !== undefined && !Array.isArray(filesRaw)) {
      throw new Error(`Migration record moves[${index}].files must be an array`);
    }
    const files = (filesRaw ?? []).map((file: unknown, fileIndex: number): string => {
      const value = expectString(file, `moves[${index}].files[${fileIndex}]`);
      assertRelativePath(root, value, `moves[${index}].files[${fileIndex}]`);
      return value;
    });
    const kind = item["kind"];
    if (kind !== "plan" && kind !== "domain-doc") {
      throw new Error(`Migration record moves[${index}].kind is invalid: ${String(kind)}`);
    }
    return files.length > 0 ? { from, to, kind, files } : { from, to, kind };
  });
};

const validateEdits = (root: string, raw: unknown): EditRecord[] => {
  if (!Array.isArray(raw)) throw new Error("Migration record edits must be an array");
  return raw.map((item: unknown, index: number): EditRecord => {
    if (!isRecord(item)) throw new Error(`Migration record edits[${index}] must be an object`);
    const oldPath = expectString(item["oldPath"], `edits[${index}].oldPath`);
    const newPath = expectString(item["newPath"], `edits[${index}].newPath`);
    assertRelativePath(root, oldPath, `edits[${index}].oldPath`);
    assertRelativePath(root, newPath, `edits[${index}].newPath`);
    return {
      oldPath,
      newPath,
      before: expectString(item["before"], `edits[${index}].before`),
      after: expectString(item["after"], `edits[${index}].after`),
    };
  });
};

const validateCreated = (root: string, raw: unknown): CreatedRecord[] => {
  if (!Array.isArray(raw)) throw new Error("Migration record created must be an array");
  return raw.map((item: unknown, index: number): CreatedRecord => {
    if (!isRecord(item)) throw new Error(`Migration record created[${index}] must be an object`);
    const target = expectString(item["path"], `created[${index}].path`);
    assertRelativePath(root, target, `created[${index}].path`);
    const kind = item["kind"];
    if (kind !== "file" && kind !== "dir") {
      throw new Error(`Migration record created[${index}].kind is invalid: ${String(kind)}`);
    }
    const content = item["content"];
    if (content !== undefined && typeof content !== "string") {
      throw new Error(`Migration record created[${index}].content must be a string`);
    }
    return content === undefined ? { path: target, kind } : { path: target, kind, content };
  });
};

const validateStateImport = (raw: unknown): StateImportRecord | null => {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw new Error("Migration record stateImport must be an object or null");
  const importId = expectString(raw["importId"], "stateImport.importId");
  checkedRecordId(importId);
  const written = raw["written"];
  if (typeof written !== "boolean")
    throw new Error("Migration record stateImport.written must be boolean");
  const backupFile = raw["backupFile"];
  if (backupFile !== null && typeof backupFile !== "string") {
    throw new Error("Migration record stateImport.backupFile must be a string or null");
  }
  return { importId, written, backupFile };
};

export const validateRecord = (
  root: string,
  raw: unknown,
  expectedId?: string,
): MigrationRecord => {
  if (!isRecord(raw)) throw new Error("Migration record must be an object");
  if (raw["schemaVersion"] !== 1) throw new Error("Migration record schemaVersion must be 1");
  const recordId = checkedRecordId(expectString(raw["recordId"], "recordId"));
  if (expectedId !== undefined && recordId !== expectedId) {
    throw new Error(`Migration record id mismatch: ${recordId} != ${expectedId}`);
  }
  const status = raw["status"];
  if (status !== "applying" && status !== "applied" && status !== "rolled-back") {
    throw new Error(`Migration record status is invalid: ${String(status)}`);
  }
  const backupPath = expectString(raw["backupPath"], "backupPath");
  assertRelativePath(root, backupPath, "backupPath");
  if (!backupPath.replaceAll("\\", "/").startsWith(".agents/.local/migrate/")) {
    throw new Error(
      `Migration record backupPath must be under .agents/.local/migrate/: ${backupPath}`,
    );
  }
  const rolledBackAt = raw["rolledBackAt"];
  if (rolledBackAt !== undefined && typeof rolledBackAt !== "string") {
    throw new Error("Migration record rolledBackAt must be a string");
  }
  return {
    schemaVersion: 1,
    recordId,
    createdAt: expectString(raw["createdAt"], "createdAt"),
    status,
    ...(rolledBackAt === undefined ? {} : { rolledBackAt }),
    backupPath,
    moves: validateMoves(root, raw["moves"]),
    edits: validateEdits(root, raw["edits"]),
    created: validateCreated(root, raw["created"]),
    stateImport: validateStateImport(raw["stateImport"]),
  };
};

export const writeRecord = (root: string, record: MigrationRecord): void => {
  const validated = validateRecord(root, record);
  atomicWrite(recordFilePath(root, validated.recordId), `${JSON.stringify(validated, null, 2)}\n`);
};

export const readRecord = (root: string, recordId: string): MigrationRecord | null => {
  const id = checkedRecordId(recordId);
  const file = recordFilePath(root, id);
  if (lstatOrUndefined(file) === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid migration record ${file}: ${reason}`);
  }
  try {
    return validateRecord(root, parsed, id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid migration record ${file}: ${reason}`);
  }
};

export const listRecords = (root: string): MigrationRecord[] => {
  let names: string[];
  try {
    names = readdirSync(migrateLocalDir(root));
  } catch (error) {
    if (isMissingError(error)) return [];
    throw error;
  }
  const records: MigrationRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = readRecord(root, name.slice(0, -5));
      if (record !== null) records.push(record);
    } catch {
      // Invalid record files are skipped; explicit rollback by id reports them.
    }
  }
  return records.sort((left: MigrationRecord, right: MigrationRecord): number =>
    right.recordId.localeCompare(left.recordId),
  );
};

export const pendingApplyingRecord = (root: string): MigrationRecord | undefined =>
  listRecords(root).find((record: MigrationRecord): boolean => record.status === "applying");

export const findRollbackableRecord = (root: string, recordId?: string): MigrationRecord => {
  if (recordId !== undefined && recordId.trim() !== "") {
    const record = readRecord(root, recordId.trim());
    if (record === null) throw new Error(`Migration record not found: ${recordId}`);
    return record;
  }
  const latest = listRecords(root).find(
    (record: MigrationRecord): boolean => record.status !== "rolled-back",
  );
  if (latest === undefined) throw new Error("No applied migration record found");
  return latest;
};

export const removeRecordDir = (root: string, recordId: string): void => {
  rmSync(path.join(migrateLocalDir(root), checkedRecordId(recordId)), {
    force: true,
    recursive: true,
  });
};
