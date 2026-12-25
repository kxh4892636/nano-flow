import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeRecord } from "../migrate/record";
import { mapLegacyPlanPath } from "./plan-map";

const roots: string[] = [];
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "nnf-stale-lifecycle-"));
  roots.push(root);
  return root;
};

const writePlan = (root: string, lifecycle: string, name: string, id: string): void => {
  const dir = join(root, ".agents/plans", lifecycle, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "spec.md"),
    `---\nid: ${id}\nname: "${name}"\ndescription: "x"\nstatus: pending\n---\n\n# ${name}\n`,
  );
};

afterEach((): void => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("stale lifecycle mapping via planIdByOldPath", () => {
  it("maps same domain and same name uniquely without scanning migration records", () => {
    const root = makeRoot();
    writePlan(root, "backup", "2026-01-01-X", "id-backup");
    writeRecord(root, {
      schemaVersion: 1,
      recordId: "20261225000000-stale",
      createdAt: "2026-12-25T00:00:00.000Z",
      status: "applied",
      backupPath: ".agents/.local/migrate/20261225000000-stale/domains",
      moves: [
        {
          from: ".agents/domains/demo/plans/archived/2026-01-01-X",
          to: ".agents/plans/backup/2026-01-01-X",
          kind: "plan",
        },
      ],
      edits: [],
      created: [],
      stateImport: null,
    });
    const stale = ".agents/domains/demo/plans/active/2026-01-01-X";
    expect(mapLegacyPlanPath(root, stale).planId).toBeUndefined();
    const map = { ".agents/domains/demo/plans/archived/2026-01-01-X": "id-backup" };
    expect(mapLegacyPlanPath(root, stale, undefined, map)).toMatchObject({
      status: "mapped",
      planId: "id-backup",
      planName: "2026-01-01-X",
      lifecycle: "backup",
    });
  });

  it("rejects cross-domain, ambiguous and log-only candidates", () => {
    const root = makeRoot();
    writePlan(root, "backup", "2026-01-01-X", "id-x");
    writePlan(root, "backup", "2026-01-02-A", "id-a");
    writePlan(root, "reference", "2026-01-02-A", "id-a-ref");
    writePlan(root, "backup", "2026-01-03-L", "id-l");
    mkdirSync(join(root, ".agents/.local/legacy-log-only/demo/plans/reference/2026-01-03-L"), {
      recursive: true,
    });
    const map = {
      ".agents/domains/demo/plans/archived/2026-01-01-X": "id-x",
      ".agents/domains/demo/plans/archived/2026-01-02-A": "id-a",
      ".agents/domains/demo/plans/reference/2026-01-02-A": "id-a-ref",
      ".agents/domains/demo/plans/archived/2026-01-03-L": "id-l",
    };
    expect(
      mapLegacyPlanPath(root, ".agents/domains/other/plans/active/2026-01-01-X", undefined, map)
        .planId,
    ).toBeUndefined();
    expect(
      mapLegacyPlanPath(root, ".agents/domains/demo/plans/active/2026-01-02-A", undefined, map)
        .reason,
    ).toBe("ambiguous-migration-move");
    expect(
      mapLegacyPlanPath(root, ".agents/domains/demo/plans/reference/2026-01-03-L", undefined, map)
        .reason,
    ).toBe("log-only-plan");
  });

  it("prefers an exact key over other same-name candidates", () => {
    const root = makeRoot();
    writePlan(root, "backup", "2026-01-02-A", "id-a");
    writePlan(root, "reference", "2026-01-02-A", "id-a-ref");
    const map = {
      ".agents/domains/demo/plans/archived/2026-01-02-A": "id-a",
      ".agents/domains/demo/plans/reference/2026-01-02-A": "id-a-ref",
    };
    expect(
      mapLegacyPlanPath(root, ".agents/domains/demo/plans/archived/2026-01-02-A", undefined, map)
        .planId,
    ).toBe("id-a");
    expect(
      mapLegacyPlanPath(root, ".agents/domains/demo/plans/active/2026-01-02-A", undefined, map)
        .reason,
    ).toBe("ambiguous-migration-move");
  });

  it("prefers explicit same-domain candidates over a later same-lifecycle plan", () => {
    const root = makeRoot();
    writePlan(root, "backup", "2026-01-02-A", "id-b");
    writePlan(root, "active", "2026-01-02-A", "id-c");
    const map = { ".agents/domains/demo/plans/archived/2026-01-02-A": "id-b" };
    expect(
      mapLegacyPlanPath(root, ".agents/domains/demo/plans/active/2026-01-02-A", undefined, map)
        .planId,
    ).toBe("id-b");
    expect(
      mapLegacyPlanPath(root, ".agents/domains/demo/plans/active/2026-01-02-A", undefined, {
        ...map,
        ".agents/domains/demo/plans/active/2026-01-02-A": "id-c",
      }).planId,
    ).toBe("id-c");
  });

  it("normalizes absolute alias paths before explicit lookup", () => {
    const root = makeRoot();
    writePlan(root, "backup", "2026-01-01-X", "id-x");
    const alias = join(root, "..", `alias-${process.pid}-${Date.now()}`);
    symlinkSync(root, alias, "dir");
    try {
      const oldAbs = join(alias, ".agents/domains/demo/plans/archived/2026-01-01-X");
      const map = { ".agents/domains/demo/plans/archived/2026-01-01-X": "id-x" };
      expect(mapLegacyPlanPath(root, oldAbs, undefined, map).planId).toBe("id-x");
    } finally {
      rmSync(alias, { force: true });
    }
  });
});
