import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { safeSegment } from "../files";
import { LegacyStateError } from "./errors";
import { dreamStatePath, readDreamLegacyEntries, readDreamStateRaw } from "./dream-state";
import { createLegacyPlanMapper } from "./plan-map";
import { readLegacyBindings, readLegacyDreamState } from "./read";
import { legacyStatePath, readLegacyState } from "./state-file";
import { isSameWorkspace } from "./workspace-match";
import type {
  LegacyBindingPreviewItem,
  LegacyDreamEntry,
  LegacyDreamPreviewItem,
  LegacyImportAction,
  LegacyImportCounts,
  LegacyImportOptions,
  LegacyImportPreview,
  LegacyPlanMapping,
  LegacyStateBinding,
  LegacyStateFile,
} from "./types";

type Mapper = (legacyPlanPath: string, cwd?: string) => LegacyPlanMapping;

const makeImportId = (now: string): string =>
  `${now.replace(/\D/gu, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;

interface BindingContext {
  readonly root: string;
  readonly state: LegacyStateFile;
  readonly mapper: Mapper;
  readonly sourceFile: string | null;
  readonly now: string;
  readonly warnings: string[];
}

interface BindingPreviewResult {
  readonly items: LegacyBindingPreviewItem[];
  readonly verifiedSessions: ReadonlySet<string>;
  readonly foreignSessions: ReadonlySet<string>;
  readonly conflictSessions: ReadonlySet<string>;
}

const previewBindings = (ctx: BindingContext): BindingPreviewResult => {
  const items: LegacyBindingPreviewItem[] = [];
  const localVerified = new Set<string>();
  const foreignSessions = new Set<string>();
  for (const binding of ctx.state.bindings) {
    if (binding.cwd.trim() === "") continue;
    if (isSameWorkspace(ctx.root, binding.cwd)) localVerified.add(binding.sessionId);
    else foreignSessions.add(binding.sessionId);
  }
  const conflictSessions = new Set<string>(
    [...localVerified].filter((sessionId: string): boolean => foreignSessions.has(sessionId)),
  );
  for (const sessionId of conflictSessions) localVerified.delete(sessionId);
  const verifiedSessions = new Set<string>(localVerified);
  if (ctx.sourceFile === null)
    return { items, verifiedSessions, foreignSessions, conflictSessions };
  const read = readLegacyBindings(ctx.sourceFile);
  ctx.warnings.push(...read.warnings);
  if (!read.exists) ctx.warnings.push(`旧绑定文件不存在，已跳过: ${ctx.sourceFile}`);
  let foreignCount = 0;
  let missingCwdCount = 0;
  let conflictCount = 0;
  for (const record of read.records) {
    if (record.cwd.trim() === "") {
      missingCwdCount += 1;
      items.push({
        sessionId: record.sessionId,
        legacyPlanPath: record.planPath,
        cwd: record.cwd,
        boundAt: record.boundAt,
        planId: null,
        planName: null,
        lifecycle: null,
        action: "skip",
        reason: "missing-cwd",
      });
      continue;
    }
    if (!isSameWorkspace(ctx.root, record.cwd)) {
      const conflict =
        localVerified.has(record.sessionId) || conflictSessions.has(record.sessionId);
      if (conflict) {
        conflictCount += 1;
        conflictSessions.add(record.sessionId);
        verifiedSessions.delete(record.sessionId);
      } else foreignCount += 1;
      foreignSessions.add(record.sessionId);
      items.push({
        sessionId: record.sessionId,
        legacyPlanPath: record.planPath,
        cwd: record.cwd,
        boundAt: record.boundAt,
        planId: null,
        planName: null,
        lifecycle: null,
        action: "skip",
        reason: conflict ? "workspace-conflict" : "foreign-workspace",
      });
      continue;
    }
    if (conflictSessions.has(record.sessionId) || foreignSessions.has(record.sessionId)) {
      conflictCount += 1;
      conflictSessions.add(record.sessionId);
      verifiedSessions.delete(record.sessionId);
      items.push({
        sessionId: record.sessionId,
        legacyPlanPath: record.planPath,
        cwd: record.cwd,
        boundAt: record.boundAt,
        planId: null,
        planName: null,
        lifecycle: null,
        action: "skip",
        reason: "workspace-conflict",
      });
      continue;
    }
    verifiedSessions.add(record.sessionId);
    const mapping = ctx.mapper(record.planPath, record.cwd);
    const planId = mapping.status === "mapped" ? (mapping.planId ?? null) : null;
    const existing = ctx.state.bindings.find(
      (binding: LegacyStateBinding): boolean =>
        binding.sessionId === record.sessionId &&
        binding.legacyPlanPath === record.planPath &&
        binding.boundAt === record.boundAt,
    );
    const base = {
      sessionId: record.sessionId,
      legacyPlanPath: record.planPath,
      cwd: record.cwd,
      boundAt: record.boundAt,
      planName: mapping.planName ?? null,
      lifecycle: mapping.lifecycle ?? null,
    };
    if (existing && existing.planId !== null && planId !== null && existing.planId !== planId) {
      items.push({ ...base, planId: existing.planId, action: "skip", reason: "plan-id-conflict" });
      continue;
    }
    const reason = mapping.status === "mapped" ? "missing-log-path" : mapping.reason;
    if (existing && (existing.planId !== null || planId === null)) {
      items.push({
        ...base,
        planId: existing.planId,
        action: "unchanged",
        ...(reason !== undefined && { reason }),
      });
      continue;
    }
    const next: LegacyStateBinding = {
      origin: "legacy",
      host: "dsh",
      sessionId: record.sessionId,
      planId,
      legacyPlanPath: record.planPath,
      cwd: record.cwd,
      boundAt: record.boundAt,
      source: ctx.sourceFile,
      importedAt: ctx.now,
    };
    items.push({
      ...base,
      planId,
      action: existing ? "update" : "add",
      ...(reason !== undefined && { reason }),
      record: next,
    });
  }
  if (foreignCount > 0)
    ctx.warnings.push(`旧绑定表跳过 ${foreignCount} 条 cwd 不属于当前工作区的记录`);
  if (missingCwdCount > 0)
    ctx.warnings.push(`旧绑定表跳过 ${missingCwdCount} 条缺少 cwd、无法确认工作区的记录`);
  if (conflictCount > 0)
    ctx.warnings.push(`旧绑定表/本机状态有 ${conflictCount} 条同一会话的跨工作区矛盾证据，已跳过`);
  return { items, verifiedSessions, foreignSessions, conflictSessions };
};

interface DreamContext {
  readonly mapper: Mapper;
  readonly existing: readonly LegacyDreamEntry[];
  readonly sourceFile: string | null;
  readonly verifiedSessions: ReadonlySet<string>;
  readonly foreignSessions: ReadonlySet<string>;
  readonly conflictSessions: ReadonlySet<string>;
  readonly warnings: string[];
}

const previewDream = (ctx: DreamContext): LegacyDreamPreviewItem[] => {
  if (ctx.sourceFile === null) return [];
  const read = readLegacyDreamState(ctx.sourceFile);
  ctx.warnings.push(...read.warnings);
  if (!read.exists) ctx.warnings.push(`旧 Dream 游标文件不存在，已跳过: ${ctx.sourceFile}`);
  const items: LegacyDreamPreviewItem[] = [];
  let foreignCount = 0;
  let unverifiedCount = 0;
  let conflictCount = 0;
  for (const plan of read.plans) {
    const mapping = ctx.mapper(plan.planPath);
    const mappedId = mapping.status === "mapped" ? (mapping.planId ?? null) : null;
    const existingEntry = ctx.existing.find(
      (entry: LegacyDreamEntry): boolean => entry.originalPlanPath === plan.planPath,
    );
    for (const session of plan.sessions) {
      const existingSession = existingEntry?.sessions[session.sessionId];
      const updatedAt = session.updatedAt ?? existingSession?.updatedAt ?? null;
      if (ctx.conflictSessions.has(session.sessionId)) {
        conflictCount += 1;
        items.push({
          originalPlanPath: plan.planPath,
          planId: mappedId ?? existingEntry?.planId ?? null,
          planName:
            mappedId !== null ? (mapping.planName ?? null) : (existingEntry?.planName ?? null),
          lifecycle:
            mappedId !== null ? (mapping.lifecycle ?? null) : (existingEntry?.lifecycle ?? null),
          sessionId: session.sessionId,
          lastTurn: session.lastTurn,
          updatedAt,
          action: "skip",
          reason: "workspace-conflict",
        });
        continue;
      }
      if (!ctx.verifiedSessions.has(session.sessionId)) {
        const foreign = ctx.foreignSessions.has(session.sessionId);
        if (foreign) foreignCount += 1;
        else unverifiedCount += 1;
        items.push({
          originalPlanPath: plan.planPath,
          planId: mappedId ?? existingEntry?.planId ?? null,
          planName:
            mappedId !== null ? (mapping.planName ?? null) : (existingEntry?.planName ?? null),
          lifecycle:
            mappedId !== null ? (mapping.lifecycle ?? null) : (existingEntry?.lifecycle ?? null),
          sessionId: session.sessionId,
          lastTurn: session.lastTurn,
          updatedAt,
          action: "skip",
          reason: foreign ? "foreign-workspace" : "workspace-unverified",
        });
        continue;
      }
      if (
        existingEntry &&
        existingEntry.planId !== null &&
        mappedId !== null &&
        existingEntry.planId !== mappedId
      ) {
        items.push({
          originalPlanPath: plan.planPath,
          planId: existingEntry.planId,
          planName: existingEntry.planName,
          lifecycle: existingEntry.lifecycle,
          sessionId: session.sessionId,
          lastTurn: session.lastTurn,
          updatedAt,
          action: "skip",
          reason: "plan-id-conflict",
        });
        continue;
      }
      const metadataFill =
        mappedId !== null && existingEntry !== undefined && existingEntry.planId === null;
      const sessionChanged =
        existingSession === undefined || session.lastTurn > existingSession.lastTurn;
      const action: LegacyImportAction =
        existingEntry === undefined || existingSession === undefined
          ? "add"
          : sessionChanged || metadataFill
            ? "update"
            : "unchanged";
      const reason = mapping.status === "mapped" ? undefined : mapping.reason;
      items.push({
        originalPlanPath: plan.planPath,
        planId: mappedId ?? existingEntry?.planId ?? null,
        planName:
          mappedId !== null ? (mapping.planName ?? null) : (existingEntry?.planName ?? null),
        lifecycle:
          mappedId !== null ? (mapping.lifecycle ?? null) : (existingEntry?.lifecycle ?? null),
        sessionId: session.sessionId,
        lastTurn: session.lastTurn,
        updatedAt,
        action,
        ...(reason !== undefined && { reason }),
      });
    }
  }
  if (foreignCount > 0)
    ctx.warnings.push(`旧 Dream 游标跳过 ${foreignCount} 个属于其他工作区的会话`);
  if (unverifiedCount > 0)
    ctx.warnings.push(
      `旧 Dream 游标跳过 ${unverifiedCount} 个无法确认属于当前工作区的会话（旧游标无工作区标识，且旧绑定表无当前工作区记录）`,
    );
  if (conflictCount > 0)
    ctx.warnings.push(`旧 Dream 游标跳过 ${conflictCount} 个存在跨工作区矛盾证据的会话`);
  return items;
};

const countActions = (
  items: readonly { readonly action: LegacyImportAction }[],
): LegacyImportCounts => {
  const counts = { add: 0, update: 0, unchanged: 0, skip: 0 };
  for (const item of items) counts[item.action] += 1;
  return counts;
};

export const previewLegacyImport = (options: LegacyImportOptions): LegacyImportPreview => {
  const root = resolve(options.root);
  const now = options.now ?? new Date().toISOString();
  const importId = options.importId?.trim() || makeImportId(now);
  safeSegment(importId);
  const bindingsFile = options.bindingsFile?.trim() || null;
  const dreamFile = options.dreamFile?.trim() || null;
  if (bindingsFile === null && dreamFile === null)
    throw new LegacyStateError(
      "no-source",
      "必须显式提供旧绑定表或旧 Dream 游标文件路径，不自动读取用户家目录",
    );
  const state = readLegacyState(root);
  const dreamRaw = readDreamStateRaw(root);
  const warnings: string[] = [];
  const mapper = createLegacyPlanMapper(root, options.planIdByOldPath);
  const bindingPreview = previewBindings({
    root,
    state,
    mapper,
    sourceFile: bindingsFile,
    now,
    warnings,
  });
  const dream = previewDream({
    mapper,
    existing: readDreamLegacyEntries(dreamRaw),
    sourceFile: dreamFile,
    verifiedSessions: bindingPreview.verifiedSessions,
    foreignSessions: bindingPreview.foreignSessions,
    conflictSessions: bindingPreview.conflictSessions,
    warnings,
  });
  const bindings = bindingPreview.items;
  const counts = countActions([...bindings, ...dream]);
  return {
    root,
    importId,
    now,
    sources: { bindingsFile, dreamFile },
    bindings,
    dream,
    warnings,
    counts,
    changed: counts.add + counts.update > 0,
    stateFile: legacyStatePath(root),
    dreamStateFile: dreamStatePath(root),
  };
};
