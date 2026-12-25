import { accessSync, constants, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { atomicWrite, isMissingError, lstatOrUndefined } from "../files";
import { resolvePlan, type Lifecycle, type PlanRef } from "../workspace";
import {
  BINDINGS_RELATIVE_PATH,
  BINDINGS_SCHEMA_VERSION,
  PLAN_LOG_NAME,
  type BindingSegment,
  type BindingState,
  type LogPathStatus,
  type PlanLogRead,
  type PlanLogWrite,
} from "./types";

const lifecycles: readonly Lifecycle[] = ["active", "reference", "backup"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseSegment = (value: unknown, file: string, index: number): BindingSegment => {
  const fail = (field: string): never => {
    throw new Error(`Invalid session binding segment #${index} (${field}) in ${file}`);
  };
  if (!isRecord(value)) return fail("not an object");
  const text = (field: string): string => {
    const raw = value[field];
    if (typeof raw !== "string" || raw.trim() === "") return fail(field);
    return raw;
  };
  const lifecycle = text("lifecycle");
  if (!(lifecycles as readonly string[]).includes(lifecycle)) return fail("lifecycle");
  const endedAt = value["endedAt"];
  if (endedAt !== undefined && (typeof endedAt !== "string" || endedAt.trim() === ""))
    return fail("endedAt");
  return {
    segmentId: text("segmentId"),
    agent: text("agent"),
    sessionId: text("sessionId"),
    planId: text("planId"),
    planName: text("planName"),
    lifecycle: lifecycle as Lifecycle,
    logPath: text("logPath"),
    boundAt: text("boundAt"),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
};

const parseState = (value: unknown, file: string): BindingState => {
  if (
    !isRecord(value) ||
    value["schemaVersion"] !== BINDINGS_SCHEMA_VERSION ||
    !Array.isArray(value["segments"])
  ) {
    throw new Error(`Unsupported session bindings format: ${file}`);
  }
  const segments = value["segments"].map((segment: unknown, index: number): BindingSegment =>
    parseSegment(segment, file, index),
  );
  return { schemaVersion: BINDINGS_SCHEMA_VERSION, segments };
};

export const bindingsFile = (root: string): string =>
  path.join(path.resolve(root), ...BINDINGS_RELATIVE_PATH.split("/"));

export const readBindings = (root: string): BindingState => {
  const file = bindingsFile(root);
  const stat = lstatOrUndefined(file);
  if (stat === undefined) return { schemaVersion: BINDINGS_SCHEMA_VERSION, segments: [] };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to read non-regular session bindings file: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Invalid session bindings JSON: ${file}`, { cause: error });
  }
  return parseState(parsed, file);
};

export const writeBindings = (root: string, state: BindingState): void => {
  atomicWrite(bindingsFile(root), `${JSON.stringify(state, null, 2)}\n`);
};

const isActive = (segment: BindingSegment): boolean => segment.endedAt === undefined;

export const currentBinding = (
  root: string,
  agent: string,
  session: string,
): BindingSegment | undefined => {
  const segments = readBindings(root).segments;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (
      segment !== undefined &&
      segment.agent === agent &&
      segment.sessionId === session &&
      isActive(segment)
    )
      return segment;
  }
  return undefined;
};

const filterSegments = (state: BindingState, planId: string): readonly BindingSegment[] =>
  state.segments
    .map((segment: BindingSegment, index: number): { segment: BindingSegment; index: number } => ({
      segment,
      index,
    }))
    .filter((entry): boolean => entry.segment.planId === planId)
    .sort(
      (left, right): number =>
        left.segment.boundAt.localeCompare(right.segment.boundAt) || left.index - right.index,
    )
    .map((entry): BindingSegment => entry.segment);

export const listSegmentsForPlan = (root: string, planId: string): readonly BindingSegment[] =>
  filterSegments(readBindings(root), planId);

const renderPlanLog = (segments: readonly BindingSegment[]): string => {
  const lines = ["# 会话日志索引", "", "> 由 nnf 维护，仅本机私有，请勿提交到 Git。", ""];
  for (const segment of segments) {
    lines.push(`## ${segment.agent} / ${segment.sessionId}`, "");
    lines.push(`- segment-id: ${segment.segmentId}`);
    lines.push(`- plan-id: ${segment.planId}`);
    lines.push(`- plan-name: ${segment.planName}`);
    lines.push(`- lifecycle: ${segment.lifecycle}`);
    lines.push(`- log-path: ${segment.logPath}`);
    lines.push(`- bound-at: ${segment.boundAt}`);
    if (segment.endedAt !== undefined) lines.push(`- ended-at: ${segment.endedAt}`);
    lines.push("");
  }
  return `${lines.join("\n")}`;
};

const planLogFile = (plan: PlanRef): string => path.join(plan.dir, PLAN_LOG_NAME);

export const rewritePlanLog = (
  root: string,
  planId: string,
  state?: BindingState,
): PlanLogWrite | null => {
  let plan: PlanRef;
  try {
    plan = resolvePlan(root, planId);
  } catch {
    return null;
  }
  if (plan.id !== planId) return null;
  const segments =
    state === undefined ? listSegmentsForPlan(root, planId) : filterSegments(state, planId);
  const content = renderPlanLog(segments);
  const file = planLogFile(plan);
  const stat = lstatOrUndefined(file);
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error(`Refusing to write non-regular plan log file: ${file}`);
  }
  if (stat !== undefined && readFileSync(file, "utf8") === content) {
    return { path: file, created: false, changed: false, segments };
  }
  atomicWrite(file, content);
  return { path: file, created: stat === undefined, changed: true, segments };
};

export const readPlanLog = (root: string, planId: string): PlanLogRead | null => {
  let plan: PlanRef;
  try {
    plan = resolvePlan(root, planId);
  } catch {
    return null;
  }
  if (plan.id !== planId) return null;
  const file = planLogFile(plan);
  const stat = lstatOrUndefined(file);
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error(`Refusing to read non-regular plan log file: ${file}`);
  }
  const content = stat === undefined ? null : readFileSync(file, "utf8");
  return {
    path: file,
    exists: stat !== undefined,
    content,
    segments: listSegmentsForPlan(root, planId),
  };
};

export const inspectLogPath = (logPath: string): LogPathStatus => {
  const resolved = path.resolve(logPath);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolved);
  } catch (error) {
    if (isMissingError(error)) return { available: false, kind: "missing", path: resolved };
    return {
      available: false,
      kind: "error",
      path: resolved,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat.isFile()) return { available: false, kind: "not-file", path: resolved };
  try {
    accessSync(resolved, constants.R_OK);
  } catch (error) {
    return {
      available: false,
      kind: "unreadable",
      path: resolved,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return { available: true, kind: "file", path: resolved };
};

export const validateLogPath = (cwd: string, logPath: string): string => {
  const raw = logPath.trim();
  if (raw === "" || /[\r\n\0]/u.test(raw)) {
    throw new Error("Log path must be a non-empty single-line path");
  }
  const resolved = path.resolve(cwd, raw);
  const status = inspectLogPath(resolved);
  if (!status.available) {
    const detail = status.reason === undefined ? "" : ` (${status.reason})`;
    throw new Error(`Log path is not usable (${status.kind}): ${resolved}${detail}`);
  }
  return resolved;
};

export const relativePlanPath = (root: string, planDir: string): string =>
  path.relative(path.resolve(root), planDir).split(path.sep).join("/");
