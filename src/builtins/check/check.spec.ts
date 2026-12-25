import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand } from "../../cli/types";
import checkCommand from "./index";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "nf-check-"));
  tempDirs.push(dir);
  return dir;
};
const writeFile = (root: string, rel: string, text: string): void => {
  const full = join(root, rel);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
};
const invoke = async (
  argv: readonly string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> => {
  let [stdout, stderr] = ["", ""];
  const request: CliRequest = {
    argv,
    cwd,
    env: {},
    signal: new AbortController().signal,
    stdin: { readLine: async (): Promise<null> => null },
    stdout: { write: (chunk: string): void => void (stdout += chunk) },
    stderr: { write: (chunk: string): void => void (stderr += chunk) },
  };
  const code = await runCli(request, [(): BuiltinCommand => checkCommand]);
  return { code, stdout, stderr };
};
const ID = "11111111-1111-4111-8111-111111111111";
const setup = (): { root: string; plan: string } => {
  const root = makeTempDir();
  writeFile(
    root,
    ".agents/skills/domain-dsh/SKILL.md",
    "---\nname: domain-dsh\ndescription: 领域技能\n---\n\n领域指引。\n",
  );
  writeFile(
    root,
    ".agents/skills/domain-dsh/CONTEXT.md",
    "---\nname: DSH\ndescription: 说明\n---\n\n领域说明。\n",
  );
  const plan = ".agents/plans/active/2026-11-09-命令检查";
  writeFile(
    root,
    `${plan}/spec.md`,
    `---\nid: ${ID}\nname: 命令检查\ndescription: 描述\nstatus: pending\n---\n\n# 目标\n`,
  );
  writeFile(
    root,
    `${plan}/001-待办.md`,
    "---\nname: 001-旧名\ndescription: 说明\nstatus: in_progress\nnext_step: 做\n---\n\n正文。\n",
  );
  return { root, plan };
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("nnf check command", () => {
  it("默认只读 query 返回 JSON 且不写盘", async () => {
    const { root, plan } = setup();
    const res = await invoke(["check", "--workspace", root, "--compact"], root);
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout) as {
      ok: boolean;
      errors: string[];
      warnings: string[];
      changed: string[];
    };
    expect(out.ok).toBe(true);
    expect(out.errors).toEqual([]);
    expect(out.warnings.some((w) => w.includes("name 对齐文件名"))).toBe(true);
    expect(out.changed).toEqual(
      expect.arrayContaining([`${plan}/spec.md`, `${plan}/notes_index.md`]),
    );
    expect(fs.readFileSync(join(root, plan, "001-待办.md"), "utf8")).toContain("name: 001-旧名");
    expect(fs.existsSync(join(root, plan, "notes_index.md"))).toBe(false);
  });

  it("--fix --dry-run 返回 preview 且不写盘，--fix 写入并幂等", async () => {
    const { root, plan } = setup();
    const dry = await invoke(
      ["check", "--workspace", root, "--fix", "--dry-run", "--compact"],
      root,
    );
    expect(dry.code).toBe(0);
    const dryOut = JSON.parse(dry.stdout) as {
      success: boolean;
      dryRun: boolean;
      preview: { changed: string[] };
    };
    expect(dryOut.success).toBe(true);
    expect(dryOut.dryRun).toBe(true);
    expect(dryOut.preview.changed).toContain(`${plan}/notes_index.md`);
    expect(dryOut.preview.changed).not.toContain(".agents/CONTEXT-MAP.md");
    expect(fs.existsSync(join(root, plan, "notes_index.md"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/nano-flow.json"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    const fixed = await invoke(["check", "--workspace", root, "--fix", "--compact"], root);
    expect(fixed.code).toBe(0);
    const out = JSON.parse(fixed.stdout) as { ok: boolean; changed: string[] };
    expect(out.ok).toBe(true);
    expect(out.changed).toEqual(
      expect.arrayContaining([`${plan}/spec.md`, `${plan}/notes_index.md`]),
    );
    expect(out.changed).not.toContain(".agents/CONTEXT-MAP.md");
    expect(fs.existsSync(join(root, plan, "notes_index.md"))).toBe(true);
    expect(fs.existsSync(join(root, ".agents/nano-flow.json"))).toBe(true);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(fs.readFileSync(join(root, ".gitignore"), "utf8")).toContain("/.agents/plans/**/log.md");
    const again = await invoke(["check", "--workspace", root, "--fix", "--compact"], root);
    const againOut = JSON.parse(again.stdout) as {
      errors: string[];
      warnings: string[];
      changed: string[];
    };
    expect(againOut).toEqual({ ok: true, errors: [], warnings: [], changed: [] });
  });

  it("支持 --plan/--domain 过滤与 cwd 向上定位工作区", async () => {
    const { root } = setup();
    writeFile(root, ".agents/skills/domain-broken/CONTEXT.md", "无 YAML 头");
    const byDomain = await invoke(
      ["check", "--workspace", root, "--domain", "dsh", "--compact"],
      root,
    );
    expect(JSON.parse(byDomain.stdout).errors).toEqual([]);
    const byPlan = await invoke(["check", "--workspace", root, "--plan", ID, "--compact"], root);
    expect(JSON.parse(byPlan.stdout).errors).toEqual([]);
    const ghost = await invoke(
      ["check", "--workspace", root, "--domain", "ghost", "--compact"],
      root,
    );
    const ghostOut = JSON.parse(ghost.stdout) as { ok: boolean; errors: string[] };
    expect(ghostOut.ok).toBe(false);
    expect(ghostOut.errors.some((e) => e.includes("domain 不存在"))).toBe(true);
    const nested = join(root, "a/b");
    fs.mkdirSync(nested, { recursive: true });
    const fromCwd = await invoke(["check", "--plan", "2026-11-09-命令检查", "--compact"], nested);
    expect(JSON.parse(fromCwd.stdout).errors).toEqual([]);
  });

  it("非法 --workspace 报错退出码 1", async () => {
    const root = makeTempDir();
    const file = join(root, "not-dir");
    fs.writeFileSync(file, "x");
    const res = await invoke(["check", "--workspace", file], root);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Workspace path is not a directory");
  });
});

describe("check fresh workspace", () => {
  it("空目录 --fix --dry-run 预览创建，--fix 初始化且不生成总图", async () => {
    const root = makeTempDir();
    const dry = await invoke(
      ["check", "--workspace", root, "--fix", "--dry-run", "--compact"],
      root,
    );
    const dryOut = JSON.parse(dry.stdout) as { preview: { ok: boolean; changed: string[] } };
    expect(dryOut.preview.ok).toBe(true);
    expect(dryOut.preview.changed).not.toContain(".agents/CONTEXT-MAP.md");
    expect(dryOut.preview.changed).toContain(".agents/nano-flow.json");
    expect(dryOut.preview.changed).toContain(".gitignore");
    expect(fs.existsSync(join(root, ".agents"))).toBe(false);
    const fixed = await invoke(["check", "--workspace", root, "--fix", "--compact"], root);
    const out = JSON.parse(fixed.stdout) as { ok: boolean; changed: string[] };
    expect(out.ok).toBe(true);
    expect(out.changed).not.toContain(".agents/CONTEXT-MAP.md");
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/nano-flow.json"))).toBe(true);
  });
});
