import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { checkWorkspace } from "../documents";
import { renderContext } from "../domains";
import { atomicWrite, lstatOrUndefined, withLock } from "../files";
import { importLegacyState, type LegacyImportResult } from "../legacy-state";
import {
  rewriteMarkdownLinks,
  rewriteWorkspaceLinks,
  validateMarkdownLinks,
  type LinkChange,
  type RewriteReport,
} from "../links";
import { ensureWorkspace, writePlanId } from "../workspace";
import { MigrationCrashError, type MigrationCrashStep } from "./errors";
import { mergeGuide } from "./guide";
import { buildLiteralMoves, buildPathMoves, planMigration } from "./inventory";
import {
  backupRelativePath,
  findRollbackableRecord,
  makeRecordId,
  writeRecord,
  type CreatedRecord,
  type EditRecord,
  type MoveRecord,
  type RecordStatus,
  type StateImportRecord,
} from "./record";
import { backupAbsFor, oldPathForMove, restoreMigration } from "./restore";
import { isCheckScopePath, snapshotCheckScope, type CheckSnapshot } from "./scope";
import { refreshDomainSkill } from "./skill-refresh";
import type { DomainMigrationEntry, MigrationOptions, MigrationPlan } from "./types";

interface MutableRecord {
  schemaVersion: 1;
  recordId: string;
  createdAt: string;
  status: RecordStatus;
  backupPath: string;
  moves: MoveRecord[];
  edits: EditRecord[];
  created: CreatedRecord[];
  stateImport: StateImportRecord | null;
}

const abs = (root: string, rel: string): string => path.join(path.resolve(root), rel);

const relPosix = (root: string, target: string): string =>
  path.relative(path.resolve(root), path.resolve(target)).replaceAll("\\", "/");

const persist = (root: string, record: MutableRecord): void => {
  writeRecord(root, { ...record });
};

const crashAfter = (options: MigrationOptions, step: MigrationCrashStep): void => {
  if (options.crashAfter === step) throw new MigrationCrashError(step);
};

const ensureDirRecorded = (root: string, directory: string, record: MutableRecord): void => {
  const rootAbs = path.resolve(root);
  const missing: string[] = [];
  let current = path.resolve(directory);
  for (;;) {
    const stat = lstatOrUndefined(current);
    if (stat !== undefined) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing to use non-directory path: ${current}`);
      }
      break;
    }
    if (current === rootAbs) break;
    missing.push(current);
    current = path.dirname(current);
  }
  for (const dir of missing.reverse()) {
    record.created.push({ path: relPosix(root, dir), kind: "dir" });
    persist(root, record);
    mkdirSync(dir);
  }
};

const ensureWorkspaceRecorded = (root: string, record: MutableRecord): void => {
  const ignoreAbs = abs(root, ".gitignore");
  const beforeIgnore =
    lstatOrUndefined(ignoreAbs)?.isFile() === true ? readFileSync(ignoreAbs, "utf8") : null;
  const markerAbs = abs(root, ".agents/nano-flow.json");
  const markerExisted = lstatOrUndefined(markerAbs) !== undefined;
  ensureWorkspace(root);
  const afterIgnore = readFileSync(ignoreAbs, "utf8");
  if (beforeIgnore !== afterIgnore) {
    if (beforeIgnore === null) {
      record.created.push({ path: ".gitignore", kind: "file", content: afterIgnore });
    } else {
      record.edits.push({
        oldPath: ".gitignore",
        newPath: ".gitignore",
        before: beforeIgnore,
        after: afterIgnore,
      });
    }
  }
  if (!markerExisted && lstatOrUndefined(markerAbs) !== undefined) {
    record.created.push({
      path: ".agents/nano-flow.json",
      kind: "file",
      content: readFileSync(markerAbs, "utf8"),
    });
  }
};

const applyLinkChanges = (
  root: string,
  changes: readonly LinkChange[],
  record: MutableRecord,
): void => {
  for (const change of changes) {
    const oldRel = relPosix(root, change.path);
    const newRel = relPosix(root, change.newFile);
    if (oldRel === ".agents/domains/GUIDE.md" && newRel === "AGENTS.md") continue;
    if (newRel === ".agents/CONTEXT-MAP.md") {
      record.created.push({ path: newRel, kind: "file", content: change.after });
      persist(root, record);
      ensureDirRecorded(root, path.dirname(change.newFile), record);
      atomicWrite(change.newFile, change.after);
      continue;
    }
    record.edits.push({
      oldPath: oldRel,
      newPath: newRel,
      before: change.before,
      after: change.after,
    });
    persist(root, record);
    ensureDirRecorded(root, path.dirname(change.newFile), record);
    atomicWrite(change.newFile, change.after);
  }
};

const moveRecorded = (
  root: string,
  record: MutableRecord,
  fromRel: string,
  toRel: string,
  kind: MoveRecord["kind"],
): void => {
  const fromAbs = backupAbsFor(root, record.backupPath, fromRel);
  const files: string[] = [];
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(directory, entry.name), rel);
      else files.push(rel);
    }
  };
  if (lstatOrUndefined(fromAbs)?.isDirectory() === true) walk(fromAbs, "");
  record.moves.push({ from: fromRel, to: toRel, kind, files: files.sort() });
  persist(root, record);
  ensureDirRecorded(root, path.dirname(abs(root, toRel)), record);
  renameSync(fromAbs, abs(root, toRel));
};

const movePlansAndDomains = (root: string, plan: MigrationPlan, record: MutableRecord): void => {
  for (const entry of plan.plans) {
    moveRecorded(root, record, entry.oldPath, entry.newPath, "plan");
  }
  for (const domain of plan.domains) {
    for (const item of domain.items) {
      if (item.action === "conflict") throw new Error(`Conflicting target: ${item.newPath}`);
      if (item.action !== "move") continue;
      moveRecorded(root, record, item.oldPath, item.newPath, "domain-doc");
    }
  }
};

const writeCreatedFile = (
  root: string,
  record: MutableRecord,
  rel: string,
  content: string,
): void => {
  record.created.push({ path: rel, kind: "file", content });
  persist(root, record);
  ensureDirRecorded(root, path.dirname(abs(root, rel)), record);
  atomicWrite(abs(root, rel), content);
};

const refreshDomainSkills = (root: string, plan: MigrationPlan, record: MutableRecord): void => {
  const moves = buildLiteralMoves(plan);
  for (const domain of plan.domains) {
    const directory = abs(root, domain.newPath);
    ensureDirRecorded(root, directory, record);
    const skillRel = `${domain.newPath}/SKILL.md`;
    const existing =
      lstatOrUndefined(abs(root, skillRel))?.isFile() === true
        ? readFileSync(abs(root, skillRel), "utf8")
        : undefined;
    const result = refreshDomainSkill({
      slug: domain.slug,
      displayName: domain.skillName,
      description: domain.skillDescription,
      existing,
      moves,
      hasAdr: domain.items.some((item) => item.name === "adr" && item.action !== "conflict"),
      hasWorkflows: domain.items.some(
        (item) => item.name === "workflows" && item.action !== "conflict",
      ),
    });
    if (existing === undefined) {
      writeCreatedFile(root, record, skillRel, result.content);
    } else if (result.changed) {
      record.edits.push({
        oldPath: skillRel,
        newPath: skillRel,
        before: existing,
        after: result.content,
      });
      persist(root, record);
      atomicWrite(abs(root, skillRel), result.content);
    }
    const contextRel = `${domain.newPath}/CONTEXT.md`;
    if (lstatOrUndefined(abs(root, contextRel)) === undefined) {
      writeCreatedFile(
        root,
        record,
        contextRel,
        renderContext({ name: domain.skillName, description: domain.skillDescription }),
      );
    }
  }
};

const insertPlanId = (content: string, id: string): string => {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom === "" ? content : content.slice(1);
  const match = /^---\r?\n/u.exec(body);
  if (match === null) return content;
  const eol = match[0].endsWith("\r\n") ? "\r\n" : "\n";
  return `${bom}${match[0]}id: ${id}${eol}${body.slice(match[0].length)}`;
};

const assignPlanIds = (
  root: string,
  plan: MigrationPlan,
  record: MutableRecord,
): Record<string, string> => {
  const mapping: Record<string, string> = {};
  for (const entry of plan.plans) {
    if (!entry.hasSpec) continue;
    if (entry.id !== null && entry.idSource === "existing") {
      mapping[entry.oldPath] = entry.id;
      continue;
    }
    const specRel = `${entry.newPath}/spec.md`;
    const specAbs = abs(root, specRel);
    const before = readFileSync(specAbs, "utf8");
    const id = entry.idSource === "legacy" && entry.id !== null ? entry.id : randomUUID();
    const after = insertPlanId(before, id);
    record.edits.push({ oldPath: `${entry.oldPath}/spec.md`, newPath: specRel, before, after });
    persist(root, record);
    writePlanId(specAbs, id);
    mapping[entry.oldPath] = id;
  }
  return mapping;
};

const mergeGuideIntoAgents = (
  root: string,
  plan: MigrationPlan,
  backupAbs: string,
  report: RewriteReport,
  record: MutableRecord,
): void => {
  if (plan.guide === null) return;
  const guideBackup = path.join(backupAbs, "GUIDE.md");
  if (lstatOrUndefined(guideBackup) === undefined) return;
  const guideChange = report.changes.find(
    (change: LinkChange): boolean => relPosix(root, change.path) === ".agents/domains/GUIDE.md",
  );
  let guideContent: string;
  if (guideChange !== undefined) guideContent = guideChange.after;
  else {
    const moves = buildPathMoves(root, plan);
    guideContent = rewriteMarkdownLinks(readFileSync(guideBackup, "utf8"), {
      file: abs(root, ".agents/domains/GUIDE.md"),
      newFile: abs(root, "AGENTS.md"),
      moves,
      root: path.resolve(root),
      exists: (target: string): boolean =>
        lstatOrUndefined(target) !== undefined ||
        lstatOrUndefined(backupAbsFor(root, record.backupPath, relPosix(root, target))) !==
          undefined,
    }).content;
  }
  const agentsAbs = abs(root, "AGENTS.md");
  const existing =
    lstatOrUndefined(agentsAbs)?.isFile() === true ? readFileSync(agentsAbs, "utf8") : null;
  const merge = mergeGuide(existing, guideContent);
  if (merge.action === "conflict") throw new Error(`AGENTS.md: ${merge.reason ?? "conflict"}`);
  if (merge.action === "none") return;
  if (existing === null) {
    writeCreatedFile(root, record, "AGENTS.md", merge.content);
    return;
  }
  record.edits.push({
    oldPath: "AGENTS.md",
    newPath: "AGENTS.md",
    before: existing,
    after: merge.content,
  });
  persist(root, record);
  atomicWrite(agentsAbs, merge.content);
};

const importLegacy = (
  root: string,
  options: MigrationOptions,
  planIdByOldPath: Record<string, string>,
  recordId: string,
): { record: StateImportRecord | null; result: LegacyImportResult | null } => {
  const bindingsPresent =
    options.bindingsFile !== undefined && lstatOrUndefined(options.bindingsFile) !== undefined;
  const dreamPresent =
    options.dreamFile !== undefined && lstatOrUndefined(options.dreamFile) !== undefined;
  if (!bindingsPresent && !dreamPresent) return { record: null, result: null };
  const result = importLegacyState({
    root,
    ...(bindingsPresent ? { bindingsFile: options.bindingsFile } : {}),
    ...(dreamPresent ? { dreamFile: options.dreamFile } : {}),
    planIdByOldPath,
    importId: recordId,
  });
  const stateRecord = result.written
    ? { importId: result.importId, written: true, backupFile: result.backupFile }
    : null;
  return { record: stateRecord, result };
};

const recordCheckFixes = (
  root: string,
  record: MutableRecord,
  snapshot: CheckSnapshot,
  changed: readonly string[],
): void => {
  const createdFiles = new Set(
    record.created
      .filter((item: CreatedRecord): boolean => item.kind === "file")
      .map((item: CreatedRecord): string => item.path),
  );
  const createdDirs = new Set(
    record.created
      .filter((item: CreatedRecord): boolean => item.kind === "dir")
      .map((item: CreatedRecord): string => item.path),
  );
  for (const rel of changed) {
    const scoped = rel.endsWith(".md") ? isCheckScopePath(rel) : isCheckScopePath(`${rel}/x.md`);
    if (!scoped) continue;
    const target = abs(root, rel);
    const stat = lstatOrUndefined(target);
    if (stat === undefined) continue;
    if (stat.isDirectory()) {
      if (!snapshot.dirs.has(rel) && !createdDirs.has(rel)) {
        record.created.push({ path: rel, kind: "dir" });
        createdDirs.add(rel);
      }
      continue;
    }
    if (!stat.isFile()) continue;
    const after = readFileSync(target, "utf8");
    const before = snapshot.files.get(rel);
    if (before === undefined) {
      if (!createdFiles.has(rel)) {
        record.created.push({ path: rel, kind: "file", content: after });
        createdFiles.add(rel);
      }
      continue;
    }
    if (before === after) continue;
    if (createdFiles.has(rel)) {
      const index = record.created.findIndex((item: CreatedRecord): boolean => item.path === rel);
      if (index !== -1) record.created[index] = { path: rel, kind: "file", content: after };
      continue;
    }
    record.edits.push({ oldPath: oldPathForMove(record, rel), newPath: rel, before, after });
  }
  persist(root, record);
};

const runCheckFix = (
  root: string,
  record: MutableRecord,
): { errors: readonly string[]; warnings: readonly string[]; changed: readonly string[] } => {
  const snapshot = snapshotCheckScope(root);
  const result = checkWorkspace(root, { fix: true });
  recordCheckFixes(root, record, snapshot, result.changed);
  const report = checkWorkspace(root, { fix: false });
  return { errors: report.errors, warnings: report.warnings, changed: result.changed };
};

const buildResult = (
  root: string,
  plan: MigrationPlan,
  record: MutableRecord,
  planIdByOldPath: Record<string, string>,
  report: RewriteReport,
  brokenCount: number,
  check: { errors: readonly string[]; warnings: readonly string[]; changed: readonly string[] },
  stateResult: LegacyImportResult | null,
): Record<string, unknown> => ({
  success: true,
  status: "migrated",
  migrated: true,
  recordId: record.recordId,
  root,
  summary: plan.summary,
  plans: plan.plans.map((entry) => ({
    domain: entry.domain,
    name: entry.name,
    oldLifecycle: entry.oldLifecycle,
    newLifecycle: entry.newLifecycle,
    oldPath: entry.oldPath,
    newPath: entry.newPath,
    id: planIdByOldPath[entry.oldPath] ?? entry.id,
    logOnly: entry.logOnly,
    hasSpec: entry.hasSpec,
    privateFiles: entry.privateFiles,
    artifacts: entry.artifacts,
    noteCount: entry.noteCount,
  })),
  domains: plan.domains.map((domain: DomainMigrationEntry) => ({
    domain: domain.domain,
    slug: domain.slug,
    oldPath: domain.oldPath,
    newPath: domain.newPath,
    skillFile: domain.skillFile,
    skillAction: domain.skillAction,
    skillHints: domain.skillHints,
    items: domain.items.map((item) => ({
      name: item.name,
      oldPath: item.oldPath,
      newPath: item.newPath,
      action: item.action,
    })),
  })),
  guide:
    plan.guide === null
      ? null
      : { source: plan.guide.source, target: plan.guide.target, action: plan.guide.action },
  preserved: plan.preserved,
  links: {
    checked: report.checked,
    rewrites: report.changes.reduce(
      (total: number, change: LinkChange): number => total + change.rewrites.length,
      0,
    ),
    broken: brokenCount,
    newBroken: report.newBroken.length,
  },
  state:
    stateResult === null
      ? null
      : {
          importId: stateResult.importId,
          written: stateResult.written,
          counts: stateResult.counts,
          warnings: stateResult.warnings,
        },
  check: { errors: check.errors, warnings: check.warnings, changed: check.changed },
  warnings: plan.warnings,
});

const executeLocked = (
  root: string,
  plan: MigrationPlan,
  options: MigrationOptions,
): Record<string, unknown> => {
  const recordId = makeRecordId();
  const backupRel = backupRelativePath(recordId);
  const backupAbs = abs(root, backupRel);
  const domainsAbs = abs(root, ".agents/domains");
  const record: MutableRecord = {
    schemaVersion: 1,
    recordId,
    createdAt: new Date().toISOString(),
    status: "applying",
    backupPath: backupRel,
    moves: [],
    edits: [],
    created: [],
    stateImport: null,
  };
  const moves = buildPathMoves(root, plan);
  const report = rewriteWorkspaceLinks(root, moves);
  try {
    const plansAbs = abs(root, ".agents/plans");
    if (lstatOrUndefined(plansAbs) === undefined) {
      record.created.push({ path: ".agents/plans", kind: "dir" });
      mkdirSync(plansAbs, { recursive: true });
    }
    ensureWorkspaceRecorded(root, record);
    persist(root, record);
    crashAfter(options, "workspace");
    mkdirSync(path.dirname(backupAbs), { recursive: true });
    renameSync(domainsAbs, backupAbs);
    persist(root, record);
    crashAfter(options, "backup");
    movePlansAndDomains(root, plan, record);
    crashAfter(options, "moves");
    applyLinkChanges(root, report.changes, record);
    crashAfter(options, "links");
    refreshDomainSkills(root, plan, record);
    crashAfter(options, "skills");
    const planIdByOldPath = assignPlanIds(root, plan, record);
    crashAfter(options, "ids");
    mergeGuideIntoAgents(root, plan, backupAbs, report, record);
    crashAfter(options, "guide");
    const check = runCheckFix(root, record);
    crashAfter(options, "check");
    const imported = importLegacy(root, options, planIdByOldPath, recordId);
    record.stateImport = imported.record;
    persist(root, record);
    crashAfter(options, "legacy-state");
    const linkCheck = validateMarkdownLinks(root);
    record.status = "applied";
    persist(root, record);
    return buildResult(
      root,
      plan,
      record,
      planIdByOldPath,
      report,
      linkCheck.broken.length,
      check,
      imported.result,
    );
  } catch (error) {
    if (error instanceof MigrationCrashError) throw error;
    try {
      restoreMigration(root, { ...record });
    } catch (rollbackError) {
      throw new Error(`Migration failed and rollback failed: ${String(rollbackError)}`, {
        cause: error,
      });
    }
    throw error;
  }
};

export const executeMigration = (
  root: string,
  options: MigrationOptions = {},
): Record<string, unknown> => {
  const resolvedRoot = path.resolve(root);
  const pre = planMigration(resolvedRoot, options);
  if (pre.status === "already-migrated") {
    return {
      success: true,
      status: "already-migrated",
      migrated: false,
      recordId: null,
      root: resolvedRoot,
      summary: pre.summary,
    };
  }
  if (pre.status === "blocked" || pre.errors.length > 0) {
    throw new Error(`Migration blocked: ${pre.errors.join("; ")}`);
  }
  return withLock(resolvedRoot, () => {
    const plan = planMigration(resolvedRoot, options);
    if (plan.status !== "ready" || plan.errors.length > 0) {
      throw new Error(`Migration blocked: ${plan.errors.join("; ")}`);
    }
    return executeLocked(resolvedRoot, plan, options);
  });
};

export const previewRollback = (root: string, recordId?: string): Record<string, unknown> => {
  const resolvedRoot = path.resolve(root);
  const record = findRollbackableRecord(resolvedRoot, recordId);
  return {
    success: true,
    root: resolvedRoot,
    recordId: record.recordId,
    createdAt: record.createdAt,
    status: record.status,
    alreadyRolledBack: record.status === "rolled-back",
    moves: record.moves.map((move) => ({ from: move.from, to: move.to, kind: move.kind })),
    edits: record.edits.map((edit) => ({ oldPath: edit.oldPath, newPath: edit.newPath })),
    created: record.created.map((item) => ({ path: item.path, kind: item.kind })),
    stateImport:
      record.stateImport === null
        ? null
        : { importId: record.stateImport.importId, written: record.stateImport.written },
  };
};

export const rollbackMigration = (
  root: string,
  options: { readonly recordId?: string } = {},
): Record<string, unknown> => {
  const resolvedRoot = path.resolve(root);
  findRollbackableRecord(resolvedRoot, options.recordId);
  return withLock(resolvedRoot, () => {
    const record = findRollbackableRecord(resolvedRoot, options.recordId);
    if (record.status === "rolled-back") {
      return {
        success: true,
        rolledBack: false,
        alreadyRolledBack: true,
        recordId: record.recordId,
        keptDirs: [],
      };
    }
    const restored = restoreMigration(resolvedRoot, record);
    return {
      success: true,
      rolledBack: true,
      alreadyRolledBack: false,
      recordId: record.recordId,
      keptDirs: restored.keptDirs,
      keptPrivateIgnore: restored.keptPrivateIgnore,
      restored: {
        moves: record.moves.length,
        edits: record.edits.length,
        created: record.created.length,
        stateImport: record.stateImport !== null,
      },
    };
  });
};
