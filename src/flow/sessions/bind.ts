import { randomUUID } from "node:crypto";
import path from "node:path";
import { withLock } from "../files";
import { isSameWorkspace, readLegacyState } from "../legacy-state";
import { ensureWorkspace, resolvePlan, type PlanRef } from "../workspace";
import {
  currentBinding,
  inspectLogPath,
  readBindings,
  relativePlanPath,
  rewritePlanLog,
  validateLogPath,
  writeBindings,
} from "./store";
import {
  BINDINGS_SCHEMA_VERSION,
  type BindingSegment,
  type BindingState,
  type BindAction,
  type BindPreview,
  type BindResult,
  type BindSessionInput,
  type BoundResult,
  type LegacyBindingEntry,
  type LegacyImportResult,
  type LegacyImportSkip,
  type PlanSummary,
} from "./types";

const hasForbiddenToken = (value: string): boolean =>
  [...value].some((character: string): boolean => {
    const code = character.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });

const requireToken = (label: string, value: string): string => {
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${label} must not be empty`);
  if (hasForbiddenToken(trimmed)) {
    throw new Error(`${label} must not contain whitespace or control characters`);
  }
  if (trimmed.length > 256) throw new Error(`${label} is too long`);
  return trimmed;
};

const requirePlanId = (plan: PlanRef): PlanRef => {
  if (plan.id === "") throw new Error(`Plan has no stable id: ${plan.dir}`);
  return plan;
};

const summarizePlan = (root: string, plan: PlanRef): PlanSummary => ({
  id: plan.id,
  name: plan.name,
  path: relativePlanPath(root, plan.dir),
  lifecycle: plan.lifecycle,
});

interface PlannedBind {
  readonly state: BindingState;
  readonly binding: BindingSegment;
  readonly previous: BindingSegment | undefined;
  readonly closed: BindingSegment | undefined;
  readonly changed: boolean;
  readonly action: BindAction;
}

const findActive = (
  segments: readonly BindingSegment[],
  agent: string,
  session: string,
): BindingSegment | undefined => {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (
      segment !== undefined &&
      segment.agent === agent &&
      segment.sessionId === session &&
      segment.endedAt === undefined
    )
      return segment;
  }
  return undefined;
};

interface NormalizedInput {
  readonly agent: string;
  readonly session: string;
  readonly logPath: string;
}

const planBind = (
  state: BindingState,
  plan: PlanRef,
  input: NormalizedInput,
  now: string,
): PlannedBind => {
  const active = findActive(state.segments, input.agent, input.session);
  if (active !== undefined && active.planId === plan.id && active.logPath === input.logPath) {
    return {
      state,
      binding: active,
      previous: undefined,
      closed: undefined,
      changed: false,
      action: "noop",
    };
  }
  const closed = active === undefined ? undefined : { ...active, endedAt: now };
  const segments = state.segments.map((segment: BindingSegment): BindingSegment =>
    closed !== undefined && segment.segmentId === closed.segmentId ? closed : segment,
  );
  const binding: BindingSegment = {
    segmentId: randomUUID(),
    agent: input.agent,
    sessionId: input.session,
    planId: plan.id,
    planName: plan.name,
    lifecycle: plan.lifecycle,
    logPath: input.logPath,
    boundAt: now,
  };
  return {
    state: { schemaVersion: BINDINGS_SCHEMA_VERSION, segments: [...segments, binding] },
    binding,
    previous: active,
    closed,
    changed: true,
    action: active === undefined ? "bind" : active.planId === plan.id ? "replace-log" : "switch",
  };
};

const normalizeInput = (root: string, input: BindSessionInput): NormalizedInput => ({
  agent: requireToken("Agent", input.agent),
  session: requireToken("Session", input.session),
  logPath: validateLogPath(input.cwd ?? root, input.logPath),
});

export const previewBind = (
  root: string,
  planRef: string,
  input: BindSessionInput,
): BindPreview => {
  const normalized = normalizeInput(root, input);
  const plan = requirePlanId(resolvePlan(root, planRef));
  const planned = planBind(readBindings(root), plan, normalized, new Date().toISOString());
  return {
    action: planned.action,
    changed: planned.changed,
    plan: summarizePlan(root, plan),
    session: { agent: normalized.agent, sessionId: normalized.session },
    logPath: normalized.logPath,
    logFile: path.join(plan.dir, "log.md"),
    previous:
      planned.previous === undefined
        ? null
        : { segmentId: planned.previous.segmentId, planId: planned.previous.planId },
    closed:
      planned.closed === undefined
        ? null
        : { segmentId: planned.closed.segmentId, planId: planned.closed.planId },
  };
};

export const bindPlanSession = (
  root: string,
  plan: PlanRef,
  input: BindSessionInput,
): BindResult => {
  const normalized = normalizeInput(root, input);
  const planId = requirePlanId(plan).id;
  return withLock(root, (): BindResult => {
    ensureWorkspace(root);
    const current = requirePlanId(resolvePlan(root, planId));
    const state = readBindings(root);
    const planned = planBind(state, current, normalized, new Date().toISOString());
    if (planned.changed) writeBindings(root, planned.state);
    const warnings: string[] = [];
    const planIds = new Set<string>([current.id]);
    if (planned.closed !== undefined) {
      planIds.add(planned.closed.planId);
    } else {
      for (const segment of planned.state.segments) {
        if (segment.agent === normalized.agent && segment.sessionId === normalized.session) {
          planIds.add(segment.planId);
        }
      }
    }
    let ownLog: ReturnType<typeof rewritePlanLog> = null;
    for (const planId of planIds) {
      const written = rewritePlanLog(root, planId, planned.state);
      if (planId === current.id) ownLog = written;
      if (written === null) {
        warnings.push(
          planId === current.id
            ? `Plan log not written: ${planId}`
            : `Closed plan log not found: ${planId}`,
        );
      }
    }
    return {
      bound: true,
      changed: planned.changed,
      action: planned.action,
      plan: summarizePlan(root, current),
      session: { agent: normalized.agent, sessionId: normalized.session },
      log: {
        path: ownLog?.path ?? path.join(current.dir, "log.md"),
        created: ownLog?.created ?? false,
      },
      previous:
        planned.closed === undefined
          ? null
          : { segmentId: planned.closed.segmentId, planId: planned.closed.planId },
      binding: planned.binding,
      warnings,
    };
  });
};

export const bindSession = (root: string, planRef: string, input: BindSessionInput): BindResult => {
  const normalized = normalizeInput(root, input);
  const plan = requirePlanId(resolvePlan(root, planRef));
  return bindPlanSession(root, plan, { ...normalized, cwd: root });
};

const unboundResult = (
  root: string,
  agent: string,
  session: string,
  warnings: readonly string[],
): BoundResult => ({
  bound: false,
  source: null,
  needsBind: false,
  workspace: root,
  session: { agent, sessionId: session },
  plan: null,
  binding: null,
  legacy: null,
  warnings,
});

const legacyBound = (root: string, session: string): BoundResult => {
  const sessionRecords = readLegacyState(root).bindings.filter(
    (record): boolean => record.sessionId === session,
  );
  const records = sessionRecords.filter((record): boolean => isSameWorkspace(root, record.cwd));
  if (records.length === 0) {
    return unboundResult(
      root,
      "dsh",
      session,
      sessionRecords.length === 0
        ? []
        : [
            "Legacy binding is not verified for this workspace; run nnf plan bind to record a binding.",
          ],
    );
  }
  const planIds = new Set<string>();
  for (const record of records) {
    if (record.planId !== null && record.planId.trim() !== "") planIds.add(record.planId);
  }
  if (planIds.size === 0) {
    return unboundResult(root, "dsh", session, [
      "Legacy binding has no stable plan id; run nnf plan bind to record a binding.",
    ]);
  }
  if (planIds.size > 1) {
    throw new Error(
      `Ambiguous legacy binding for session ${session}: ${[...planIds].sort().join(", ")}`,
    );
  }
  const [planId] = planIds;
  if (planId === undefined) return unboundResult(root, "dsh", session, []);
  const candidates = records
    .filter((record): boolean => record.planId === planId)
    .sort(
      (left, right): number =>
        left.importedAt.localeCompare(right.importedAt) ||
        left.boundAt.localeCompare(right.boundAt),
    );
  const record = candidates.at(-1);
  if (record === undefined) return unboundResult(root, "dsh", session, []);
  let plan: PlanSummary;
  try {
    plan = summarizePlan(root, requirePlanId(resolvePlan(root, planId)));
  } catch (error) {
    throw new Error(`Legacy bound plan not found: ${planId}`, { cause: error });
  }
  return {
    bound: true,
    source: "legacy",
    needsBind: true,
    workspace: root,
    session: { agent: "dsh", sessionId: session },
    plan,
    binding: null,
    legacy: {
      origin: record.origin,
      host: record.host,
      sessionId: record.sessionId,
      planId,
      legacyPlanPath: record.legacyPlanPath,
      cwd: record.cwd,
      boundAt: record.boundAt,
      source: record.source,
      importedAt: record.importedAt,
    },
    warnings: [
      "Recovered from legacy binding without a native log path; run nnf plan bind to complete the binding.",
    ],
  };
};

export const queryBound = (root: string, agent: string, session: string): BoundResult => {
  const normalizedAgent = requireToken("Agent", agent);
  const normalizedSession = requireToken("Session", session);
  const binding = currentBinding(root, normalizedAgent, normalizedSession);
  if (binding === undefined) {
    return normalizedAgent === "dsh"
      ? legacyBound(root, normalizedSession)
      : unboundResult(root, normalizedAgent, normalizedSession, []);
  }
  const warnings: string[] = [];
  let plan: PlanSummary;
  try {
    plan = summarizePlan(root, requirePlanId(resolvePlan(root, binding.planId)));
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : String(error));
    plan = {
      id: binding.planId,
      name: binding.planName,
      path: "",
      lifecycle: binding.lifecycle,
    };
  }
  return {
    bound: true,
    source: "binding",
    needsBind: false,
    workspace: root,
    session: { agent: normalizedAgent, sessionId: normalizedSession },
    plan,
    binding,
    legacy: null,
    warnings,
  };
};

const resolveLegacyPlan = (root: string, entry: LegacyBindingEntry): PlanRef | undefined => {
  if (entry.planId !== undefined && entry.planId.trim() !== "") {
    try {
      return requirePlanId(resolvePlan(root, entry.planId));
    } catch {
      return undefined;
    }
  }
  const name = path.basename(entry.planPath.replaceAll("\\", "/"));
  if (name === "" || name === "." || name === "..") return undefined;
  try {
    return requirePlanId(resolvePlan(root, name));
  } catch {
    return undefined;
  }
};

export const importLegacyBindings = (
  root: string,
  entries: readonly LegacyBindingEntry[],
): LegacyImportResult =>
  withLock(root, (): LegacyImportResult => {
    ensureWorkspace(root);
    const state = readBindings(root);
    const segments: BindingSegment[] = [...state.segments];
    const imported: BindingSegment[] = [];
    const skipped: LegacyImportSkip[] = [];
    const touchedPlans = new Set<string>();
    for (const entry of entries) {
      const skip = (reason: string): void => {
        skipped.push({ sessionId: entry.sessionId, planPath: entry.planPath, reason });
      };
      let agent: string;
      let session: string;
      try {
        agent = requireToken("Agent", entry.agent ?? "dsh");
        session = requireToken("Session", entry.sessionId);
      } catch (error) {
        skip(error instanceof Error ? error.message : String(error));
        continue;
      }
      const plan = resolveLegacyPlan(root, entry);
      if (plan === undefined) {
        skip("plan-not-found");
        continue;
      }
      if (entry.logPath === undefined || entry.logPath.trim() === "") {
        skip("missing-log-path");
        continue;
      }
      const logPath = inspectLogPath(path.resolve(entry.cwd ?? root, entry.logPath));
      if (!logPath.available) {
        skip(`invalid-log-path:${logPath.kind}`);
        continue;
      }
      const boundAt = entry.boundAt.trim();
      if (boundAt === "") {
        skip("missing-bound-at");
        continue;
      }
      const duplicate = segments.some(
        (segment: BindingSegment): boolean =>
          segment.planId === plan.id &&
          segment.agent === agent &&
          segment.sessionId === session &&
          segment.boundAt === boundAt &&
          segment.logPath === logPath.path,
      );
      if (duplicate) {
        skip("already-imported");
        continue;
      }
      if (findActive(segments, agent, session) !== undefined) {
        skip("session-already-bound");
        continue;
      }
      const segment: BindingSegment = {
        segmentId: randomUUID(),
        agent,
        sessionId: session,
        planId: plan.id,
        planName: plan.name,
        lifecycle: plan.lifecycle,
        logPath: logPath.path,
        boundAt,
      };
      segments.push(segment);
      imported.push(segment);
      touchedPlans.add(plan.id);
    }
    const logFiles: string[] = [];
    if (imported.length > 0) {
      writeBindings(root, { schemaVersion: BINDINGS_SCHEMA_VERSION, segments });
      for (const planId of touchedPlans) {
        const written = rewritePlanLog(root, planId, {
          schemaVersion: BINDINGS_SCHEMA_VERSION,
          segments,
        });
        if (written !== null) logFiles.push(written.path);
      }
    }
    return { imported, skipped, logFiles };
  });
