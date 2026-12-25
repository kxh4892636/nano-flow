import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dreamStatePath, readLegacyHighWater } from "./dream-state";
import { importLegacyState, rollbackLegacyImport } from "./import";
import { LegacyStateError } from "./errors";
import { previewLegacyImport } from "./preview";
import { legacyStatePath, readLegacyState } from "./state-file";

const roots: string[] = [];
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "nnf-legacy-import-"));
  roots.push(root);
  mkdirSync(join(root, ".agents", "plans", "active"), { recursive: true });
  return root;
};

const write = (file: string, content: string): void => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content, "utf8");
};

const writeJson = (file: string, value: unknown): void => {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
};

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

const writePlan = (root: string, lifecycle: string, name: string, id: string): void => {
  write(
    join(root, ".agents", "plans", lifecycle, name, "spec.md"),
    `---\nid: ${id}\nname: "${name}"\ndescription: "x"\nstatus: pending\n---\n\n# ${name}\n`,
  );
};

const OLD_PATH = ".agents/domains/demo/plans/active/2026-01-01-甲";
const OLD_MISSING = ".agents/domains/demo/plans/active/2026-01-02-乙";

const makeSources = (root: string): { bindingsFile: string; dreamFile: string } => {
  const bindingsFile = join(root, "legacy", "nano-flow-plan-bindings.json");
  const dreamFile = join(root, "legacy", "nano-flow-dream.json");
  writeJson(bindingsFile, {
    s1: { planPath: OLD_PATH, cwd: root, boundAt: "2026-01-01T00:00:00.000Z" },
    s2: { planPath: OLD_MISSING, cwd: root, boundAt: "2026-01-02T00:00:00.000Z" },
  });
  writeJson(dreamFile, {
    version: 3,
    plans: {
      [OLD_PATH]: { sessions: { s1: { lastTurn: 5, updatedAt: "2026-01-03T00:00:00.000Z" } } },
      [OLD_MISSING]: { sessions: { s2: { lastTurn: 3 } } },
    },
    logHints: { [OLD_PATH]: { offset: 10 } },
  });
  return { bindingsFile, dreamFile };
};

afterEach((): void => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("legacy import preview", () => {
  it("previews mappings without writing any local state", () => {
    const root = makeRoot();
    writePlan(root, "active", "2026-01-01-甲", "id-1");
    const sources = makeSources(root);
    const preview = previewLegacyImport({
      root,
      ...sources,
      importId: "imp-1",
      now: "2026-01-10T00:00:00.000Z",
    });
    expect(existsSync(legacyStatePath(root))).toBe(false);
    expect(existsSync(dreamStatePath(root))).toBe(false);
    expect(preview.bindings).toHaveLength(2);
    expect(preview.bindings[0]).toMatchObject({
      sessionId: "s1",
      planId: "id-1",
      action: "add",
      reason: "missing-log-path",
    });
    expect(preview.bindings[1]).toMatchObject({
      sessionId: "s2",
      planId: null,
      action: "add",
      reason: "plan-not-found",
    });
    expect(preview.dream).toHaveLength(2);
    expect(preview.dream[0]).toMatchObject({
      originalPlanPath: OLD_PATH,
      sessionId: "s1",
      lastTurn: 5,
      planId: "id-1",
      action: "add",
    });
    expect(preview.dream[1]).toMatchObject({
      originalPlanPath: OLD_MISSING,
      planId: null,
      action: "add",
      reason: "plan-not-found",
    });
    expect(preview.counts).toEqual({ add: 4, update: 0, unchanged: 0, skip: 0 });
    expect(preview.changed).toBe(true);
    expect(preview.warnings.join("\n")).toContain("logHints");
  });

  it("requires an explicit legacy source file", () => {
    const root = makeRoot();
    expect(() => previewLegacyImport({ root })).toThrow(/显式提供/u);
  });

  it("rejects corrupt local state and unsupported dream state versions", () => {
    const root = makeRoot();
    const sources = makeSources(root);
    write(legacyStatePath(root), "{bad");
    expect(() => previewLegacyImport({ root, ...sources })).toThrow(LegacyStateError);
    rmSync(legacyStatePath(root));
    writeJson(dreamStatePath(root), { version: 2, plans: {} });
    expect(() => previewLegacyImport({ root, ...sources })).toThrow(/版本不受支持/u);
  });
});

describe("legacy import and rollback", () => {
  it("imports evidence and dream high-water idempotently, then rolls back", () => {
    const root = makeRoot();
    writePlan(root, "active", "2026-01-01-甲", "id-1");
    const sources = makeSources(root);
    const first = importLegacyState({
      root,
      ...sources,
      importId: "imp-1",
      now: "2026-01-10T00:00:00.000Z",
    });
    expect(first.written).toBe(true);
    expect(first.legacyStateWritten).toBe(true);
    expect(first.dreamStateWritten).toBe(true);
    expect(first.backupFile).toContain("imp-1.json");
    const state = readLegacyState(root);
    expect(state.bindings).toHaveLength(2);
    expect(state.bindings.find((b) => b.sessionId === "s1")?.planId).toBe("id-1");
    expect(state.bindings.find((b) => b.sessionId === "s2")?.planId).toBeNull();
    const dream = readJson(dreamStatePath(root));
    expect(dream["version"]).toBe(1);
    const legacy = dream["legacy"] as Record<string, unknown>;
    expect(legacy["sourceFile"]).toBe(sources.dreamFile);
    expect((legacy["entries"] as unknown[]).length).toBe(2);
    expect(readLegacyHighWater(root)).toHaveLength(2);

    const second = importLegacyState({ root, ...sources, now: "2026-01-11T00:00:00.000Z" });
    expect(second.changed).toBe(false);
    expect(second.written).toBe(false);
    expect(second.backupFile).toBeNull();
    expect(second.counts).toEqual({ add: 0, update: 0, unchanged: 4, skip: 0 });

    writePlan(root, "active", "2026-01-02-乙", "id-2");
    const third = importLegacyState({
      root,
      ...sources,
      importId: "imp-2",
      now: "2026-01-12T00:00:00.000Z",
    });
    expect(third.changed).toBe(true);
    expect(third.counts).toEqual({ add: 0, update: 2, unchanged: 2, skip: 0 });
    expect(readLegacyState(root).bindings.find((b) => b.sessionId === "s2")?.planId).toBe("id-2");
    const dreamEntries = (readJson(dreamStatePath(root))["legacy"] as Record<string, unknown>)[
      "entries"
    ] as { originalPlanPath: string; planId: string | null }[];
    expect(dreamEntries.find((e) => e.originalPlanPath === OLD_MISSING)?.planId).toBe("id-2");

    const rolledBack2 = rollbackLegacyImport({
      root,
      importId: "imp-2",
      now: "2026-01-13T00:00:00.000Z",
    });
    expect(rolledBack2.restored).toBe(true);
    expect(readLegacyState(root).bindings.find((b) => b.sessionId === "s2")?.planId).toBeNull();
    const rolledBack1 = rollbackLegacyImport({
      root,
      importId: "imp-1",
      now: "2026-01-14T00:00:00.000Z",
    });
    expect(rolledBack1.restored).toBe(true);
    expect(rolledBack1.state).toBeNull();
    expect(existsSync(legacyStatePath(root))).toBe(false);
    expect(existsSync(dreamStatePath(root))).toBe(false);
    const again = rollbackLegacyImport({ root, importId: "imp-1" });
    expect(again.alreadyRolledBack).toBe(true);
    expect(again.restored).toBe(false);
  });

  it("preserves existing dream plans and keeps the higher legacy high-water", () => {
    const root = makeRoot();
    writePlan(root, "active", "2026-01-01-甲", "id-1");
    const sources = makeSources(root);
    writeJson(sources.dreamFile, {
      version: 3,
      plans: {
        [OLD_PATH]: {
          sessions: {
            s1: { lastTurn: 5 },
            s2: { lastTurn: 3, updatedAt: "2026-01-06T00:00:00.000Z" },
          },
        },
        [OLD_MISSING]: { sessions: { s2: { lastTurn: 3 } } },
      },
    });
    const existingDream = {
      version: 1,
      plans: { "id-1": { documents: { lastProcessedAt: "2026-01-01T00:00:00.000Z" } } },
      legacy: {
        sourceFile: "older.json",
        importedAt: "2026-01-02T00:00:00.000Z",
        entries: [
          {
            originalPlanPath: OLD_PATH,
            planId: null,
            planName: null,
            lifecycle: null,
            sessions: {
              s1: { lastTurn: 9, updatedAt: "2026-01-05T00:00:00.000Z" },
              s2: { lastTurn: 1 },
            },
          },
        ],
      },
    };
    writeJson(dreamStatePath(root), existingDream);
    const preview = previewLegacyImport({ root, ...sources, importId: "imp-1" });
    const findDream = (path: string, sessionId: string) =>
      preview.dream.find((d) => d.originalPlanPath === path && d.sessionId === sessionId);
    expect(findDream(OLD_PATH, "s1")?.action).toBe("update");
    expect(findDream(OLD_PATH, "s2")?.action).toBe("update");
    expect(findDream(OLD_MISSING, "s2")?.action).toBe("add");
    importLegacyState({ root, ...sources, importId: "imp-1", now: "2026-01-10T00:00:00.000Z" });
    const after = readJson(dreamStatePath(root));
    expect(after["plans"]).toEqual(existingDream.plans);
    const entries = (after["legacy"] as Record<string, unknown>)["entries"] as {
      originalPlanPath: string;
      planId: string | null;
      sessions: Record<string, { lastTurn: number; updatedAt?: string }>;
    }[];
    const entry = entries.find((e) => e.originalPlanPath === OLD_PATH);
    expect(entry?.planId).toBe("id-1");
    expect(entry?.sessions["s1"]).toEqual({ lastTurn: 9, updatedAt: "2026-01-05T00:00:00.000Z" });
    expect(entry?.sessions["s2"]).toEqual({ lastTurn: 3, updatedAt: "2026-01-06T00:00:00.000Z" });
    const rolled = rollbackLegacyImport({ root, importId: "imp-1" });
    expect(rolled.restored).toBe(true);
    expect(readJson(dreamStatePath(root))).toEqual(existingDream);
  });

  it("skips conflicting plan ids and detects rollback conflicts", () => {
    const root = makeRoot();
    writePlan(root, "active", "2026-01-01-甲", "id-1");
    const sources = makeSources(root);
    writeJson(legacyStatePath(root), {
      schemaVersion: 1,
      bindings: [
        {
          origin: "legacy",
          host: "dsh",
          sessionId: "s1",
          planId: "id-other",
          legacyPlanPath: OLD_PATH,
          cwd: root,
          boundAt: "2026-01-01T00:00:00.000Z",
          source: "old.json",
          importedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const preview = previewLegacyImport({ root, ...sources, importId: "imp-1" });
    expect(preview.bindings.find((b) => b.sessionId === "s1")?.action).toBe("skip");
    expect(preview.bindings.find((b) => b.sessionId === "s1")?.reason).toBe("plan-id-conflict");
    importLegacyState({ root, ...sources, importId: "imp-1" });
    write(legacyStatePath(root), "{}\n");
    expect(() => rollbackLegacyImport({ root, importId: "imp-1" })).toThrow(/已在本导入之后变化/u);
    expect(() => rollbackLegacyImport({ root, importId: "missing" })).toThrow(/找不到导入备份/u);
  });

  it("completes rollback after a partial or full restore without backup update", () => {
    const root = makeRoot();
    writePlan(root, "active", "2026-01-01-甲", "id-1");
    const sources = makeSources(root);
    importLegacyState({ root, ...sources, importId: "imp-partial" });
    rmSync(legacyStatePath(root), { force: true });
    const partial = rollbackLegacyImport({ root, importId: "imp-partial" });
    expect(partial.restored).toBe(true);
    expect(existsSync(legacyStatePath(root))).toBe(false);
    expect(existsSync(dreamStatePath(root))).toBe(false);

    importLegacyState({ root, ...sources, importId: "imp-full" });
    rmSync(legacyStatePath(root), { force: true });
    rmSync(dreamStatePath(root), { force: true });
    const full = rollbackLegacyImport({ root, importId: "imp-full" });
    expect(full.restored).toBe(true);
    expect(existsSync(legacyStatePath(root))).toBe(false);
    expect(existsSync(dreamStatePath(root))).toBe(false);
    const again = rollbackLegacyImport({ root, importId: "imp-full" });
    expect(again.alreadyRolledBack).toBe(true);
  });
});
