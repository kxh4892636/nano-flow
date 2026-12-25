import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  MigrationConflictError,
  MigrationCrashError,
  executeMigration,
  planMigration,
  previewRollback,
  rollbackMigration,
  type MigrationCrashStep,
} from "./index";

const workspaceRoot = path.resolve(import.meta.dirname, "../../../../..");
const tempBase = path.join(workspaceRoot, ".temp", "review-migrate");
const temporaryRoots: string[] = [];
const temporaryFiles: string[] = [];

const createTemp = (): string => {
  mkdirSync(tempBase, { recursive: true });
  const directory = mkdtempSync(path.join(tempBase, "ws-"));
  temporaryRoots.push(directory);
  return directory;
};

const writeFile = (root: string, rel: string, content: string): void => {
  const target = path.join(root, rel);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
};

const readText = (root: string, rel: string): string => readFileSync(path.join(root, rel), "utf8");

const snapshot = (root: string): Record<string, string> => {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }) as Dirent[]) {
      const full = path.join(directory, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (rel === ".git" || rel.startsWith(".git/")) continue;
      if (rel === ".agents/.local" || rel.startsWith(".agents/.local/")) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files[rel] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  return files;
};

const restoredSnapshot = (before: Record<string, string>): Record<string, string> => ({
  ...before,
  ".gitignore": `${before[".gitignore"] ?? ""}/.agents/.local/\n`,
});

const note = (name: string): string =>
  `---\nname: "${name}"\ndescription: "fixture note"\nstatus: in_progress\nnext_step: "继续"\n---\n\n# ${name}\n`;
const spec = (name: string): string =>
  `---\nname: "${name}"\ndescription: "fixture"\nstatus: in_progress\n---\n\n# ${name}\n`;

const stateFile = (prefix: string, value: unknown): string => {
  const file = path.join(tempBase, `${prefix}-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(value), "utf8");
  temporaryFiles.push(file);
  return file;
};

const createWorkspace = (): { root: string; bindingsFile: string; dreamFile: string } => {
  const root = createTemp();
  writeFile(root, "AGENTS.md", "# Project\n\n- keep this rule\n");
  writeFile(root, ".gitignore", "node_modules\n");
  writeFile(root, ".agents/domains/GUIDE.md", "# GUIDE\n\n- see [common](common/CONTEXT.md)\n");
  writeFile(root, ".agents/domains/CONTEXT-MAP.md", "# map\n\n[common](common/CONTEXT.md)\n");
  writeFile(
    root,
    ".agents/domains/common/CONTEXT.md",
    '---\nname: "Common"\ndescription: "共享"\n---\n\n# Common\n\n[plan](plans/archived/2026-01-01-计划甲/spec.md)\n',
  );
  writeFile(
    root,
    ".agents/domains/common/plans/archived/2026-01-01-计划甲/spec.md",
    spec("plan-a"),
  );
  writeFile(
    root,
    ".agents/domains/common/plans/archived/2026-01-01-计划甲/001-示例笔记.md",
    `${note("001-示例笔记")}\n[next](../../reference/2026-03-03-计划丙/spec.md)\n`,
  );
  writeFile(root, ".agents/domains/common/plans/archived/2026-01-01-计划甲/log.jsonl", '{"v":2}\n');
  writeFile(
    root,
    ".agents/domains/common/plans/reference/2026-03-03-计划丙/spec.md",
    spec("plan-c"),
  );
  writeFile(
    root,
    ".agents/domains/wiki/CONTEXT.md",
    '---\nname: "Wiki"\ndescription: "Wiki 域"\n---\n# Wiki\n',
  );
  writeFile(root, ".agents/domains/wiki/plans/reference/2026-04-04-仅日志/log.jsonl", '{"v":2}\n');
  writeFile(
    root,
    ".agents/skills/domain-common/SKILL.md",
    '---\nname: "domain-common"\ndescription: "manual"\n---\n\n[context](../../domains/common/CONTEXT.md)\n',
  );
  const bindingsFile = stateFile("bindings", {
    s1: {
      planPath: ".agents/domains/common/plans/archived/2026-01-01-计划甲",
      cwd: root,
      boundAt: "2026-12-01T00:00:00.000Z",
    },
  });
  const dreamFile = stateFile("dream", {
    version: 3,
    plans: {
      ".agents/domains/common/plans/archived/2026-01-01-计划甲": {
        sessions: { s2: { lastTurn: 7, updatedAt: "2026-12-02T00:00:00.000Z" } },
      },
    },
  });
  return { root, bindingsFile, dreamFile };
};

afterEach((): void => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
  for (const file of temporaryFiles.splice(0)) rmSync(file, { force: true });
});

describe("migration safety", (): void => {
  test("an interrupted migration leaves a recoverable journal, not an already-migrated workspace", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    const state = { bindingsFile, dreamFile };
    const before = snapshot(root);
    expect(() => executeMigration(root, { ...state, crashAfter: "backup" })).toThrow(
      MigrationCrashError,
    );
    const interrupted = planMigration(root, state);
    expect(interrupted.status).toBe("blocked");
    expect(interrupted.errors.join(" ")).toMatch(/Incomplete migration record/u);
    const rollback = rollbackMigration(root);
    expect(rollback).toMatchObject({ success: true, rolledBack: true, alreadyRolledBack: false });
    expect(snapshot(root)).toEqual(restoredSnapshot(before));
    expect(existsSync(path.join(root, ".agents/.local/legacy-state.json"))).toBe(false);
    expect(existsSync(path.join(root, ".agents/.local/dream.json"))).toBe(false);
    expect(planMigration(root, state).status).toBe("ready");
    expect(executeMigration(root, state)).toMatchObject({ status: "migrated" });
  });

  test.each<MigrationCrashStep>(["workspace", "moves", "check", "legacy-state"])(
    "recovers from a crash after the %s step",
    (step: MigrationCrashStep): void => {
      const { root, bindingsFile, dreamFile } = createWorkspace();
      const state = { bindingsFile, dreamFile };
      const before = snapshot(root);
      expect(() => executeMigration(root, { ...state, crashAfter: step })).toThrow(
        `Injected migration crash after ${step}`,
      );
      expect(planMigration(root, state).status).toBe("blocked");
      rollbackMigration(root);
      expect(snapshot(root)).toEqual(restoredSnapshot(before));
      expect(existsSync(path.join(root, ".agents/.local/legacy-state.json"))).toBe(false);
    },
  );

  test("rejects a traversal record id before reading or writing anything", (): void => {
    const { root } = createWorkspace();
    executeMigration(root);
    const escaped = path.join(tempBase, `escaped-${path.basename(root)}.txt`);
    temporaryFiles.push(escaped);
    writeFile(
      root,
      ".temp/evil.json",
      JSON.stringify({
        schemaVersion: 1,
        recordId: "../../../.temp/evil",
        createdAt: "2026-12-25T00:00:00.000Z",
        status: "applied",
        backupPath: "nope",
        moves: [],
        edits: [
          { oldPath: `../${path.basename(escaped)}`, newPath: "x", before: "PWN", after: "" },
        ],
        created: [],
        stateImport: null,
      }),
    );
    expect(() => previewRollback(root, "../../../.temp/evil")).toThrow(/Invalid path segment/u);
    expect(() => rollbackMigration(root, { recordId: "../../../.temp/evil" })).toThrow(
      /Invalid path segment/u,
    );
    expect(existsSync(escaped)).toBe(false);
  });

  test("rejects record paths that escape the workspace before changing files", (): void => {
    const { root } = createWorkspace();
    executeMigration(root);
    const escaped = path.join(tempBase, `escaped-${path.basename(root)}.txt`);
    const victim = path.join(tempBase, `victim-${path.basename(root)}.txt`);
    temporaryFiles.push(escaped, victim);
    writeFileSync(victim, "keep\n", "utf8");
    const baseRecord = {
      schemaVersion: 1,
      createdAt: "2026-12-25T00:00:00.000Z",
      status: "applied",
      moves: [],
      edits: [],
      created: [],
      stateImport: null,
    };
    const editId = `edit-${randomUUID().slice(0, 8)}`;
    writeFile(
      root,
      `.agents/.local/migrate/${editId}.json`,
      JSON.stringify({
        ...baseRecord,
        recordId: editId,
        backupPath: `.agents/.local/migrate/${editId}/domains`,
        edits: [
          { oldPath: `../${path.basename(escaped)}`, newPath: "x", before: "PWN", after: "" },
        ],
      }),
    );
    expect(() => rollbackMigration(root, { recordId: editId })).toThrow(/escapes workspace/u);
    expect(existsSync(escaped)).toBe(false);
    const backupId = `backup-${randomUUID().slice(0, 8)}`;
    writeFile(
      root,
      `.agents/.local/migrate/${backupId}.json`,
      JSON.stringify({ ...baseRecord, recordId: backupId, backupPath: "../outside" }),
    );
    expect(() => rollbackMigration(root, { recordId: backupId })).toThrow(/escapes workspace/u);
    const createdId = `created-${randomUUID().slice(0, 8)}`;
    writeFile(
      root,
      `.agents/.local/migrate/${createdId}.json`,
      JSON.stringify({
        ...baseRecord,
        recordId: createdId,
        backupPath: `.agents/.local/migrate/${createdId}/domains`,
        created: [{ path: `../${path.basename(victim)}`, kind: "file", content: "x" }],
      }),
    );
    expect(() => rollbackMigration(root, { recordId: createdId })).toThrow(/escapes workspace/u);
    expect(readFileSync(victim, "utf8")).toBe("keep\n");
    expect(existsSync(path.join(root, ".agents/plans"))).toBe(true);
  });

  test("skips a corrupt record for default rollback and rejects it explicitly", (): void => {
    const { root } = createWorkspace();
    const before = snapshot(root);
    executeMigration(root);
    writeFile(root, ".agents/.local/migrate/bad.json", "{bad");
    expect(() => rollbackMigration(root, { recordId: "bad" })).toThrow(/Invalid migration record/u);
    expect(rollbackMigration(root)).toMatchObject({ rolledBack: true, keptPrivateIgnore: true });
    expect(snapshot(root)).toEqual(restoredSnapshot(before));
  });

  test("refuses to roll back over edits made after migration", (): void => {
    const { root } = createWorkspace();
    const result = executeMigration(root) as { recordId: string };
    appendFileSync(path.join(root, "AGENTS.md"), "\n- user rule after migration\n", "utf8");
    expect(() => rollbackMigration(root, { recordId: result.recordId })).toThrow(
      MigrationConflictError,
    );
    expect(() => rollbackMigration(root, { recordId: result.recordId })).toThrow(
      /Rollback conflict: .*changed after migration/u,
    );
    expect(readText(root, "AGENTS.md")).toContain("- user rule after migration");
    expect(existsSync(path.join(root, ".agents/plans"))).toBe(true);
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
  });

  test("refuses to roll back when a moved source is missing", (): void => {
    const { root } = createWorkspace();
    const result = executeMigration(root) as { recordId: string };
    rmSync(path.join(root, ".agents/plans/backup/2026-01-01-计划甲"), { recursive: true });
    expect(() => rollbackMigration(root, { recordId: result.recordId })).toThrow(
      /Rollback conflict: moved source missing/u,
    );
    expect(existsSync(path.join(root, ".agents/plans"))).toBe(true);
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
  });

  test("refuses to roll back over a changed created file", (): void => {
    const { root } = createWorkspace();
    const result = executeMigration(root) as { recordId: string };
    const created = ".agents/skills/domain-wiki/SKILL.md";
    appendFileSync(path.join(root, created), "\n- user skill note\n", "utf8");
    expect(() => rollbackMigration(root, { recordId: result.recordId })).toThrow(
      /Rollback conflict: created file changed/u,
    );
    expect(readText(root, created)).toContain("- user skill note");
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
  });

  test("refuses to roll back when imported legacy state changed after migration", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    const result = executeMigration(root, { bindingsFile, dreamFile }) as { recordId: string };
    const statePath = path.join(root, ".agents/.local/legacy-state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { updatedAt: string };
    state.updatedAt = "2026-12-31T00:00:00.000Z";
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
    expect(() => rollbackMigration(root, { recordId: result.recordId })).toThrow(
      MigrationConflictError,
    );
    expect(() => rollbackMigration(root, { recordId: result.recordId })).toThrow(
      /Rollback conflict:/u,
    );
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({
      updatedAt: "2026-12-31T00:00:00.000Z",
    });
    expect(existsSync(path.join(root, ".agents/plans"))).toBe(true);
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
  });

  test("keeps non-empty created directories and reports them", (): void => {
    const { root } = createWorkspace();
    const result = executeMigration(root) as { recordId: string };
    const userFile = path.join(root, ".agents/skills/domain-wiki/user-note.txt");
    writeFileSync(userFile, "keep me\n", "utf8");
    const rollback = rollbackMigration(root, { recordId: result.recordId }) as {
      rolledBack: boolean;
      keptDirs?: readonly string[];
    };
    expect(rollback.rolledBack).toBe(true);
    expect(Array.isArray(rollback.keptDirs)).toBe(true);
    expect(rollback.keptDirs?.some((item: string): boolean => item.endsWith("domain-wiki"))).toBe(
      true,
    );
    expect(readFileSync(userFile, "utf8")).toBe("keep me\n");
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(true);
  });

  test("clean rollback restores the snapshot, is repeatable and allows a new migration", (): void => {
    const { root } = createWorkspace();
    const before = snapshot(root);
    const result = executeMigration(root) as { recordId: string };
    expect(existsSync(path.join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(
      existsSync(
        path.join(root, ".agents/.local/migrate", result.recordId, "domains/CONTEXT-MAP.md"),
      ),
    ).toBe(true);
    expect(rollbackMigration(root, { recordId: result.recordId })).toMatchObject({
      rolledBack: true,
      alreadyRolledBack: false,
      keptPrivateIgnore: true,
    });
    expect(snapshot(root)).toEqual(restoredSnapshot(before));
    expect(rollbackMigration(root, { recordId: result.recordId })).toMatchObject({
      rolledBack: false,
      alreadyRolledBack: true,
    });
    expect(executeMigration(root)).toMatchObject({ status: "migrated" });
  });

  test("keeps private files ignored by git after migration", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    expect(spawnSync("git", ["-C", root, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
    const before = snapshot(root);
    const result = executeMigration(root, { bindingsFile, dreamFile }) as { recordId: string };
    const ignored = [
      `.agents/.local/migrate/${result.recordId}.json`,
      ".agents/.local/legacy-state.json",
      ".agents/.local/dream.json",
      ".agents/.local/legacy-log-only/wiki/plans/reference/2026-04-04-仅日志/log.jsonl",
      ".agents/plans/backup/2026-01-01-计划甲/log.jsonl",
    ];
    for (const file of ignored) {
      const check = spawnSync("git", ["-C", root, "check-ignore", "--no-index", "-q", file], {
        encoding: "utf8",
      });
      expect(check.status, `${file} should be ignored`).toBe(0);
    }
    const shared = spawnSync(
      "git",
      [
        "-C",
        root,
        "check-ignore",
        "--no-index",
        "-q",
        ".agents/plans/reference/2026-03-03-计划丙/spec.md",
      ],
      { encoding: "utf8" },
    );
    expect(shared.status).toBe(1);
    const rollback = rollbackMigration(root, { recordId: result.recordId }) as {
      rolledBack: boolean;
      keptPrivateIgnore: boolean;
    };
    expect(rollback).toMatchObject({ rolledBack: true, keptPrivateIgnore: true });
    expect(readText(root, ".gitignore")).toContain("/.agents/.local/");
    expect(snapshot(root)).toEqual(restoredSnapshot(before));
  });
});
