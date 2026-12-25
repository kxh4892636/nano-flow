import { readFileSync } from "node:fs";
import path from "node:path";
import { atomicWrite, lstatOrUndefined } from "../files";
import {
  DREAM_STATE_RELATIVE_PATH,
  DREAM_STATE_VERSION,
  type DreamPlanState,
  type DreamSessionProgress,
  type DreamState,
} from "./types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const dreamStateFile = (root: string): string =>
  path.join(path.resolve(root), ...DREAM_STATE_RELATIVE_PATH.split("/"));

const parseSessionProgress = (value: unknown): DreamSessionProgress | undefined => {
  if (!isRecord(value)) return undefined;
  const { token, records, bytes, seq, updatedAt } = value;
  if (typeof token !== "string" || token.trim() === "") return undefined;
  if (typeof records !== "number" || !Number.isInteger(records) || records < 0) return undefined;
  if (typeof updatedAt !== "string" || updatedAt.trim() === "") return undefined;
  if (bytes !== undefined && (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0))
    return undefined;
  if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0))
    return undefined;
  return {
    token,
    records,
    updatedAt,
    ...(bytes === undefined ? {} : { bytes }),
    ...(seq === undefined ? {} : { seq }),
  };
};

const parsePlanState = (value: unknown): DreamPlanState => {
  if (!isRecord(value)) return {};
  const documents = (() => {
    const raw = value["documents"];
    if (!isRecord(raw)) return undefined;
    const { token, fingerprint, updatedAt } = raw;
    if (
      typeof token !== "string" ||
      token.trim() === "" ||
      typeof fingerprint !== "string" ||
      fingerprint.trim() === "" ||
      typeof updatedAt !== "string" ||
      updatedAt.trim() === ""
    )
      return undefined;
    return { token, fingerprint, updatedAt };
  })();
  const sessionsRaw = value["sessions"];
  const sessions: Record<string, Record<string, Record<string, DreamSessionProgress>>> = {};
  if (isRecord(sessionsRaw)) {
    for (const [agent, bySession] of Object.entries(sessionsRaw)) {
      if (!isRecord(bySession)) continue;
      const agentMap: Record<string, Record<string, DreamSessionProgress>> = {};
      for (const [sessionId, bySegment] of Object.entries(bySession)) {
        if (!isRecord(bySegment)) continue;
        const segmentMap: Record<string, DreamSessionProgress> = {};
        for (const [segmentId, rawProgress] of Object.entries(bySegment)) {
          const progress = parseSessionProgress(rawProgress);
          if (progress !== undefined) segmentMap[segmentId] = progress;
        }
        if (Object.keys(segmentMap).length > 0) agentMap[sessionId] = segmentMap;
      }
      if (Object.keys(agentMap).length > 0) sessions[agent] = agentMap;
    }
  }
  return {
    ...(documents === undefined ? {} : { documents }),
    ...(Object.keys(sessions).length === 0 ? {} : { sessions }),
  };
};

export const emptyDreamState = (): DreamState => ({
  version: DREAM_STATE_VERSION,
  plans: {},
  extras: {},
});

export const readDreamState = (root: string): DreamState => {
  const file = dreamStateFile(root);
  const stat = lstatOrUndefined(file);
  if (stat === undefined) return emptyDreamState();
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to read non-regular dream state file: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Invalid dream state JSON: ${file}`, { cause: error });
  }
  if (!isRecord(parsed) || parsed["version"] !== DREAM_STATE_VERSION) {
    throw new Error(`Unsupported dream state format: ${file}`);
  }
  const { version: _version, plans: rawPlans, ...extras } = parsed;
  const plans: Record<string, DreamPlanState> = {};
  if (isRecord(rawPlans)) {
    for (const [planId, rawPlan] of Object.entries(rawPlans)) {
      const plan = parsePlanState(rawPlan);
      if (plan.documents !== undefined || plan.sessions !== undefined) plans[planId] = plan;
    }
  }
  return { version: DREAM_STATE_VERSION, plans, extras };
};

export const writeDreamState = (root: string, state: DreamState): void => {
  const payload = {
    ...state.extras,
    version: DREAM_STATE_VERSION,
    plans: state.plans,
  };
  atomicWrite(dreamStateFile(root), `${JSON.stringify(payload, null, 2)}\n`);
};
