import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import migrateCommand from "../../builtins/migrate/index";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand, BuiltinModuleFactory } from "../../cli/types";
import { checkWorkspace } from "../documents";
import { readPlanId } from "../workspace";
import { executeMigration, planMigration, previewRollback, rollbackMigration } from "./index";

const temporaryDirectories: string[] = [];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const createTemp = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "nf-migrate-"));
  temporaryDirectories.push(directory);
  return directory;
};

const writeFile = (root: string, rel: string, content: string): void => {
  const target = path.join(root, rel);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
};

const readText = (root: string, rel: string): string => readFileSync(path.join(root, rel), "utf8");

const snapshot = (root: string, skipLocal = true): Record<string, string> => {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }) as Dirent[]) {
      const full = path.join(directory, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (skipLocal && (rel === ".agents/.local" || rel.startsWith(".agents/.local/"))) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files[rel] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  return files;
};

const longSkillDescription = "Wiki 触发描述".repeat(30);

const note = (name: string): string =>
  `---\nname: "${name}"\ndescription: "fixture note"\nstatus: in_progress\nnext_step: "继续"\n---\n\n# ${name}\n`;

const spec = (name: string, extra = ""): string =>
  `---\n${extra}name: "${name}"\ndescription: "fixture"\nstatus: in_progress\n---\n\n# ${name}\n`;

const createWorkspace = (): { root: string; bindingsFile: string; dreamFile: string } => {
  const root = createTemp();
  writeFile(root, "AGENTS.md", "# Project\n\n- keep this rule\n");
  writeFile(root, ".gitignore", "node_modules\n/.agents/.local/\n");
  writeFile(
    root,
    ".agents/domains/GUIDE.md",
    "# GUIDE\n\n- see [common](common/CONTEXT.md) and [skill](../skills/domain-common/SKILL.md)\n- map: [CONTEXT-MAP.md](CONTEXT-MAP.md)\n",
  );
  writeFile(root, ".agents/domains/CONTEXT-MAP.md", "# map\n\n[common](common/CONTEXT.md)\n");
  writeFile(
    root,
    ".agents/domains/common/CONTEXT.md",
    '---\nname: "Common"\ndescription: "共享"\n---\n\n# Common\n\n[plan](plans/archived/2026-01-01-计划甲/spec.md)\n\n[CONTEXT-MAP.md](../CONTEXT-MAP.md) 与 `[CONTEXT-MAP.md](../CONTEXT-MAP.md)`\n\n```md\n[CONTEXT-MAP.md](../CONTEXT-MAP.md)\n```\n\n[ext](https://example.com/CONTEXT-MAP.md)\n\n[selfref][selfref]\n\n[selfref]: ../CONTEXT-MAP.md\n\n## 相关\n\n- [CONTEXT-MAP.md](../CONTEXT-MAP.md) — 本域与其他业务域的索引与关系入口。\n',
  );
  writeFile(
    root,
    ".agents/domains/common/adr/001-示例决策.md",
    "---\nname: '001-示例决策'\ndescription: 'fixture'\nstatus: accepted\n---\n\n# 001-示例决策\n\n[plan](../plans/reference/2026-03-03-计划丙/spec.md)\n",
  );
  writeFile(
    root,
    ".agents/domains/common/questions/001-示例问题.md",
    "---\nname: '001-示例问题'\ndescription: 'fixture'\n---\n\n# 001-示例问题\n",
  );
  writeFile(
    root,
    ".agents/domains/common/workflows/001-示例流程/001-示例流程.md",
    "---\nname: '001-示例流程'\ndescription: 'fixture'\n---\n\n# 001-示例流程\n",
  );
  writeFile(
    root,
    ".agents/domains/common/plans/archived/2026-01-01-计划甲/spec.md",
    spec("plan-a"),
  );
  writeFile(
    root,
    ".agents/domains/common/plans/archived/2026-01-01-计划甲/001-示例笔记.md",
    note("001-示例笔记") +
      "\n[next](../../../../dsh/plans/active/2026-02-02-计划乙/spec.md)\n[map](../../../../CONTEXT-MAP.md)\n\n[ref][ref]\n\n[ref]: ../../../../CONTEXT-MAP.md\n",
  );
  writeFile(root, ".agents/domains/common/plans/archived/2026-01-01-计划甲/log.jsonl", '{"v":2}\n');
  writeFile(
    root,
    ".agents/domains/common/plans/archived/2026-01-01-计划甲/notes_index.md",
    "stale notes index\n",
  );
  writeFile(root, ".agents/domains/common/adr/index.md", "stale adr index\n");
  writeFile(root, ".agents/domains/common/questions/index.md", "stale question index\n");
  writeFile(
    root,
    ".agents/domains/common/plans/reference/2026-03-03-计划丙/spec.md",
    spec("plan-c"),
  );
  writeFile(
    root,
    ".agents/domains/dsh/CONTEXT.md",
    '---\nname: "DSH"\ndescription: "DSH 域"\n---\n\n# DSH\n',
  );
  const existingId = "11111111-1111-4111-8111-111111111111";
  writeFile(
    root,
    ".agents/domains/dsh/plans/active/2026-02-02-计划乙/spec.md",
    spec("plan-b", `id: ${existingId}\n`),
  );
  writeFile(
    root,
    ".agents/domains/dsh/plans/active/2026-02-02-计划乙/001-示例笔记.md",
    note("001-示例笔记"),
  );
  writeFile(
    root,
    ".agents/domains/dsh/plans/active/2026-02-02-计划乙/artifacts/file.txt",
    "artifact\n",
  );
  writeFile(
    root,
    ".agents/domains/dsh/plans/active/2026-02-02-计划乙/log.jsonl",
    '{"v":2,"b":1}\n',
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
  writeFile(root, ".agents/skills/browser-skill/SKILL.md", "# manual skill\n");
  writeFile(
    root,
    ".agents/skills/domain-wiki/SKILL.md",
    `---\nname: "domain-wiki"\ndescription: "${longSkillDescription}"\n---\n\n读取 wiki 的领域文档\n`,
  );
  writeFile(
    root,
    ".agents/skills/domain-dsh/SKILL.md",
    '---\nname: "domain-dsh"\ndescription: "DSH 手写"\n---\n\n# DSH 手写\n\n旧位置 `.agents/domains/dsh/CONTEXT.md`\n',
  );
  writeFile(root, ".agents/domains/common/mock/data.txt", "mock\n");
  mkdirSync(path.join(root, ".agents/domains/empty"), { recursive: true });
  const bindingsFile = path.join(createTemp(), "bindings.json");
  writeFileSync(
    bindingsFile,
    JSON.stringify({
      s1: {
        planPath: ".agents/domains/dsh/plans/active/2026-02-02-计划乙",
        cwd: root,
        boundAt: "2026-12-01T00:00:00.000Z",
      },
      s2: {
        planPath: ".agents/domains/common/plans/archived/2026-01-01-计划甲",
        cwd: root,
        boundAt: "2026-12-02T00:00:00.000Z",
      },
    }),
  );
  const dreamFile = path.join(createTemp(), "dream.json");
  writeFileSync(
    dreamFile,
    JSON.stringify({
      version: 3,
      plans: {
        ".agents/domains/common/plans/archived/2026-01-01-计划甲": {
          sessions: { s2: { lastTurn: 7, updatedAt: "2026-12-02T00:00:00.000Z" } },
        },
      },
    }),
  );
  return { root, bindingsFile, dreamFile };
};

afterEach((): void => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("workspace migration", (): void => {
  test("preview is read-only and maps plans, domains, guide and links", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    const before = snapshot(root);
    const plan = planMigration(root, { bindingsFile, dreamFile });
    expect(plan.status).toBe("ready");
    expect(plan.errors).toEqual([]);
    expect(plan.summary).toEqual({
      completePlans: 3,
      logOnlyPlans: 1,
      active: 1,
      reference: 1,
      backup: 1,
      domains: 4,
    });
    const planA = plan.plans.find((entry) => entry.name === "2026-01-01-计划甲");
    expect(planA).toMatchObject({
      oldPath: ".agents/domains/common/plans/archived/2026-01-01-计划甲",
      newPath: ".agents/plans/backup/2026-01-01-计划甲",
      id: null,
      idSource: "assigned",
      privateFiles: ["log.jsonl"],
    });
    const planB = plan.plans.find((entry) => entry.name === "2026-02-02-计划乙");
    expect(planB).toMatchObject({
      id: "11111111-1111-4111-8111-111111111111",
      idSource: "existing",
      artifacts: true,
      newLifecycle: "active",
    });
    const onlyLog = plan.plans.find((entry) => entry.name === "2026-04-04-仅日志");
    expect(onlyLog).toMatchObject({ hasSpec: false, logOnly: true, idSource: "none" });
    expect(plan.guide).toMatchObject({
      source: ".agents/domains/GUIDE.md",
      target: "AGENTS.md",
      action: "append",
    });
    expect(plan.links.newBroken).toEqual([]);
    expect(plan.links.rewrites).toBeGreaterThan(0);
    const skillActions = Object.fromEntries(
      plan.domains.map((domain) => [domain.domain, domain.skillAction]),
    );
    expect(skillActions).toMatchObject({
      common: "unchanged",
      dsh: "append-navigation",
      wiki: "replace-placeholder",
      empty: "create",
    });
    expect(plan.domains.find((domain) => domain.domain === "wiki")?.skillHints.join(" ")).toContain(
      "占位",
    );
    expect(plan.state).toMatchObject({ bindingsPresent: true, dreamPresent: true });
    expect(snapshot(root)).toEqual(before);
  });

  test("execute migrates layout, ids, guide, links and legacy state", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    const result = executeMigration(root, { bindingsFile, dreamFile });
    expect(result).toMatchObject({ success: true, status: "migrated", migrated: true });
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
    expect(readText(root, ".agents/plans/backup/2026-01-01-计划甲/log.jsonl")).toBe('{"v":2}\n');
    expect(readText(root, ".agents/plans/active/2026-02-02-计划乙/artifacts/file.txt")).toBe(
      "artifact\n",
    );
    expect(existsSync(path.join(root, ".agents/plans/reference/2026-04-04-仅日志"))).toBe(false);
    expect(
      readText(
        root,
        ".agents/.local/legacy-log-only/wiki/plans/reference/2026-04-04-仅日志/log.jsonl",
      ),
    ).toBe('{"v":2}\n');
    const idA = readPlanId(path.join(root, ".agents/plans/backup/2026-01-01-计划甲/spec.md"));
    const idC = readPlanId(path.join(root, ".agents/plans/reference/2026-03-03-计划丙/spec.md"));
    expect(idA).toMatch(uuidPattern);
    expect(idC).toMatch(uuidPattern);
    expect(idA).not.toBe(idC);
    expect(readPlanId(path.join(root, ".agents/plans/active/2026-02-02-计划乙/spec.md"))).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(existsSync(path.join(root, ".agents/skills/domain-common/CONTEXT.md"))).toBe(true);
    expect(existsSync(path.join(root, ".agents/skills/domain-common/adr/001-示例决策.md"))).toBe(
      true,
    );
    expect(
      existsSync(path.join(root, ".agents/skills/domain-common/questions/001-示例问题.md")),
    ).toBe(true);
    expect(
      existsSync(
        path.join(root, ".agents/skills/domain-common/workflows/001-示例流程/001-示例流程.md"),
      ),
    ).toBe(true);
    const wikiSkill = readText(root, ".agents/skills/domain-wiki/SKILL.md");
    expect(wikiSkill).toContain('name: "domain-wiki"');
    expect(wikiSkill).toContain("## 导航");
    expect(wikiSkill).toContain("[CONTEXT.md](CONTEXT.md)");
    expect(wikiSkill).not.toContain("读取 wiki 的领域文档");
    expect(wikiSkill).toContain("## 领域范围");
    expect(wikiSkill).toContain(longSkillDescription);
    const wikiDescription = /^description:\s*"?(.*?)"?$/mu.exec(wikiSkill)?.[1] ?? "";
    expect(Array.from(wikiDescription).length).toBeLessThanOrEqual(144);
    const dshSkill = readText(root, ".agents/skills/domain-dsh/SKILL.md");
    expect(dshSkill).toContain("# DSH 手写");
    expect(dshSkill).toContain(".agents/skills/domain-dsh/CONTEXT.md");
    expect(dshSkill).not.toContain(".agents/domains/dsh/CONTEXT.md");
    expect(dshSkill).toContain("[CONTEXT.md](CONTEXT.md)");
    const skill = readText(root, ".agents/skills/domain-common/SKILL.md");
    expect(skill).toContain("manual");
    expect(skill).toContain("[context](CONTEXT.md)");
    expect(readText(root, ".agents/skills/browser-skill/SKILL.md")).toBe("# manual skill\n");
    expect(readText(root, ".agents/skills/domain-common/mock/data.txt")).toBe("mock\n");
    expect(existsSync(path.join(root, ".agents/skills/domain-empty/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(root, ".agents/skills/domain-empty/CONTEXT.md"))).toBe(true);
    const agents = readText(root, "AGENTS.md");
    expect(agents).toContain("- keep this rule");
    expect(agents).toContain("<!-- DREAM START -->");
    expect(agents).toContain("<!-- DREAM END -->");
    expect(agents).toContain("# GUIDE");
    expect(agents).toContain(".agents/skills/domain-common/CONTEXT.md");
    expect(agents).toContain("- map: CONTEXT-MAP.md");
    expect(agents).not.toContain("](CONTEXT-MAP.md)");
    expect(agents).toContain("[skill](.agents/skills/domain-common/SKILL.md)");
    const context = readText(root, ".agents/skills/domain-common/CONTEXT.md");
    expect(context).toContain("../../plans/backup/2026-01-01-计划甲/spec.md");
    expect(context).toContain(
      "[SKILL.md](SKILL.md) 与 `[CONTEXT-MAP.md](../CONTEXT-MAP.md)`\n\n```md\n[CONTEXT-MAP.md](../CONTEXT-MAP.md)\n```",
    );
    expect(context).toContain(
      "## 相关\n\n- [SKILL.md](SKILL.md) — 本域与其他业务域的索引与关系入口。",
    );
    expect(context).toContain("[selfref]: SKILL.md");
    expect(context).not.toContain("[CONTEXT.md](CONTEXT.md)");
    expect(context).not.toContain("](.agents/domains/CONTEXT-MAP.md)");
    expect(context).toContain("[ext](https://example.com/CONTEXT-MAP.md)");
    const adr = readText(root, ".agents/skills/domain-common/adr/001-示例决策.md");
    expect(adr).toContain("../../../plans/reference/2026-03-03-计划丙/spec.md");
    const note = readText(root, ".agents/plans/backup/2026-01-01-计划甲/001-示例笔记.md");
    expect(note).toContain("../../active/2026-02-02-计划乙/spec.md");
    expect(note).toContain("[map](../../../skills/domain-common/CONTEXT.md)");
    expect(note).toContain("[ref]: ../../../skills/domain-common/CONTEXT.md");
    expect(note).not.toContain("CONTEXT-MAP.md");
    expect(existsSync(path.join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
    expect(readText(root, ".gitignore")).toContain("/.agents/.local/");
    expect(readText(root, ".gitignore")).toContain("/.agents/plans/**/log.md");
    expect(JSON.parse(readText(root, ".agents/nano-flow.json"))).toEqual({ schemaVersion: 1 });
    const dream = JSON.parse(readText(root, ".agents/.local/dream.json")) as {
      legacy: { entries: { originalPlanPath: string; planId: string | null }[] };
    };
    const entry = dream.legacy.entries.find((item) => item.originalPlanPath.includes("计划甲"));
    expect(entry?.planId).toBe(idA);
    expect(existsSync(path.join(root, ".agents/.local/legacy-state.json"))).toBe(true);
    const check = checkWorkspace(root, { fix: false });
    expect(check.errors).toEqual([]);
    expect(check.changed).toEqual([]);
    expect(readText(root, ".agents/plans/backup/2026-01-01-计划甲/notes_index.md")).toContain(
      "由 nnf check 生成",
    );
    expect(readText(root, ".agents/skills/domain-common/adr/index.md")).toContain("001-示例决策");
    expect(readText(root, ".agents/skills/domain-common/questions/index.md")).toContain(
      "001-示例问题",
    );
    expect(result["check"]).toMatchObject({ errors: [], warnings: [] });
    const again = checkWorkspace(root, { fix: true });
    expect(again.changed).toEqual([]);
    expect(again.errors).toEqual([]);
  });

  test("second execute is idempotent", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    executeMigration(root, { bindingsFile, dreamFile });
    const after = snapshot(root);
    const second = executeMigration(root, { bindingsFile, dreamFile });
    expect(second).toMatchObject({ success: true, status: "already-migrated", migrated: false });
    expect(snapshot(root)).toEqual(after);
    expect(planMigration(root, { bindingsFile, dreamFile }).status).toBe("already-migrated");
  });

  test("rollback restores the legacy workspace and legacy state", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    const before = snapshot(root);
    const result = executeMigration(root, { bindingsFile, dreamFile });
    const recordId = String(result["recordId"]);
    const preview = previewRollback(root, recordId);
    expect(preview).toMatchObject({ recordId, alreadyRolledBack: false });
    const rollback = rollbackMigration(root, { recordId });
    expect(rollback).toMatchObject({ success: true, rolledBack: true, alreadyRolledBack: false });
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(path.join(root, ".agents/.local/legacy-state.json"))).toBe(false);
    expect(existsSync(path.join(root, ".agents/.local/dream.json"))).toBe(false);
    const again = rollbackMigration(root, { recordId });
    expect(again).toMatchObject({ success: true, rolledBack: false, alreadyRolledBack: true });
  });

  test("blocks duplicate plan ids, conflicting targets and symlinks", (): void => {
    const duplicate = createWorkspace();
    writeFile(
      duplicate.root,
      ".agents/domains/common/plans/archived/2026-01-01-计划甲/spec.md",
      spec("plan-a", "id: 11111111-1111-4111-8111-111111111111\n"),
    );
    const dupPlan = planMigration(duplicate.root);
    expect(dupPlan.status).toBe("blocked");
    expect(dupPlan.errors.join(" ")).toContain("Duplicate plan id");
    expect(() => executeMigration(duplicate.root)).toThrow(/Duplicate plan id/u);

    const conflict = createWorkspace();
    writeFile(conflict.root, ".agents/skills/domain-common/CONTEXT.md", "different\n");
    const conflictPlan = planMigration(conflict.root);
    expect(conflictPlan.status).toBe("blocked");
    expect(conflictPlan.errors.join(" ")).toContain("Target already exists with different content");

    const linked = createWorkspace();
    symlinkSync(
      path.join(linked.root, "AGENTS.md"),
      path.join(linked.root, ".agents/domains/common/link.md"),
    );
    const linkPlan = planMigration(linked.root);
    expect(linkPlan.status).toBe("blocked");
    expect(linkPlan.errors.join(" ")).toContain("Symlink is not supported");
  });

  test("keeps manual content inside an existing DREAM block", (): void => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    writeFile(
      root,
      "AGENTS.md",
      "# Project\n\n<!-- DREAM START -->\n- manual dream rule\n<!-- DREAM END -->\n",
    );
    const plan = planMigration(root, { bindingsFile, dreamFile });
    expect(plan.guide).toMatchObject({ action: "append-block" });
    executeMigration(root, { bindingsFile, dreamFile });
    const agents = readText(root, "AGENTS.md");
    expect(agents).toContain("- manual dream rule");
    expect(agents).toContain("# GUIDE");
    expect(agents.split("<!-- DREAM START -->").length).toBe(2);
  });

  test("CLI preview, dry-run apply, apply and rollback", async (): Promise<void> => {
    const { root, bindingsFile, dreamFile } = createWorkspace();
    const before = snapshot(root);
    const invoke = async (argv: readonly string[]): Promise<{ code: number; stdout: string }> => {
      let stdout = "";
      const request: CliRequest = {
        argv,
        cwd: root,
        env: {},
        signal: new AbortController().signal,
        stdin: { readLine: async (): Promise<null> => null },
        stdout: {
          write: (chunk: string): void => {
            stdout += chunk;
          },
        },
        stderr: { write: (): void => undefined },
      };
      const modules: readonly BuiltinModuleFactory[] = [(): BuiltinCommand => migrateCommand];
      const code = await runCli(request, modules);
      return { code, stdout };
    };
    const args = ["--bindings-file", bindingsFile, "--dream-file", dreamFile];
    const preview = await invoke(["migrate", "--workspace", root, ...args]);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ status: "ready" });
    expect(snapshot(root)).toEqual(before);
    const dry = await invoke(["migrate", "--workspace", root, "--apply", "--dry-run", ...args]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ success: true, dryRun: true });
    expect(snapshot(root)).toEqual(before);
    const apply = await invoke(["migrate", "--workspace", root, "--apply", ...args]);
    expect(apply.code).toBe(0);
    const applied = JSON.parse(apply.stdout) as { recordId: string; status: string };
    expect(applied.status).toBe("migrated");
    const rollbackPreview = await invoke([
      "migrate",
      "--workspace",
      root,
      "--rollback",
      "--dry-run",
    ]);
    expect(rollbackPreview.code).toBe(0);
    expect(JSON.parse(rollbackPreview.stdout)).toMatchObject({ success: true, dryRun: true });
    const rollback = await invoke([
      "migrate",
      "--workspace",
      root,
      "--rollback",
      "--record",
      applied.recordId,
    ]);
    expect(rollback.code).toBe(0);
    expect(JSON.parse(rollback.stdout)).toMatchObject({ success: true, rolledBack: true });
    expect(snapshot(root)).toEqual(before);
  });

  test("CLI reports a blocked migration with exit code 1", async (): Promise<void> => {
    const { root } = createWorkspace();
    writeFile(
      root,
      ".agents/domains/common/plans/archived/2026-01-01-计划甲/spec.md",
      spec("plan-a", "id: 11111111-1111-4111-8111-111111111111\n"),
    );
    let stderr = "";
    const request: CliRequest = {
      argv: ["migrate", "--workspace", root, "--apply"],
      cwd: root,
      env: {},
      signal: new AbortController().signal,
      stdin: { readLine: async (): Promise<null> => null },
      stdout: { write: (): void => undefined },
      stderr: {
        write: (chunk: string): void => {
          stderr += chunk;
        },
      },
    };
    const code = await runCli(request, [(): BuiltinCommand => migrateCommand]);
    expect(code).toBe(1);
    expect(stderr).toContain("Migration blocked");
    expect(existsSync(path.join(root, ".agents/plans"))).toBe(false);
  });

  test("unwraps reference-style CONTEXT-MAP links when the old domain cannot be determined", (): void => {
    const { root } = createWorkspace();
    writeFile(
      root,
      "AGENTS.md",
      "# Project\n\n- keep this rule\n\n[map][map]\n\n[plan](.agents/domains/common/plans/archived/2026-01-01-计划甲/spec.md)\n\n[map]: .agents/domains/CONTEXT-MAP.md\n",
    );
    const plan = planMigration(root);
    expect(plan.status).toBe("ready");
    expect(plan.links.newBroken).toEqual([]);
    executeMigration(root);
    const agents = readText(root, "AGENTS.md");
    expect(agents).toContain("- keep this rule\n\nmap\n");
    expect(agents).not.toContain("[map][map]");
    expect(agents).not.toContain("[map]:");
    expect(agents).toContain("[plan](.agents/plans/backup/2026-01-01-计划甲/spec.md)");
    expect(existsSync(path.join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
  });

  test("unwraps CONTEXT-MAP links when the old domain cannot be determined", (): void => {
    const { root } = createWorkspace();
    writeFile(
      root,
      "AGENTS.md",
      "# Project\n\n- keep this rule\n\n[map](.agents/domains/CONTEXT-MAP.md)\n",
    );
    const plan = planMigration(root);
    expect(plan.status).toBe("ready");
    expect(plan.links.newBroken).toEqual([]);
    executeMigration(root);
    const agents = readText(root, "AGENTS.md");
    expect(agents).toContain("- keep this rule\n\nmap\n");
    expect(agents).not.toContain("](.agents/domains/CONTEXT-MAP.md)");
    expect(existsSync(path.join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
  });

  test("refuses rollback when a file inside a moved directory is missing", (): void => {
    const { root } = createWorkspace();
    const result = executeMigration(root);
    rmSync(path.join(root, ".agents/plans/backup/2026-01-01-计划甲/001-示例笔记.md"));
    expect(() => rollbackMigration(root, { recordId: String(result["recordId"]) })).toThrow(
      /Rollback conflict: moved source missing/u,
    );
    expect(existsSync(path.join(root, ".agents/domains"))).toBe(false);
  });

  test("reuses legacy metadata nanoFlow id as the top-level plan id", (): void => {
    const { root } = createWorkspace();
    const legacyId = "22222222-2222-4222-8222-222222222222";
    writeFile(
      root,
      ".agents/domains/common/plans/archived/2026-01-01-计划甲/spec.md",
      `---\nname: "2026-01-01-计划甲"\ndescription: "fixture"\nstatus: in_progress\nmetadata:\n  nanoFlow:\n    id: ${legacyId}\n---\n\n# plan\n`,
    );
    const plan = planMigration(root);
    expect(plan.plans.find((entry) => entry.name === "2026-01-01-计划甲")).toMatchObject({
      id: legacyId,
      idSource: "legacy",
    });
    executeMigration(root);
    expect(readPlanId(path.join(root, ".agents/plans/backup/2026-01-01-计划甲/spec.md"))).toBe(
      legacyId,
    );
  });

  test("keeps .agents/.local ignored after rollback in a git workspace", (): void => {
    const { root } = createWorkspace();
    writeFile(root, ".gitignore", "node_modules\n");
    mkdirSync(path.join(root, ".git"));
    executeMigration(root);
    const rollback = rollbackMigration(root);
    expect(rollback).toMatchObject({ success: true, rolledBack: true, keptPrivateIgnore: true });
    expect(readText(root, ".gitignore")).toContain("/.agents/.local/");
  });
});
