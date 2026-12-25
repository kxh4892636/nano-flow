import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, type Dirent, type Stats } from "node:fs";
import path from "node:path";
import { parseFrontmatter, trimString } from "../plans/frontmatter";
import { readBindings, type BindingSegment } from "../sessions";
import { listPlans, resolvePlan, type PlanRef } from "../workspace";
import {
  boundaryHashes,
  inspectSource,
  tokenForRecord,
  verifyBoundary,
  type InspectResult,
  type ParsedSource,
} from "./source";
import { emptyDreamState, dreamStateFile, readDreamState } from "./state";
import { encodeToken, parseToken } from "./token";
import type {
  DreamBoundary,
  DreamDocumentReport,
  DreamDomainReport,
  DreamPlanReport,
  DreamScanResult,
  DreamSessionReport,
  DreamSourceFormat,
  DreamSourceStatus,
  DreamState,
} from "./types";

const statOrUndefined = (target: string): Stats | undefined => {
  try {
    return statSync(target);
  } catch {
    return undefined;
  }
};

const entriesOrEmpty = (directory: string): Dirent[] => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
};

const isoOrNull = (target: string): string | null => {
  const stat = statOrUndefined(target);
  return stat === undefined ? null : stat.mtime.toISOString();
};

const isoTimestamp = (ms: number | undefined): string | undefined =>
  ms === undefined ? undefined : new Date(ms).toISOString();

export interface DocumentEvidence {
  readonly fingerprint: string;
  readonly token: string;
  readonly specStatus: string | null;
  readonly notesTotal: number;
  readonly notesCompleted: number;
  readonly modifiedAt: string | null;
}

export const readDocumentEvidence = (plan: PlanRef): DocumentEvidence => {
  const specPath = path.join(plan.dir, "spec.md");
  const specContent = readFileSync(specPath, "utf8");
  const noteNames = entriesOrEmpty(plan.dir)
    .filter((entry: Dirent): boolean => entry.isFile() && /^\d{3}-.*\.md$/u.test(entry.name))
    .map((entry: Dirent): string => entry.name)
    .sort();
  const hash = createHash("sha256");
  let modifiedAt: string | null = null;
  const include = (name: string, content: string): void => {
    const stat = statOrUndefined(path.join(plan.dir, name));
    if (stat !== undefined) {
      const iso = stat.mtime.toISOString();
      if (modifiedAt === null || iso > modifiedAt) modifiedAt = iso;
    }
    hash.update(name);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  };
  include("spec.md", specContent);
  let notesCompleted = 0;
  for (const name of noteNames) {
    const content = readFileSync(path.join(plan.dir, name), "utf8");
    include(name, content);
    if (trimString(parseFrontmatter(content)?.data["status"]) === "completed") notesCompleted += 1;
  }
  const specStatus = trimString(parseFrontmatter(specContent)?.data["status"]) ?? null;
  const fingerprint = hash.digest("hex");
  return {
    fingerprint,
    token: encodeToken({ kind: "doc", hash: fingerprint }),
    specStatus,
    notesTotal: noteNames.length,
    notesCompleted,
    modifiedAt,
  };
};

const segmentNewerExists = (
  segment: BindingSegment,
  index: number,
  segments: readonly BindingSegment[],
): boolean =>
  segments.some((other: BindingSegment, otherIndex: number): boolean => {
    if (otherIndex === index) return false;
    if (other.agent !== segment.agent || other.sessionId !== segment.sessionId) return false;
    return (
      other.boundAt > segment.boundAt || (other.boundAt === segment.boundAt && otherIndex > index)
    );
  });

const segmentSiblingCount = (
  segment: BindingSegment,
  segments: readonly BindingSegment[],
): number =>
  segments.filter(
    (other: BindingSegment): boolean =>
      other.agent === segment.agent && other.sessionId === segment.sessionId,
  ).length;

interface SegmentTrust {
  readonly trusted: boolean;
  readonly reason?: string;
  readonly needsTimestamps: boolean;
}

export const segmentTrust = (
  segment: BindingSegment,
  index: number,
  segments: readonly BindingSegment[],
): SegmentTrust => {
  const newer = segmentNewerExists(segment, index, segments);
  if (segment.endedAt === undefined && newer) {
    return {
      trusted: false,
      reason: "active segment has a newer binding segment for the same session",
      needsTimestamps: true,
    };
  }
  if (segment.endedAt !== undefined) {
    const bound = Date.parse(segment.boundAt);
    const ended = Date.parse(segment.endedAt);
    if (Number.isNaN(bound) || Number.isNaN(ended)) {
      return {
        trusted: false,
        reason: "segment boundAt/endedAt is not a valid timestamp",
        needsTimestamps: true,
      };
    }
    if (ended <= bound) {
      return {
        trusted: false,
        reason: "segment endedAt is not after boundAt",
        needsTimestamps: true,
      };
    }
  } else if (Number.isNaN(Date.parse(segment.boundAt))) {
    return {
      trusted: false,
      reason: "segment boundAt is not a valid timestamp",
      needsTimestamps: true,
    };
  }
  const sameBound = segments.some(
    (other: BindingSegment, otherIndex: number): boolean =>
      otherIndex !== index &&
      other.agent === segment.agent &&
      other.sessionId === segment.sessionId &&
      other.boundAt === segment.boundAt,
  );
  if (sameBound) {
    return {
      trusted: false,
      reason: "multiple segments share the same boundAt",
      needsTimestamps: true,
    };
  }
  const siblings = segmentSiblingCount(segment, segments);
  return {
    trusted: true,
    needsTimestamps: segment.endedAt !== undefined || siblings > 1,
  };
};

export interface SegmentRange {
  readonly boundAtMs: number;
  readonly endedAtMs?: number;
  readonly needsTimestamps: boolean;
}

export const segmentRange = (segment: BindingSegment, trust: SegmentTrust): SegmentRange => ({
  boundAtMs: Date.parse(segment.boundAt),
  needsTimestamps: trust.needsTimestamps,
  ...(segment.endedAt === undefined ? {} : { endedAtMs: Date.parse(segment.endedAt) }),
});

export const recordInRange = (
  record: { readonly timestampMs?: number } | undefined,
  range: SegmentRange,
): boolean => {
  const timestamp = record?.timestampMs;
  if (timestamp === undefined) return false;
  if (timestamp < range.boundAtMs) return false;
  if (range.endedAtMs !== undefined && timestamp >= range.endedAtMs) return false;
  return true;
};

interface StoredSessionProgress {
  readonly token: string;
  readonly records: number;
  readonly bytes?: number;
  readonly seq?: number;
  readonly updatedAt: string;
}

const storedSessionProgress = (
  state: DreamState,
  planId: string,
  segment: BindingSegment,
): StoredSessionProgress | undefined =>
  state.plans[planId]?.sessions?.[segment.agent]?.[segment.sessionId]?.[segment.segmentId];

interface ProgressCheck {
  readonly valid: boolean;
  readonly reason?: string;
  readonly recordIndex: number | null;
  readonly report: {
    readonly token: string;
    readonly updatedAt: string;
    readonly valid: boolean;
    readonly reason?: string;
  } | null;
}

const checkStoredProgress = (
  stored: StoredSessionProgress | undefined,
  source: ParsedSource,
  range: SegmentRange,
): ProgressCheck => {
  if (stored === undefined) return { valid: false, recordIndex: null, report: null };
  const parsed = parseToken(stored.token);
  if (parsed === undefined || parsed.kind === "doc") {
    const reason = "stored progress token is not a source boundary";
    return {
      valid: false,
      reason,
      recordIndex: null,
      report: { token: stored.token, updatedAt: stored.updatedAt, valid: false, reason },
    };
  }
  const verified = verifyBoundary(source, parsed);
  if (!verified.ok) {
    return {
      valid: false,
      reason: verified.reason,
      recordIndex: null,
      report: {
        token: stored.token,
        updatedAt: stored.updatedAt,
        valid: false,
        reason: verified.reason,
      },
    };
  }
  if (verified.recordIndex !== null) {
    const record = source.records[verified.recordIndex];
    if (!recordInRange(record, range)) {
      const reason = "stored progress boundary is outside the segment time range";
      return {
        valid: false,
        reason,
        recordIndex: null,
        report: { token: stored.token, updatedAt: stored.updatedAt, valid: false, reason },
      };
    }
    if (parsed.kind !== "raw" && stored.records !== parsed.records) {
      const reason = "stored progress record count does not match its token";
      return {
        valid: false,
        reason,
        recordIndex: null,
        report: { token: stored.token, updatedAt: stored.updatedAt, valid: false, reason },
      };
    }
    return {
      valid: true,
      recordIndex: verified.recordIndex,
      report: { token: stored.token, updatedAt: stored.updatedAt, valid: true },
    };
  }
  return {
    valid: true,
    recordIndex: null,
    report: { token: stored.token, updatedAt: stored.updatedAt, valid: true },
  };
};

const emptySessionReport = (
  segment: BindingSegment,
  status: DreamSourceStatus,
  format: DreamSourceFormat,
  progress: DreamSessionReport["progress"],
  extra: { reason?: string; warnings?: readonly string[] } = {},
): DreamSessionReport => ({
  agent: segment.agent,
  sessionId: segment.sessionId,
  segmentId: segment.segmentId,
  planId: segment.planId,
  logPath: segment.logPath,
  boundAt: segment.boundAt,
  endedAt: segment.endedAt ?? null,
  status,
  format,
  ...(extra.reason === undefined ? {} : { reason: extra.reason }),
  progress,
  boundaries: [],
  pendingCount: 0,
  remainingCount: 0,
  warnings: extra.warnings ?? [],
});

const MAX_BOUNDARIES = 32;

export const analyzeSegment = (
  segment: BindingSegment,
  segmentIndex: number,
  allSegments: readonly BindingSegment[],
  state: DreamState,
  progressEnabled: boolean,
  authorized: boolean,
  cache: Map<string, InspectResult>,
): DreamSessionReport => {
  const stored = progressEnabled
    ? storedSessionProgress(state, segment.planId, segment)
    : undefined;
  const trust = segmentTrust(segment, segmentIndex, allSegments);
  if (!trust.trusted) {
    const reason = trust.reason ?? "binding segment boundary is untrusted";
    return emptySessionReport(
      segment,
      "untrusted",
      "unknown",
      stored === undefined
        ? null
        : {
            token: stored.token,
            updatedAt: stored.updatedAt,
            valid: false,
            reason,
          },
      { reason },
    );
  }
  const cacheKey = `${segment.agent}\u0000${segment.sessionId}\u0000${segment.logPath}\u0000${authorized ? "1" : "0"}`;
  const inspected =
    cache.get(cacheKey) ??
    inspectSource(segment.agent, segment.logPath, {
      authorized,
      sessionId: segment.sessionId,
    });
  cache.set(cacheKey, inspected);
  if (inspected.status !== "ready") {
    return emptySessionReport(
      segment,
      inspected.status,
      "unknown",
      stored === undefined
        ? null
        : {
            token: stored.token,
            updatedAt: stored.updatedAt,
            valid: false,
            reason: inspected.reason,
          },
      { reason: inspected.reason },
    );
  }
  const { source } = inspected;
  const warnings: string[] = [...inspected.warnings];
  const range = segmentRange(segment, trust);
  const hasTimestamp = source.records.some((record): boolean => record.timestampMs !== undefined);
  if (source.records.length > 0 && !hasTimestamp) {
    const reason = "source records lack verifiable timestamps";
    return emptySessionReport(
      segment,
      "untrusted",
      source.format,
      stored === undefined
        ? null
        : {
            token: stored.token,
            updatedAt: stored.updatedAt,
            valid: false,
            reason,
          },
      { reason, warnings },
    );
  }
  const eligible = (index: number): boolean => recordInRange(source.records[index], range);
  const progress = checkStoredProgress(stored, source, range);
  if (progress.report !== null && !progress.valid && progress.reason !== undefined) {
    warnings.push(`previous progress is stale: ${progress.reason}`);
  }
  const allEligible: number[] = [];
  let skippedUntimed = 0;
  for (let index = 0; index < source.records.length; index += 1) {
    if (eligible(index)) allEligible.push(index);
    else if (source.records[index]?.timestampMs === undefined) skippedUntimed += 1;
  }
  if (skippedUntimed > 0)
    warnings.push(`${skippedUntimed} records lack timestamps and were excluded`);
  const previousIndex = progress.valid ? progress.recordIndex : null;
  const pending = allEligible.filter(
    (index: number): boolean => previousIndex === null || index > previousIndex,
  );
  const selected = pending.slice(0, MAX_BOUNDARIES);
  const hashes = boundaryHashes(source, selected);
  const boundaries: DreamBoundary[] = selected.flatMap((index: number): DreamBoundary[] => {
    const hash = hashes.get(index);
    if (hash === undefined) return [];
    const built = tokenForRecord(source, index, hash);
    const timestamp = isoTimestamp(built.timestampMs);
    return [
      {
        token: encodeToken(built.token),
        position: built.position,
        ...(timestamp === undefined ? {} : { timestamp }),
      },
    ];
  });
  const remainingCount = pending.length - selected.length;
  if (remainingCount > 0) {
    warnings.push(
      `returned the first ${selected.length} of ${pending.length} pending boundaries; mark the last returned boundary, then scan again for the remaining ${remainingCount}`,
    );
  }
  return {
    agent: segment.agent,
    sessionId: segment.sessionId,
    segmentId: segment.segmentId,
    planId: segment.planId,
    logPath: segment.logPath,
    boundAt: segment.boundAt,
    endedAt: segment.endedAt ?? null,
    status: "ready",
    format: source.format,
    ...(progress.valid ? {} : stored === undefined ? {} : { reason: progress.reason }),
    progress: progress.report,
    boundaries,
    pendingCount: pending.length,
    remainingCount,
    warnings,
  };
};

const sectionInventory = (
  directory: string,
): { count: number; maxNumber: number | null; hasIndex: boolean } => {
  const numbers = entriesOrEmpty(directory).flatMap((entry: Dirent): number[] => {
    if (!/^\d{3}-/u.test(entry.name)) return [];
    if (!entry.isDirectory() && !entry.name.endsWith(".md")) return [];
    return [Number.parseInt(entry.name.slice(0, 3), 10)];
  });
  const hasIndex = entriesOrEmpty(directory).some(
    (entry: Dirent): boolean => entry.name === "index.md",
  );
  return {
    count: numbers.length,
    maxNumber: numbers.length > 0 ? Math.max(...numbers) : null,
    hasIndex,
  };
};

const scanDomains = (root: string): DreamDomainReport[] => {
  const skillsRoot = path.join(root, ".agents", "skills");
  return entriesOrEmpty(skillsRoot)
    .filter((entry: Dirent): boolean => entry.isDirectory() && entry.name.startsWith("domain-"))
    .map((entry: Dirent): string => entry.name)
    .sort()
    .map((name: string): DreamDomainReport => {
      const dir = path.join(skillsRoot, name);
      return {
        domain: name,
        dir: path.relative(root, dir).split(path.sep).join("/"),
        skillModifiedAt: isoOrNull(path.join(dir, "SKILL.md")),
        contextModifiedAt: isoOrNull(path.join(dir, "CONTEXT.md")),
        adr: sectionInventory(path.join(dir, "adr")),
        questions: sectionInventory(path.join(dir, "questions")),
        workflows: sectionInventory(path.join(dir, "workflows")),
      };
    });
};

const duplicatePlanIds = (plans: readonly PlanRef[]): Set<string> => {
  const counts = new Map<string, number>();
  for (const plan of plans) {
    if (plan.id === "") continue;
    counts.set(plan.id, (counts.get(plan.id) ?? 0) + 1);
  }
  return new Set(
    [...counts.entries()]
      .filter(([, count]: [string, number]): boolean => count > 1)
      .map(([id]: [string, number]): string => id),
  );
};

const planDocumentReport = (
  plan: PlanRef,
  state: DreamState,
  progressEnabled: boolean,
): { report: DreamDocumentReport; warnings: string[] } => {
  const warnings: string[] = [];
  const evidence = readDocumentEvidence(plan);
  const stored = progressEnabled ? state.plans[plan.id]?.documents : undefined;
  const progress =
    stored === undefined ? null : { token: stored.token, updatedAt: stored.updatedAt };
  return {
    report: {
      token: evidence.token,
      fingerprint: evidence.fingerprint,
      spec: { status: evidence.specStatus, modifiedAt: evidence.modifiedAt },
      notes: { total: evidence.notesTotal, completed: evidence.notesCompleted },
      progress,
      changed: stored === undefined || stored.fingerprint !== evidence.fingerprint,
    },
    warnings,
  };
};

export interface ScanOptions {
  readonly plan?: string;
  readonly readSession?: string;
  readonly agent?: string;
}

export const scanDream = (root: string, options: ScanOptions = {}): DreamScanResult => {
  const resolvedRoot = path.resolve(root);
  const warnings: string[] = [];
  let state: DreamState;
  try {
    state = readDreamState(resolvedRoot);
  } catch (error) {
    warnings.push(
      `dream state is unreadable (${error instanceof Error ? error.message : String(error)}); treating as empty`,
    );
    state = emptyDreamState();
  }
  const allPlans = listPlans(resolvedRoot);
  const duplicateIds = duplicatePlanIds(allPlans);
  const visiblePlans = allPlans.filter((plan: PlanRef): boolean => plan.lifecycle !== "backup");
  const segments = (() => {
    try {
      return readBindings(resolvedRoot).segments;
    } catch (error) {
      warnings.push(
        `session bindings are unreadable (${error instanceof Error ? error.message : String(error)}); treating as empty`,
      );
      return [];
    }
  })();
  const readSession = options.readSession?.trim();
  if (readSession !== undefined && readSession !== "") {
    if (
      options.plan === undefined ||
      options.plan.trim() === "" ||
      options.agent === undefined ||
      options.agent.trim() === ""
    )
      throw new Error("--read-session requires explicit --plan and --agent");
  }
  const selectedSession = readSession === undefined || readSession === "" ? undefined : readSession;
  const selectedAgent = selectedSession === undefined ? undefined : options.agent?.trim();
  const plans: PlanRef[] =
    options.plan === undefined ? visiblePlans : [resolvePlan(resolvedRoot, options.plan)];
  const inspectCache = new Map<string, InspectResult>();
  const reports: DreamPlanReport[] = plans.map((plan: PlanRef): DreamPlanReport => {
    const planWarnings: string[] = [];
    const progressEnabled = plan.id !== "" && !duplicateIds.has(plan.id);
    if (plan.id === "") planWarnings.push("plan has no stable id; dream progress is disabled");
    else if (duplicateIds.has(plan.id))
      planWarnings.push(`duplicate plan id ${plan.id}; dream progress is disabled for this plan`);
    const documentReport = planDocumentReport(plan, state, progressEnabled);
    planWarnings.push(...documentReport.warnings);
    const planSegments = segments
      .map(
        (segment: BindingSegment, index: number): { segment: BindingSegment; index: number } => ({
          segment,
          index,
        }),
      )
      .filter((entry): boolean => entry.segment.planId === plan.id)
      .filter(
        (entry): boolean =>
          selectedSession === undefined ||
          (entry.segment.agent === selectedAgent && entry.segment.sessionId === selectedSession),
      )
      .sort(
        (left, right): number =>
          left.segment.boundAt.localeCompare(right.segment.boundAt) || left.index - right.index,
      );
    if (selectedSession !== undefined && planSegments.length === 0)
      planWarnings.push(
        `no binding segment for ${selectedAgent}/${selectedSession} in plan ${plan.name}; nothing read`,
      );
    const sessions = planSegments.map(({ segment, index }): DreamSessionReport =>
      analyzeSegment(
        segment,
        index,
        segments,
        state,
        progressEnabled,
        selectedSession !== undefined &&
          segment.agent === selectedAgent &&
          segment.sessionId === selectedSession,
        inspectCache,
      ),
    );
    for (const session of sessions) {
      if (session.status !== "ready" && session.status !== "unavailable")
        planWarnings.push(
          `${session.agent}/${session.sessionId}/${session.segmentId}: ${session.status}${session.reason === undefined ? "" : ` (${session.reason})`}`,
        );
    }
    return {
      plan: { id: plan.id, name: plan.name, lifecycle: plan.lifecycle, dir: plan.dir },
      documents: documentReport.report,
      sessions,
      warnings: planWarnings,
    };
  });
  return {
    workspace: resolvedRoot,
    statePath: dreamStateFile(resolvedRoot),
    plans: reports,
    domains: scanDomains(resolvedRoot),
    agentsModifiedAt: isoOrNull(path.join(resolvedRoot, "AGENTS.md")),
    warnings,
  };
};
