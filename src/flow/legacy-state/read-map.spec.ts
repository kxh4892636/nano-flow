import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LegacyStateError } from "./errors";
import { createLegacyPlanMapper, mapLegacyPlanPath } from "./plan-map";
import { readLegacyBindings, readLegacyDreamState } from "./read";

const roots: string[] = [];
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "nnf-legacy-read-"));
  roots.push(root);
  return root;
};

const write = (file: string, content: string): void => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content, "utf8");
};

const writePlan = (root: string, lifecycle: string, name: string, id: string): void => {
  write(
    join(root, ".agents", "plans", lifecycle, name, "spec.md"),
    `---\nid: ${id}\nname: "${name}"\ndescription: "x"\nstatus: pending\n---\n\n# ${name}\n`,
  );
};

afterEach((): void => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("legacy readers", () => {
  it("returns missing bindings without touching disk", () => {
    const root = makeRoot();
    const read = readLegacyBindings(join(root, "missing.json"));
    expect(read).toEqual({
      file: join(root, "missing.json"),
      exists: false,
      records: [],
      skipped: 0,
      warnings: [],
    });
  });

  it("reads bindings, skips invalid entries and sorts sessions", () => {
    const root = makeRoot();
    const file = join(root, "bindings.json");
    write(
      file,
      JSON.stringify({
        s2: {
          planPath: ".agents/domains/demo/plans/active/2026-01-02-乙",
          cwd: root,
          boundAt: "2026-01-02T00:00:00.000Z",
        },
        s1: {
          planPath: ".agents/domains/demo/plans/active/2026-01-01-甲",
          cwd: root,
          boundAt: "2026-01-01T00:00:00.000Z",
        },
        bad: { planPath: "" },
        worse: 42,
      }),
    );
    const read = readLegacyBindings(file);
    expect(read.exists).toBe(true);
    expect(read.records.map((r) => r.sessionId)).toEqual(["s1", "s2"]);
    expect(read.records[0]).toEqual({
      sessionId: "s1",
      planPath: ".agents/domains/demo/plans/active/2026-01-01-甲",
      cwd: root,
      boundAt: "2026-01-01T00:00:00.000Z",
    });
    expect(read.skipped).toBe(2);
    expect(read.warnings).toHaveLength(1);
  });

  it("rejects malformed bindings JSON and non-object roots", () => {
    const root = makeRoot();
    const broken = join(root, "broken.json");
    write(broken, "{oops");
    expect(() => readLegacyBindings(broken)).toThrow(LegacyStateError);
    const array = join(root, "array.json");
    write(array, "[]");
    expect(() => readLegacyBindings(array)).toThrow(/JSON 对象/u);
  });

  it("reads dream v3 sessions, ignores logHints and reports unsupported versions", () => {
    const root = makeRoot();
    const file = join(root, "dream.json");
    write(
      file,
      JSON.stringify({
        version: 3,
        plans: {
          ".agents/domains/demo/plans/active/2026-01-01-甲": {
            sessions: {
              s2: { lastTurn: 7, updatedAt: "2026-01-03T00:00:00.000Z" },
              s1: { lastTurn: 5 },
              bad: { lastTurn: -1 },
            },
          },
          broken: { sessions: null },
        },
        logHints: { a: { offset: 1 }, b: { offset: 2 } },
      }),
    );
    const read = readLegacyDreamState(file);
    expect(read.supported).toBe(true);
    expect(read.version).toBe(3);
    expect(read.plans).toHaveLength(1);
    expect(read.plans[0]?.sessions).toEqual([
      { sessionId: "s1", lastTurn: 5 },
      { sessionId: "s2", lastTurn: 7, updatedAt: "2026-01-03T00:00:00.000Z" },
    ]);
    expect(read.skipped).toBe(2);
    expect(read.ignoredLogHints).toBe(2);
    expect(read.warnings.join("\n")).toContain("logHints");

    const old = join(root, "old.json");
    write(old, JSON.stringify({ version: 2, plans: { anything: {} } }));
    const oldRead = readLegacyDreamState(old);
    expect(oldRead.supported).toBe(false);
    expect(oldRead.plans).toEqual([]);
    expect(oldRead.warnings[0]).toContain("版本 2");
  });

  it("rejects malformed dream JSON", () => {
    const root = makeRoot();
    const file = join(root, "dream.json");
    write(file, "nope");
    expect(() => readLegacyDreamState(file)).toThrow(LegacyStateError);
  });
});

describe("legacy plan mapping", () => {
  it("maps old lifecycle paths to new plans by stable id", () => {
    const root = makeRoot();
    writePlan(root, "active", "2026-01-01-甲", "id-active");
    writePlan(root, "backup", "2026-01-02-乙", "id-backup");
    const active = mapLegacyPlanPath(root, ".agents/domains/demo/plans/active/2026-01-01-甲");
    expect(active.status).toBe("mapped");
    expect(active.planId).toBe("id-active");
    expect(active.planName).toBe("2026-01-01-甲");
    expect(active.lifecycle).toBe("active");
    const backup = mapLegacyPlanPath(root, ".agents/domains/demo/plans/archived/2026-01-02-乙");
    expect(backup.planId).toBe("id-backup");
    expect(backup.lifecycle).toBe("backup");
  });

  it("maps absolute paths inside root and rejects paths outside or unknown", () => {
    const root = makeRoot();
    writePlan(root, "reference", "2026-01-03-丙", "id-ref");
    const absolute = join(
      root,
      ".agents",
      "domains",
      "demo",
      "plans",
      "reference",
      "2026-01-03-丙",
    );
    expect(mapLegacyPlanPath(root, absolute).planId).toBe("id-ref");
    expect(mapLegacyPlanPath(root, "/outside/plan").reason).toBe("outside-workspace");
    expect(mapLegacyPlanPath(root, ".agents/domains/demo/plans/active/2099-01-01-无").reason).toBe(
      "plan-not-found",
    );
    expect(mapLegacyPlanPath(root, "random/path").reason).toBe("unrecognized-legacy-path");
  });

  it("uses explicit migration ids and supports cwd-relative paths", () => {
    const root = makeRoot();
    writePlan(root, "backup", "2026-01-04-丁", "id-new");
    const mapper = createLegacyPlanMapper(root, {
      ".agents/domains/demo/plans/archived/2026-01-04-丁": "id-new",
    });
    const mapped = mapper(".agents/domains/demo/plans/archived/2026-01-04-丁");
    expect(mapped).toMatchObject({
      status: "mapped",
      planId: "id-new",
      planName: "2026-01-04-丁",
      lifecycle: "backup",
    });
    const relative = mapper("2026-01-04-丁", join(root, "sub", "dir"));
    expect(relative.status).toBe("unmapped");
  });
});
