import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dreamStatePath } from "./dream-state";
import { importLegacyState } from "./import";
import { previewLegacyImport } from "./preview";
import { legacyStatePath, readLegacyState } from "./state-file";
import { isSameWorkspace, workspacePathVariants } from "./workspace-match";

const roots: string[] = [];
const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nnf-legacy-isolation-"));
  roots.push(dir);
  return dir;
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

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

afterEach((): void => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const OLD_PATH = ".agents/domains/demo/plans/active/2026-01-01-同名";

describe("workspace path matching", () => {
  it("matches /home and /data00/home aliases only when physically provable", () => {
    const missing = `/data00/home/nnf-alias-missing-${process.pid}-${Date.now()}/projects/demo`;
    const alias = missing.replace(/^\/data00\/home\//u, "/home/");
    expect(isSameWorkspace(missing, alias)).toBe(false);
    expect(isSameWorkspace(alias, missing)).toBe(false);
    const root = makeTemp();
    expect(workspacePathVariants(root)).toEqual([realpathSync(root)]);
    expect(isSameWorkspace(root, `${root}-sibling`)).toBe(false);
    expect(isSameWorkspace(root, "relative/path")).toBe(false);
    expect(isSameWorkspace(root, "  ")).toBe(false);
    if (root.startsWith("/data00/home/")) {
      const homeAlias = root.replace(/^\/data00\/home\//u, "/home/");
      expect(isSameWorkspace(root, homeAlias)).toBe(true);
      expect(isSameWorkspace(homeAlias, root)).toBe(true);
    }
  });

  it("matches through a symlinked workspace path", () => {
    const root = makeTemp();
    const alias = join(root, "..", `alias-${process.pid}-${Date.now()}`);
    symlinkSync(root, alias, "dir");
    try {
      expect(isSameWorkspace(root, alias)).toBe(true);
      expect(isSameWorkspace(alias, root)).toBe(true);
    } finally {
      rmSync(alias, { force: true });
    }
  });
});

describe("two roots with the same legacy plan path", () => {
  const setup = (): {
    rootA: string;
    rootB: string;
    bindingsFile: string;
    dreamFile: string;
  } => {
    const rootA = makeTemp();
    const rootB = makeTemp();
    writePlan(rootA, "active", "2026-01-01-同名", "id-a");
    writePlan(rootB, "active", "2026-01-01-同名", "id-b");
    const bindingsFile = join(makeTemp(), "nano-flow-plan-bindings.json");
    write(
      bindingsFile,
      JSON.stringify({
        "s-a": { planPath: OLD_PATH, cwd: rootA, boundAt: "2026-01-01T00:00:00.000Z" },
        "s-b": { planPath: OLD_PATH, cwd: rootB, boundAt: "2026-01-02T00:00:00.000Z" },
        "s-missing": { planPath: OLD_PATH, cwd: "", boundAt: "2026-01-03T00:00:00.000Z" },
        "s-other": {
          planPath: OLD_PATH,
          cwd: "/data00/home/nnf-alias-user/projects/elsewhere",
          boundAt: "2026-01-04T00:00:00.000Z",
        },
      }),
    );
    const dreamFile = join(makeTemp(), "nano-flow-dream.json");
    write(
      dreamFile,
      JSON.stringify({
        version: 3,
        plans: {
          [OLD_PATH]: {
            sessions: {
              "s-a": { lastTurn: 4, updatedAt: "2026-01-05T00:00:00.000Z" },
              "s-b": { lastTurn: 7 },
              "s-ghost": { lastTurn: 9 },
            },
          },
        },
      }),
    );
    return { rootA, rootB, bindingsFile, dreamFile };
  };

  it("filters bindings and dream sessions by physical cwd without mixing roots", () => {
    const { rootA, rootB, bindingsFile, dreamFile } = setup();
    const previewA = previewLegacyImport({
      root: rootA,
      bindingsFile,
      dreamFile,
      importId: "imp-a",
      now: "2026-01-10T00:00:00.000Z",
    });
    expect(previewA.bindings.map((item) => [item.sessionId, item.action, item.reason])).toEqual([
      ["s-a", "add", "missing-log-path"],
      ["s-b", "skip", "foreign-workspace"],
      ["s-missing", "skip", "missing-cwd"],
      ["s-other", "skip", "foreign-workspace"],
    ]);
    expect(previewA.bindings[0]?.planId).toBe("id-a");
    expect(previewA.dream.map((item) => [item.sessionId, item.action, item.reason])).toEqual([
      ["s-a", "add", undefined],
      ["s-b", "skip", "foreign-workspace"],
      ["s-ghost", "skip", "workspace-unverified"],
    ]);
    expect(previewA.dream[0]?.planId).toBe("id-a");
    expect(previewA.warnings.join("\n")).toContain("旧绑定表跳过 2 条");
    expect(previewA.warnings.join("\n")).toContain("旧绑定表跳过 1 条缺少 cwd");
    expect(previewA.warnings.join("\n")).toContain("旧 Dream 游标跳过 1 个属于其他工作区");
    expect(previewA.warnings.join("\n")).toContain("旧 Dream 游标跳过 1 个无法确认");
    expect(existsSync(legacyStatePath(rootA))).toBe(false);
    expect(existsSync(dreamStatePath(rootA))).toBe(false);

    importLegacyState({ root: rootA, bindingsFile, dreamFile, importId: "imp-a" });
    expect(readLegacyState(rootA).bindings.map((binding) => binding.sessionId)).toEqual(["s-a"]);
    const dreamA = readJson(dreamStatePath(rootA))["legacy"] as {
      entries: {
        originalPlanPath: string;
        planId: string | null;
        sessions: Record<string, unknown>;
      }[];
    };
    expect(dreamA.entries).toHaveLength(1);
    expect(dreamA.entries[0]?.planId).toBe("id-a");
    expect(Object.keys(dreamA.entries[0]?.sessions ?? {})).toEqual(["s-a"]);

    const previewB = previewLegacyImport({
      root: rootB,
      bindingsFile,
      dreamFile,
      importId: "imp-b",
      now: "2026-01-11T00:00:00.000Z",
    });
    expect(previewB.bindings.filter((item) => item.action !== "skip")).toEqual([
      expect.objectContaining({ sessionId: "s-b", planId: "id-b", action: "add" }),
    ]);
    expect(previewB.dream.filter((item) => item.action !== "skip")).toEqual([
      expect.objectContaining({ sessionId: "s-b", planId: "id-b", action: "add" }),
    ]);
    importLegacyState({ root: rootB, bindingsFile, dreamFile, importId: "imp-b" });
    expect(readLegacyState(rootB).bindings.map((binding) => binding.sessionId)).toEqual(["s-b"]);
    expect(readLegacyState(rootA).bindings.map((binding) => binding.sessionId)).toEqual(["s-a"]);
  });

  it("skips dream sessions when no bindings verify the workspace", () => {
    const { rootA, dreamFile } = setup();
    const preview = previewLegacyImport({ root: rootA, dreamFile, importId: "imp-dream" });
    expect(preview.bindings).toEqual([]);
    expect(preview.dream.every((item) => item.action === "skip")).toBe(true);
    expect(new Set(preview.dream.map((item) => item.reason))).toEqual(
      new Set(["workspace-unverified"]),
    );
    expect(preview.changed).toBe(false);
    expect(preview.warnings.join("\n")).toContain("无法确认属于当前工作区");
    const result = importLegacyState({ root: rootA, dreamFile, importId: "imp-dream" });
    expect(result.written).toBe(false);
    expect(existsSync(dreamStatePath(rootA))).toBe(false);
    expect(existsSync(legacyStatePath(rootA))).toBe(false);
  });

  it("verifies sessions through /home <-> /data00/home aliases", () => {
    const root = makeTemp();
    writePlan(root, "active", "2026-01-01-同名", "id-alias");
    const alias = root.startsWith("/data00/home/")
      ? root.replace(/^\/data00\/home\//u, "/home/")
      : root;
    const bindingsFile = join(makeTemp(), "bindings.json");
    write(
      bindingsFile,
      JSON.stringify({
        "s-alias": { planPath: OLD_PATH, cwd: alias, boundAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    const dreamFile = join(makeTemp(), "dream.json");
    write(
      dreamFile,
      JSON.stringify({
        version: 3,
        plans: { [OLD_PATH]: { sessions: { "s-alias": { lastTurn: 2 } } } },
      }),
    );
    const preview = previewLegacyImport({ root, bindingsFile, dreamFile, importId: "imp-alias" });
    expect(preview.bindings[0]).toMatchObject({
      sessionId: "s-alias",
      planId: "id-alias",
      action: "add",
    });
    expect(preview.dream[0]).toMatchObject({
      sessionId: "s-alias",
      planId: "id-alias",
      action: "add",
    });
  });

  it("uses locally verified legacy bindings when importing dream alone", () => {
    const root = makeTemp();
    writePlan(root, "active", "2026-01-01-同名", "id-local");
    const bindingsFile = join(makeTemp(), "bindings.json");
    write(
      bindingsFile,
      JSON.stringify({
        s1: { planPath: OLD_PATH, cwd: root, boundAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    const dreamFile = join(makeTemp(), "dream.json");
    write(
      dreamFile,
      JSON.stringify({
        version: 3,
        plans: {
          [OLD_PATH]: {
            sessions: {
              s1: { lastTurn: 5 },
              "s-other": { lastTurn: 3 },
            },
          },
        },
      }),
    );
    importLegacyState({ root, bindingsFile, importId: "imp-bind" });
    const preview = previewLegacyImport({ root, dreamFile, importId: "imp-dream" });
    expect(preview.bindings).toEqual([]);
    expect(preview.dream.find((item) => item.sessionId === "s1")).toMatchObject({
      action: "add",
      planId: "id-local",
    });
    expect(preview.dream.find((item) => item.sessionId === "s-other")).toMatchObject({
      action: "skip",
      reason: "workspace-unverified",
    });
    expect(preview.changed).toBe(true);
    importLegacyState({ root, dreamFile, importId: "imp-dream" });
    const dream = readJson(dreamStatePath(root))["legacy"] as {
      entries: { sessions: Record<string, unknown> }[];
    };
    expect(Object.keys(dream.entries[0]?.sessions ?? {})).toEqual(["s1"]);
    expect(readLegacyState(root).bindings.map((binding) => binding.sessionId)).toEqual(["s1"]);
  });

  it("skips sessions with cross-workspace conflict evidence", () => {
    const rootA = makeTemp();
    const rootB = makeTemp();
    writePlan(rootA, "active", "2026-01-01-同名", "id-a");
    const bindingsA = join(makeTemp(), "bindings-a.json");
    write(
      bindingsA,
      JSON.stringify({
        s1: { planPath: OLD_PATH, cwd: rootA, boundAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    importLegacyState({ root: rootA, bindingsFile: bindingsA, importId: "imp-local" });
    const bindingsB = join(makeTemp(), "bindings-b.json");
    write(
      bindingsB,
      JSON.stringify({
        s1: { planPath: OLD_PATH, cwd: rootB, boundAt: "2026-01-02T00:00:00.000Z" },
      }),
    );
    const dreamFile = join(makeTemp(), "dream.json");
    write(
      dreamFile,
      JSON.stringify({
        version: 3,
        plans: { [OLD_PATH]: { sessions: { s1: { lastTurn: 5 } } } },
      }),
    );
    const preview = previewLegacyImport({
      root: rootA,
      bindingsFile: bindingsB,
      dreamFile,
      importId: "imp-conflict",
    });
    expect(preview.bindings[0]).toMatchObject({ action: "skip", reason: "workspace-conflict" });
    expect(preview.dream[0]).toMatchObject({ action: "skip", reason: "workspace-conflict" });
    expect(preview.changed).toBe(false);
    expect(preview.warnings.join("\n")).toContain("跨工作区矛盾证据");
    const result = importLegacyState({ root: rootA, bindingsFile: bindingsB, dreamFile });
    expect(result.written).toBe(false);
    expect(existsSync(dreamStatePath(rootA))).toBe(false);
  });
});
