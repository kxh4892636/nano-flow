import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LegacyStateError } from "./errors";
import type { LegacyDreamEntry, LegacyDreamSessionState, LegacyHighWater } from "./types";

export const DREAM_STATE_FILE = ".agents/.local/dream.json";

export const dreamStatePath = (root: string): string => join(resolve(root), DREAM_STATE_FILE);

export const serializeDreamState = (state: Record<string, unknown>): string =>
  `${JSON.stringify(state, null, 2)}\n`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

export const readDreamStateRaw = (root: string): Record<string, unknown> | null => {
  const file = dreamStatePath(root);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LegacyStateError("dream-state-invalid", `无法解析 Dream 状态文件 ${file}: ${reason}`);
  }
  if (!isRecord(raw))
    throw new LegacyStateError("dream-state-invalid", `Dream 状态文件必须是对象: ${file}`);
  const version = raw["version"];
  if (version !== undefined && version !== 1)
    throw new LegacyStateError(
      "dream-state-version-unsupported",
      `Dream 状态文件版本不受支持: ${String(version)} (${file})`,
    );
  return raw;
};

const readSessions = (value: unknown): Record<string, LegacyDreamSessionState> => {
  const sessions: Record<string, LegacyDreamSessionState> = {};
  if (!isRecord(value)) return sessions;
  for (const [sessionId, raw] of Object.entries(value)) {
    if (!sessionId.trim() || !isRecord(raw)) continue;
    const lastTurn = raw["lastTurn"];
    if (typeof lastTurn !== "number" || !Number.isInteger(lastTurn) || lastTurn < 0) continue;
    const updatedAt = nonEmpty(raw["updatedAt"]);
    sessions[sessionId.trim()] = { lastTurn, ...(updatedAt !== null && { updatedAt }) };
  }
  return sessions;
};

export const readDreamLegacyEntries = (raw: Record<string, unknown> | null): LegacyDreamEntry[] => {
  if (raw === null) return [];
  const legacy = isRecord(raw["legacy"]) ? raw["legacy"] : null;
  const items = legacy !== null && Array.isArray(legacy["entries"]) ? legacy["entries"] : [];
  const entries: LegacyDreamEntry[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const originalPlanPath = nonEmpty(item["originalPlanPath"]);
    if (originalPlanPath === null) continue;
    entries.push({
      originalPlanPath,
      planId: nonEmpty(item["planId"]),
      planName: nonEmpty(item["planName"]),
      lifecycle: nonEmpty(item["lifecycle"]),
      sessions: readSessions(item["sessions"]),
    });
  }
  return entries;
};

const mergeEntry = (prev: LegacyDreamEntry, next: LegacyDreamEntry): LegacyDreamEntry => {
  const sessions: Record<string, LegacyDreamSessionState> = { ...prev.sessions };
  for (const [sessionId, session] of Object.entries(next.sessions)) {
    const old = sessions[sessionId];
    if (old === undefined || session.lastTurn > old.lastTurn) sessions[sessionId] = session;
    else if (session.lastTurn === old.lastTurn && old.updatedAt === undefined && session.updatedAt)
      sessions[sessionId] = { ...old, updatedAt: session.updatedAt };
  }
  return {
    originalPlanPath: next.originalPlanPath,
    planId: next.planId ?? prev.planId,
    planName: next.planName ?? prev.planName,
    lifecycle: next.lifecycle ?? prev.lifecycle,
    sessions,
  };
};

const sortEntry = (entry: LegacyDreamEntry): LegacyDreamEntry => ({
  ...entry,
  sessions: Object.fromEntries(
    Object.entries(entry.sessions).sort(([a], [b]) => a.localeCompare(b)),
  ),
});

export const mergeLegacyDreamState = (
  raw: Record<string, unknown> | null,
  entries: readonly LegacyDreamEntry[],
  meta: { readonly sourceFile: string; readonly importedAt: string },
): Record<string, unknown> => {
  const base: Record<string, unknown> = raw === null ? { version: 1, plans: {} } : { ...raw };
  if (base["version"] === undefined) base["version"] = 1;
  if (!isRecord(base["plans"])) base["plans"] = {};
  const merged = new Map<string, LegacyDreamEntry>();
  for (const entry of readDreamLegacyEntries(raw)) merged.set(entry.originalPlanPath, entry);
  for (const entry of entries) {
    const prev = merged.get(entry.originalPlanPath);
    merged.set(entry.originalPlanPath, prev ? mergeEntry(prev, entry) : entry);
  }
  const sorted = [...merged.values()]
    .sort((a, b) => a.originalPlanPath.localeCompare(b.originalPlanPath))
    .map(sortEntry);
  const previous = isRecord(base["legacy"]) ? base["legacy"] : {};
  base["legacy"] = {
    ...previous,
    sourceFile: meta.sourceFile,
    importedAt: meta.importedAt,
    entries: sorted,
  };
  return base;
};

export const readLegacyHighWater = (root: string): LegacyHighWater[] => {
  const entries = readDreamLegacyEntries(readDreamStateRaw(root));
  const out: LegacyHighWater[] = [];
  for (const entry of entries)
    for (const [sessionId, session] of Object.entries(entry.sessions))
      out.push({
        originalPlanPath: entry.originalPlanPath,
        planId: entry.planId,
        host: "dsh",
        sessionId,
        lastTurn: session.lastTurn,
        updatedAt: session.updatedAt ?? null,
      });
  return out.sort((a, b) =>
    `${a.originalPlanPath}\u0000${a.sessionId}`.localeCompare(
      `${b.originalPlanPath}\u0000${b.sessionId}`,
    ),
  );
};
