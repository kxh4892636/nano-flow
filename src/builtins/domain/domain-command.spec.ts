import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand, BuiltinModuleFactory } from "../../cli/types";
import domainCommand from "./index";

interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

let root = "";

beforeEach((): void => {
  root = mkdtempSync(path.join(tmpdir(), "nnf-domain-cli-"));
});

afterEach((): void => {
  rmSync(root, { recursive: true, force: true });
});

const invoke = async (argv: readonly string[], workspace: string = root): Promise<Result> => {
  let stdout = "";
  let stderr = "";
  const request: CliRequest = {
    argv: [...argv, "--workspace", workspace],
    cwd: workspace,
    env: {},
    signal: new AbortController().signal,
    stdin: { readLine: async (): Promise<null> => null },
    stdout: { write: (chunk: string): void => void (stdout += chunk) },
    stderr: { write: (chunk: string): void => void (stderr += chunk) },
  };
  const modules: readonly BuiltinModuleFactory[] = [(): BuiltinCommand => domainCommand];
  return { code: await runCli(request, modules), stdout, stderr };
};

describe("nnf domain CLI", (): void => {
  test("creates, lists, shows and adds documents", async (): Promise<void> => {
    const empty = await invoke(["domain", "list"]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({ workspace: root, domains: [] });
    const dry = await invoke(["--dry-run", "domain", "create", "--domain", "dsh", "--name", "DSH"]);
    expect(dry.code).toBe(0);
    const preview = JSON.parse(dry.stdout);
    expect(preview.dryRun).toBe(true);
    expect(preview.preview.create.map((write: { path: string }) => write.path)).toEqual([
      ".agents/skills/domain-dsh/SKILL.md",
      ".agents/skills/domain-dsh/CONTEXT.md",
    ]);
    expect(existsSync(path.join(root, ".agents", "skills", "domain-dsh"))).toBe(false);
    const created = await invoke(["domain", "create", "--domain", "dsh", "--name", "DSH"]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout).created).toHaveLength(2);
    const list = await invoke(["domain", "list"]);
    expect(JSON.parse(list.stdout).domains[0]).toMatchObject({
      slug: "dsh",
      skill: "domain-dsh",
      name: "DSH",
    });
    const doc = await invoke([
      "domain",
      "create-doc",
      "--domain",
      "dsh",
      "--type",
      "adr",
      "--title",
      "统一入口",
      "--description",
      "所有领域文档走 nnf。",
    ]);
    expect(doc.code).toBe(0);
    expect(JSON.parse(doc.stdout)).toMatchObject({
      success: true,
      command: "domain create-doc",
      domain: "dsh",
      type: "adr",
      name: "001-统一入口",
      path: ".agents/skills/domain-dsh/adr/001-统一入口.md",
    });
    const shown = await invoke(["domain", "show", "--domain", "dsh"]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout).domain.entries.adr[0].description).toBe("所有领域文档走 nnf。");
  });

  test("supports a fresh workspace root that does not exist yet", async (): Promise<void> => {
    const fresh = path.join(root, "fresh-ws");
    const dry = await invoke(["--dry-run", "domain", "create", "--domain", "dsh"], fresh);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout).preview.create).toHaveLength(2);
    expect(existsSync(fresh)).toBe(false);
    const created = await invoke(["domain", "create", "--domain", "dsh"], fresh);
    expect(created.code).toBe(0);
    expect(existsSync(path.join(fresh, ".agents", "skills", "domain-dsh", "SKILL.md"))).toBe(true);
    const doc = await invoke(
      ["domain", "create-doc", "--domain", "dsh", "--type", "question", "--title", "新工作区问题"],
      fresh,
    );
    expect(doc.code).toBe(0);
  });

  test("reports invalid input and conflicts", async (): Promise<void> => {
    const badSlug = await invoke(["domain", "create", "--domain", "Bad Slug"]);
    expect(badSlug.code).toBe(2);
    const badType = await invoke([
      "domain",
      "create-doc",
      "--domain",
      "dsh",
      "--type",
      "note",
      "--title",
      "中文",
    ]);
    expect(badType.code).toBe(2);
    const missing = await invoke(["domain", "show", "--domain", "missing"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stderr).error).toContain("Domain not found");
  });
});
