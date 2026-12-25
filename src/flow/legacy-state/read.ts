import { existsSync, readFileSync } from "node:fs";
import { LegacyStateError } from "./errors";
import type {
  LegacyBindingRecord,
  LegacyBindingsRead,
  LegacyDreamPlan,
  LegacyDreamRead,
  LegacyDreamSession,
} from "./types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const parseJson = (file: string, code: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LegacyStateError(code, `无法解析旧状态文件 ${file}: ${reason}`);
  }
};

export const readLegacyBindings = (file: string): LegacyBindingsRead => {
  if (!existsSync(file)) return { file, exists: false, records: [], skipped: 0, warnings: [] };
  const raw = parseJson(file, "legacy-bindings-invalid");
  if (!isRecord(raw))
    throw new LegacyStateError("legacy-bindings-invalid", `旧绑定表必须是 JSON 对象: ${file}`);
  const records: LegacyBindingRecord[] = [];
  let skipped = 0;
  for (const [sessionId, value] of Object.entries(raw)) {
    const planPath = isRecord(value) ? text(value["planPath"]) : "";
    if (!sessionId.trim() || !isRecord(value) || !planPath) {
      skipped += 1;
      continue;
    }
    records.push({
      sessionId: sessionId.trim(),
      planPath,
      cwd: text(value["cwd"]),
      boundAt: text(value["boundAt"]),
    });
  }
  records.sort((a: LegacyBindingRecord, b: LegacyBindingRecord): number =>
    a.sessionId.localeCompare(b.sessionId),
  );
  const warnings = skipped > 0 ? [`旧绑定表跳过 ${skipped} 条无效记录`] : [];
  return { file, exists: true, records, skipped, warnings };
};

const readDreamSession = (sessionId: string, raw: unknown): LegacyDreamSession | null => {
  const lastTurn = isRecord(raw) ? raw["lastTurn"] : undefined;
  if (
    !sessionId.trim() ||
    typeof lastTurn !== "number" ||
    !Number.isInteger(lastTurn) ||
    lastTurn < 0
  )
    return null;
  const updatedAt = isRecord(raw) ? text(raw["updatedAt"]) : "";
  return {
    sessionId: sessionId.trim(),
    lastTurn,
    ...(updatedAt && { updatedAt }),
  };
};

const readDreamPlans = (rawPlans: unknown): { plans: LegacyDreamPlan[]; skipped: number } => {
  const plans: LegacyDreamPlan[] = [];
  let skipped = 0;
  if (!isRecord(rawPlans)) return { plans, skipped };
  for (const [planPath, planRaw] of Object.entries(rawPlans)) {
    const sessionsRaw =
      isRecord(planRaw) && isRecord(planRaw["sessions"]) ? planRaw["sessions"] : null;
    if (!planPath.trim() || !sessionsRaw) {
      skipped += 1;
      continue;
    }
    const sessions: LegacyDreamSession[] = [];
    for (const [sessionId, sessionRaw] of Object.entries(sessionsRaw)) {
      const session = readDreamSession(sessionId, sessionRaw);
      if (session) sessions.push(session);
      else skipped += 1;
    }
    sessions.sort((a: LegacyDreamSession, b: LegacyDreamSession): number =>
      a.sessionId.localeCompare(b.sessionId),
    );
    plans.push({ planPath: planPath.trim(), sessions });
  }
  plans.sort((a: LegacyDreamPlan, b: LegacyDreamPlan): number =>
    a.planPath.localeCompare(b.planPath),
  );
  return { plans, skipped };
};

export const readLegacyDreamState = (file: string): LegacyDreamRead => {
  const missing: LegacyDreamRead = {
    file,
    exists: false,
    version: null,
    supported: false,
    plans: [],
    ignoredLogHints: 0,
    skipped: 0,
    warnings: [],
  };
  if (!existsSync(file)) return missing;
  const raw = parseJson(file, "legacy-dream-invalid");
  if (!isRecord(raw))
    throw new LegacyStateError("legacy-dream-invalid", `旧 Dream 游标必须是 JSON 对象: ${file}`);
  const version = typeof raw["version"] === "number" ? raw["version"] : null;
  const ignoredLogHints = isRecord(raw["logHints"]) ? Object.keys(raw["logHints"]).length : 0;
  if (version !== 3) {
    return {
      file,
      exists: true,
      version,
      supported: false,
      plans: [],
      ignoredLogHints,
      skipped: 0,
      warnings: [`旧 Dream 游标版本 ${version ?? "未知"} 不受支持，按空游标处理`],
    };
  }
  const { plans, skipped } = readDreamPlans(raw["plans"]);
  const warnings = [
    ...(skipped > 0 ? [`旧 Dream 游标跳过 ${skipped} 条无效记录`] : []),
    ...(ignoredLogHints > 0
      ? [`忽略 ${ignoredLogHints} 条旧 logHints（绑定旧 log.jsonl 字节偏移，不能转为原生位置）`]
      : []),
  ];
  return {
    file,
    exists: true,
    version,
    supported: true,
    plans,
    ignoredLogHints,
    skipped,
    warnings,
  };
};
