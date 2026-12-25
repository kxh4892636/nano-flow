import { readBindings, type BindingSegment } from "../sessions";
import { ensureWorkspace, listPlans, resolvePlan, type PlanRef } from "../workspace";
import { withLock } from "../files";
import { inspectSource, verifyBoundary } from "./source";
import { readDocumentEvidence, recordInRange, segmentRange, segmentTrust } from "./scan";
import { dreamStateFile, readDreamState, writeDreamState } from "./state";
import { parseToken, type DreamToken } from "./token";
import type {
  DreamDocumentProgress,
  DreamMarkRequest,
  DreamMarkResult,
  DreamPlanState,
  DreamSessionProgress,
  DreamState,
} from "./types";

export interface NormalizedMark {
  readonly plan: PlanRef;
  readonly kind: "document" | "session";
  readonly token: DreamToken;
  readonly documentToken?: string;
  readonly agent?: string;
  readonly session?: string;
  readonly segment?: string;
  readonly boundaryToken?: string;
  readonly readSession?: string;
}

const requireText = (label: string, value: string | undefined): string => {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") throw new Error(`${label} is required for dream mark`);
  if (
    /\s/u.test(trimmed) ||
    [...trimmed].some((character: string): boolean => (character.codePointAt(0) ?? 0) < 0x20)
  ) {
    throw new Error(`${label} must not contain whitespace or control characters`);
  }
  return trimmed;
};

export const normalizeMarkRequest = (root: string, request: DreamMarkRequest): NormalizedMark => {
  const plan = resolvePlan(root, request.plan);
  if (plan.id === "") throw new Error(`Plan has no stable id: ${plan.dir}`);
  const duplicates = listPlans(root).filter((item: PlanRef): boolean => item.id === plan.id);
  if (duplicates.length > 1)
    throw new Error(`Duplicate plan id ${plan.id}; dream progress is disabled`);
  const hasDocument = request.document !== undefined && request.document.trim() !== "";
  const sessionFields = [
    request.agent,
    request.session,
    request.segment,
    request.boundary,
    request.readSession,
  ].filter((value: string | undefined): boolean => value !== undefined && value.trim() !== "");
  if (hasDocument && sessionFields.length > 0) {
    throw new Error("dream mark accepts either --document or a session boundary, not both");
  }
  if (hasDocument) {
    const documentToken = requireText("--document", request.document);
    const token = parseToken(documentToken);
    if (token === undefined || token.kind !== "doc") {
      throw new Error("Invalid --document token: expected a token returned by nnf dream scan");
    }
    return { plan, kind: "document", token, documentToken };
  }
  if (sessionFields.length === 0) {
    throw new Error("dream mark requires --document or --agent/--session/--segment/--boundary");
  }
  const agent = requireText("--agent", request.agent);
  const session = requireText("--session", request.session);
  const segment = requireText("--segment", request.segment);
  const boundaryToken = requireText("--boundary", request.boundary);
  const token = parseToken(boundaryToken);
  if (token === undefined || token.kind === "doc") {
    throw new Error("Invalid --boundary token: expected a token returned by nnf dream scan");
  }
  const readSessionRaw = request.readSession?.trim();
  const readSession =
    readSessionRaw === undefined || readSessionRaw === "" ? undefined : readSessionRaw;
  if (readSession !== undefined && readSession !== session) {
    throw new Error("--read-session must match --session");
  }
  if (agent.toLowerCase() === "dsh" && readSession === undefined) {
    throw new Error("DSH source requires explicit --read-session <session-id>");
  }
  return {
    plan,
    kind: "session",
    token,
    agent,
    session,
    segment,
    boundaryToken,
    ...(readSession === undefined ? {} : { readSession }),
  };
};

const findSegment = (
  root: string,
  mark: NormalizedMark,
): { segment: BindingSegment; index: number; segments: readonly BindingSegment[] } => {
  const segments = readBindings(root).segments;
  const index = segments.findIndex(
    (segment: BindingSegment): boolean =>
      segment.planId === mark.plan.id &&
      segment.agent === mark.agent &&
      segment.sessionId === mark.session &&
      segment.segmentId === mark.segment,
  );
  const segment = index === -1 ? undefined : segments[index];
  if (segment === undefined) {
    throw new Error(
      `Binding segment not found for plan ${mark.plan.id}: ${mark.agent}/${mark.session}/${mark.segment}`,
    );
  }
  return { segment, index, segments };
};

interface SessionEvaluation {
  readonly changed: boolean;
  readonly token: string;
  readonly progress: DreamSessionProgress;
  readonly warnings: readonly string[];
}

const evaluateSession = (
  root: string,
  state: DreamState,
  mark: NormalizedMark,
): SessionEvaluation => {
  const { segment, index, segments } = findSegment(root, mark);
  const trust = segmentTrust(segment, index, segments);
  if (!trust.trusted) {
    throw new Error(`Untrusted binding segment: ${trust.reason ?? "boundary is ambiguous"}`);
  }
  const authorized = mark.readSession === segment.sessionId;
  const inspected = inspectSource(segment.agent, segment.logPath, {
    authorized,
    sessionId: segment.sessionId,
  });
  if (inspected.status !== "ready") {
    throw new Error(`Source is not ready (${inspected.status}): ${inspected.reason}`);
  }
  const { source } = inspected;
  const token = mark.token;
  if (token.kind === "doc" || token.kind === "raw") {
    throw new Error("Boundary token kind does not match a verifiable line source");
  }
  const expectedKind = source.format === "zstd-jsonl" ? "zstd" : "jsonl";
  if (token.kind !== expectedKind) {
    throw new Error(
      `Boundary token kind ${token.kind} does not match source format ${source.format}`,
    );
  }
  const verified = verifyBoundary(source, token);
  if (!verified.ok) throw new Error(`Boundary cannot be verified: ${verified.reason}`);
  const recordIndex = verified.recordIndex;
  if (recordIndex === null) throw new Error("Boundary has no record position");
  const range = segmentRange(segment, trust);
  if (!recordInRange(source.records[recordIndex], range)) {
    throw new Error("Boundary is outside the segment time range");
  }
  const warnings: string[] = [...inspected.warnings];
  const stored =
    state.plans[mark.plan.id]?.sessions?.[segment.agent]?.[segment.sessionId]?.[segment.segmentId];
  let previousIndex: number | null = null;
  if (stored !== undefined) {
    const storedToken = parseToken(stored.token);
    if (storedToken !== undefined && storedToken.kind !== "doc") {
      const storedVerified = verifyBoundary(source, storedToken);
      const storedInRange =
        storedVerified.ok &&
        (storedVerified.recordIndex === null ||
          recordInRange(source.records[storedVerified.recordIndex], range));
      if (storedVerified.ok && storedInRange) {
        previousIndex = storedVerified.recordIndex;
        if (previousIndex !== null) {
          if (recordIndex < previousIndex) {
            throw new Error("Refusing to move dream progress backwards");
          }
          if (recordIndex === previousIndex) {
            return {
              changed: false,
              token: stored.token,
              progress: stored,
              warnings,
            };
          }
        } else if (storedToken.kind === "raw") {
          throw new Error("Stored raw progress cannot be advanced by a line boundary");
        }
      } else {
        warnings.push(
          `previous progress is stale (${storedVerified.ok ? "outside segment range" : storedVerified.reason}); replacing it`,
        );
      }
    } else {
      warnings.push("previous progress token is not a source boundary; replacing it");
    }
  }
  const updatedAt = new Date().toISOString();
  const seq = source.records[recordIndex]?.seq;
  const progress: DreamSessionProgress = {
    token: mark.boundaryToken ?? "",
    records: token.records,
    updatedAt,
    ...(token.kind === "jsonl" ? { bytes: token.bytes } : {}),
    ...(seq === undefined ? {} : { seq }),
  };
  return { changed: true, token: mark.boundaryToken ?? "", progress, warnings };
};

interface DocumentEvaluation {
  readonly changed: boolean;
  readonly token: string;
  readonly progress: DreamDocumentProgress;
}

const evaluateDocument = (state: DreamState, mark: NormalizedMark): DocumentEvaluation => {
  if (mark.token.kind !== "doc") throw new Error("Invalid document token");
  const evidence = readDocumentEvidence(mark.plan);
  if (evidence.fingerprint !== mark.token.hash) {
    throw new Error("Document evidence does not match the current plan documents; rescan first");
  }
  const stored = state.plans[mark.plan.id]?.documents;
  if (stored !== undefined && stored.fingerprint === evidence.fingerprint) {
    return { changed: false, token: stored.token, progress: stored };
  }
  const progress: DreamDocumentProgress = {
    token: mark.documentToken ?? evidence.token,
    fingerprint: evidence.fingerprint,
    updatedAt: new Date().toISOString(),
  };
  return { changed: true, token: progress.token, progress };
};

const withDocumentProgress = (
  state: DreamState,
  planId: string,
  progress: DreamDocumentProgress,
): DreamState => {
  const plan: DreamPlanState = state.plans[planId] ?? {};
  return {
    ...state,
    plans: {
      ...state.plans,
      [planId]: { ...plan, documents: progress },
    },
  };
};

const withSessionProgress = (
  state: DreamState,
  planId: string,
  mark: NormalizedMark,
  progress: DreamSessionProgress,
): DreamState => {
  const plan: DreamPlanState = state.plans[planId] ?? {};
  const sessions = plan.sessions ?? {};
  const agent = mark.agent ?? "";
  const sessionId = mark.session ?? "";
  const segmentId = mark.segment ?? "";
  const bySession = sessions[agent] ?? {};
  const bySegment = bySession[sessionId] ?? {};
  return {
    ...state,
    plans: {
      ...state.plans,
      [planId]: {
        ...plan,
        sessions: {
          ...sessions,
          [agent]: {
            ...bySession,
            [sessionId]: { ...bySegment, [segmentId]: progress },
          },
        },
      },
    },
  };
};

export type MarkPreview = {
  readonly workspace: string;
  readonly statePath: string;
  readonly plan: DreamMarkResult["plan"];
  readonly kind: "document" | "session";
  readonly changed: boolean;
  readonly token: string;
  readonly progress: DreamSessionProgress | DreamDocumentProgress;
  readonly warnings: readonly string[];
};

export const prepareDreamMark = (root: string, request: DreamMarkRequest): MarkPreview => {
  const resolvedRoot = root;
  const mark = normalizeMarkRequest(resolvedRoot, request);
  const state = readDreamState(resolvedRoot);
  if (mark.kind === "document") {
    const evaluated = evaluateDocument(state, mark);
    return {
      workspace: resolvedRoot,
      statePath: dreamStateFile(resolvedRoot),
      plan: {
        id: mark.plan.id,
        name: mark.plan.name,
        lifecycle: mark.plan.lifecycle,
        dir: mark.plan.dir,
      },
      kind: "document",
      changed: evaluated.changed,
      token: evaluated.token,
      progress: evaluated.progress,
      warnings: [],
    };
  }
  const evaluated = evaluateSession(resolvedRoot, state, mark);
  return {
    workspace: resolvedRoot,
    statePath: dreamStateFile(resolvedRoot),
    plan: {
      id: mark.plan.id,
      name: mark.plan.name,
      lifecycle: mark.plan.lifecycle,
      dir: mark.plan.dir,
    },
    kind: "session",
    changed: evaluated.changed,
    token: evaluated.token,
    progress: evaluated.progress,
    warnings: evaluated.warnings,
  };
};

export const commitDreamMark = (root: string, request: DreamMarkRequest): DreamMarkResult => {
  const resolvedRoot = root;
  const mark = normalizeMarkRequest(resolvedRoot, request);
  return withLock(resolvedRoot, (): DreamMarkResult => {
    ensureWorkspace(resolvedRoot);
    const state = readDreamState(resolvedRoot);
    if (mark.kind === "document") {
      const evaluated = evaluateDocument(state, mark);
      if (evaluated.changed)
        writeDreamState(
          resolvedRoot,
          withDocumentProgress(state, mark.plan.id, evaluated.progress),
        );
      return {
        success: true,
        workspace: resolvedRoot,
        statePath: dreamStateFile(resolvedRoot),
        plan: {
          id: mark.plan.id,
          name: mark.plan.name,
          lifecycle: mark.plan.lifecycle,
          dir: mark.plan.dir,
        },
        kind: "document",
        changed: evaluated.changed,
        token: evaluated.token,
        progress: evaluated.progress,
        warnings: [],
      };
    }
    const evaluated = evaluateSession(resolvedRoot, state, mark);
    if (evaluated.changed)
      writeDreamState(
        resolvedRoot,
        withSessionProgress(state, mark.plan.id, mark, evaluated.progress),
      );
    return {
      success: true,
      workspace: resolvedRoot,
      statePath: dreamStateFile(resolvedRoot),
      plan: {
        id: mark.plan.id,
        name: mark.plan.name,
        lifecycle: mark.plan.lifecycle,
        dir: mark.plan.dir,
      },
      kind: "session",
      changed: evaluated.changed,
      token: evaluated.token,
      progress: evaluated.progress,
      warnings: evaluated.warnings,
    };
  });
};
