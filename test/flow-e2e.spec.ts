import { execFile } from "node:child_process";
import { access, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  asArray,
  asObject,
  asString,
  createSandbox,
  domainDir,
  parseObject,
  planDir,
  planIdFromSpec,
  planSpecPath,
  readText,
  runNnf,
  writeText,
  type CliRun,
  type JsonObject,
  type Sandbox,
} from "./flow-e2e-harness";

const packageRoot = path.resolve(import.meta.dirname, "..");
const execFileAsync = promisify(execFile);
const instructionStart = "<!-- nano-flow:instructions:start -->";
const instructionEnd = "<!-- nano-flow:instructions:end -->";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const sandboxes: Sandbox[] = [];
const createTestSandbox = async (): Promise<Sandbox> => {
  const created = await createSandbox();
  sandboxes.push(created);
  return created;
};

afterEach(async (): Promise<void> => {
  await Promise.all(sandboxes.splice(0).map((item: Sandbox) => item.cleanup()));
});

const runOk = async (
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<JsonObject> => {
  const result = await runNnf(argv, cwd, env);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  return parseObject(result);
};

const runFail = async (
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<CliRun> => {
  const result = await runNnf(argv, cwd, env);
  expect(result.code).not.toBe(0);
  return result;
};

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
};

const findPlanReport = (scan: JsonObject, planId: string): JsonObject => {
  const plans = asArray(scan["plans"], "plans").map((item: unknown) =>
    asObject(item, "plan report"),
  );
  const report = plans.find(
    (item: JsonObject): boolean => asObject(item["plan"], "plan")["id"] === planId,
  );
  if (report === undefined) throw new Error(`Plan report ${planId} not found`);
  return report;
};

const sessionReport = (report: JsonObject, agent: string, sessionId: string): JsonObject => {
  const sessions = asArray(report["sessions"], "sessions").map((item: unknown) =>
    asObject(item, "session report"),
  );
  const session = sessions.find(
    (item: JsonObject): boolean => item["agent"] === agent && item["sessionId"] === sessionId,
  );
  if (session === undefined) throw new Error(`Session report ${agent}/${sessionId} not found`);
  return session;
};

const instructionSource = async (): Promise<string> =>
  readText(path.join(packageRoot, "prompts", "nano-flow.md"));

const instructionBlock = (source: string): string =>
  `${instructionStart}\n${source.endsWith("\n") ? source : `${source}\n`}${instructionEnd}`;

const gitIgnored = async (root: string, relative: string): Promise<boolean> => {
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  try {
    await execFileAsync("git", ["check-ignore", "-q", relative], { cwd: root });
    return true;
  } catch {
    return false;
  }
};

describe("global instruction injection (self instructions)", (): void => {
  test("installs once into the global agents file and applies to every workspace", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const source = await instructionSource();
    const block = instructionBlock(source);
    const target = path.join(sandbox.home, ".agents", "AGENTS.md");
    const outside = "# Global rules\n\n- keep me\n";
    await writeText(target, outside);

    const before = await runOk(
      ["self", "instructions", "check", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(before).toMatchObject({ agent: "dsh", status: "not_installed", target });

    const installed = await runOk(
      ["self", "instructions", "install", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(installed["success"]).toBe(true);
    const installChange = asObject(asArray(installed["changes"], "changes")[0], "install change");
    expect(installChange).toMatchObject({
      action: "install",
      changed: true,
      from: "not_installed",
      target,
      to: "current",
    });
    const content = await readText(target);
    expect(content).toBe(`${outside}${block}\n`);
    expect(content.split(instructionStart)).toHaveLength(2);
    expect(content.split(instructionEnd)).toHaveLength(2);

    const otherWorkspace = path.join(sandbox.root, "other-workspace");
    await mkdir(otherWorkspace, { recursive: true });
    const after = await runOk(
      ["self", "instructions", "check", "--agent", "dsh"],
      otherWorkspace,
      sandbox.env,
    );
    expect(after).toMatchObject({ agent: "dsh", status: "current", target });
  });

  test("overwrites edited block from source, preserves outside bytes, and stays idempotent", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const source = await instructionSource();
    const block = instructionBlock(source);
    const target = path.join(sandbox.home, ".agents", "AGENTS.md");
    const outside = "# Global rules\n\n- keep me\n";
    await writeText(target, outside);
    await runOk(
      ["self", "instructions", "install", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );

    const editedBlock = block.replace(instructionEnd, `manual kaizen line\n${instructionEnd}`);
    const edited = `${outside}outside addition\n${editedBlock}\n`;
    await writeText(target, edited);
    const outdated = await runOk(
      ["self", "instructions", "check", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(outdated["status"]).toBe("outdated");

    const updated = await runOk(
      ["self", "instructions", "update", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    const updateChange = asObject(asArray(updated["changes"], "changes")[0], "update change");
    expect(updateChange).toMatchObject({
      action: "update",
      changed: true,
      from: "outdated",
      to: "current",
    });
    const expected = `${outside}outside addition\n${block}\n`;
    expect(await readText(target)).toBe(expected);

    const repeated = await runOk(
      ["self", "instructions", "update", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    const repeatedChange = asObject(asArray(repeated["changes"], "changes")[0], "repeated change");
    expect(repeatedChange).toMatchObject({ action: "update", changed: false, to: "current" });
    expect(await readText(target)).toBe(expected);

    const dryEdited = expected.replace(instructionEnd, `dry run edit\n${instructionEnd}`);
    await writeText(target, dryEdited);
    const dryRun = await runOk(
      ["self", "instructions", "update", "--agent", "dsh", "--dry-run"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(dryRun["dryRun"]).toBe(true);
    expect(dryRun["success"]).toBe(true);
    const preview = asObject(dryRun["preview"], "preview");
    const previewChange = asObject(
      asArray(preview["changes"], "preview changes")[0],
      "preview change",
    );
    expect(previewChange).toMatchObject({ action: "update", changed: true });
    expect(await readText(target)).toBe(dryEdited);
  });

  test("uninstalls the managed block and keeps outside content", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const source = await instructionSource();
    const target = path.join(sandbox.home, ".agents", "AGENTS.md");
    const outside = "# Global rules\n\n- keep me\n";
    await writeText(target, outside);
    await runOk(
      ["self", "instructions", "install", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );

    const removed = await runOk(
      ["self", "instructions", "uninstall", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    const removeChange = asObject(asArray(removed["changes"], "changes")[0], "uninstall change");
    expect(removeChange).toMatchObject({ action: "uninstall", changed: true, to: "not_installed" });
    expect(await readText(target)).toBe(outside);
    expect(await readText(target)).not.toContain(source.trim());

    const repeated = await runOk(
      ["self", "instructions", "uninstall", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    const repeatedChange = asObject(
      asArray(repeated["changes"], "changes")[0],
      "repeated uninstall",
    );
    expect(repeatedChange["changed"]).toBe(false);
    expect(await readText(target)).toBe(outside);
    const status = await runOk(
      ["self", "instructions", "check", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(status["status"]).toBe("not_installed");
  });

  test("rejects damaged or duplicated markers without modifying the file", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const target = path.join(sandbox.home, ".agents", "AGENTS.md");
    const damaged = `${instructionStart}\nbroken without end\n`;
    await writeText(target, damaged);
    const status = await runOk(
      ["self", "instructions", "check", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(status["status"]).toBe("invalid");
    expect(asString(status["reason"], "reason").length).toBeGreaterThan(0);

    const update = await runFail(
      ["self", "instructions", "update", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(update.stderr).toContain("Refusing to modify");
    expect(await readText(target)).toBe(damaged);

    const duplicated = `${instructionStart}\na\n${instructionEnd}\n${instructionStart}\nb\n${instructionEnd}\n`;
    await writeText(target, duplicated);
    const duplicatedStatus = await runOk(
      ["self", "instructions", "check", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(duplicatedStatus["status"]).toBe("invalid");
    await runFail(
      ["self", "instructions", "install", "--agent", "dsh"],
      sandbox.workspace,
      sandbox.env,
    );
    expect(await readText(target)).toBe(duplicated);
  });

  test("resolves agent paths and explicit files, and previews without writing", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const source = await instructionSource();
    const block = instructionBlock(source);
    const dshHome = path.join(sandbox.root, "dsh-agents");
    const codexHome = path.join(sandbox.root, "codex-home");
    const claudeHome = path.join(sandbox.root, "claude-config");
    const env = {
      ...sandbox.env,
      DSH_AGENTS_HOME: dshHome,
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: claudeHome,
    };

    const dshTarget = path.join(dshHome, "AGENTS.md");
    const preview = await runOk(
      ["self", "instructions", "install", "--agent", "dsh", "--dry-run"],
      sandbox.workspace,
      env,
    );
    expect(preview["dryRun"]).toBe(true);
    expect(await pathExists(dshTarget)).toBe(false);

    await runOk(["self", "instructions", "install", "--agent", "codex"], sandbox.workspace, env);
    expect(await readText(path.join(codexHome, "AGENTS.md"))).toBe(`${block}\n`);
    await runOk(
      ["self", "instructions", "install", "--agent", "claude-code"],
      sandbox.workspace,
      env,
    );
    expect(await readText(path.join(claudeHome, "CLAUDE.md"))).toBe(`${block}\n`);
    expect(await pathExists(dshTarget)).toBe(false);

    const fileTarget = path.join(sandbox.workspace, "docs", "AGENTS.md");
    await runOk(
      ["self", "instructions", "install", "--file", "docs/AGENTS.md"],
      sandbox.workspace,
      env,
    );
    expect(await readText(fileTarget)).toBe(`${block}\n`);
    const fileStatus = await runOk(
      ["self", "instructions", "check", "--file", "docs/AGENTS.md"],
      sandbox.workspace,
      env,
    );
    expect(fileStatus).toMatchObject({ agent: null, status: "current", target: fileTarget });
  });

  test("rejects missing, duplicate, or unknown selectors as usage errors", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    for (const argv of [
      ["self", "instructions", "check"],
      ["self", "instructions", "check", "--agent", "dsh", "--file", "AGENTS.md"],
      ["self", "instructions", "check", "--agent", "unknown"],
    ]) {
      const result = await runFail(argv, sandbox.workspace, sandbox.env);
      expect(result.code).toBe(2);
    }
    expect(await readdir(sandbox.home)).toEqual([]);
  });
});

describe("session binding log replacement", (): void => {
  test("closes the old segment and records the new log path when a log path changes", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const name = "2026-12-25-换日志计划";
    const created = await runOk(["plan", "create", "--name", name, ...workspaceArgs], root, env);
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    const firstLog = path.join(sandbox.root, "native", "first.jsonl");
    const secondLog = path.join(sandbox.root, "native", "second.jsonl");
    await writeText(firstLog, '{"type":"turn"}\n');
    await writeText(secondLog, '{"type":"turn"}\n');
    const bind = (logPath: string): readonly string[] => [
      "plan",
      "bind",
      "--plan",
      id,
      "--agent",
      "codex",
      "--session",
      "sess-replace",
      "--log-path",
      logPath,
      ...workspaceArgs,
    ];
    const first = await runOk(bind(firstLog), root, env);
    expect(first).toMatchObject({ action: "bind", changed: true });
    const replaced = await runOk(bind(secondLog), root, env);
    expect(replaced).toMatchObject({ action: "replace-log", bound: true, changed: true });
    expect(asObject(replaced["previous"], "previous")).toMatchObject({ planId: id });
    const binding = asObject(replaced["binding"], "binding");
    expect(binding["logPath"]).toBe(secondLog);
    expect(binding["segmentId"]).not.toBe(asObject(first["binding"], "first binding")["segmentId"]);
    const queried = await runOk(
      ["plan", "bound", "--agent", "codex", "--session", "sess-replace", ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(queried["binding"], "binding")["logPath"]).toBe(secondLog);
    const logText = await readText(path.join(planDir(root, "active", name), "log.md"));
    expect(logText.split("## codex / sess-replace")).toHaveLength(3);
    expect(logText).toContain("- ended-at:");
    expect(logText).toContain(`- log-path: ${firstLog}`);
    expect(logText).toContain(`- log-path: ${secondLog}`);
  });
});

describe("plan creation with binding options", (): void => {
  test("binds on create when all bind options are given and validates partial options", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const name = "2026-12-25-直绑计划";
    const log = path.join(sandbox.root, "native", "create-bind.jsonl");
    await writeText(log, '{"type":"turn"}\n');

    const partial = await runFail(
      ["plan", "create", "--name", name, "--agent", "dsh", ...workspaceArgs],
      root,
      env,
    );
    expect(partial.code).toBe(2);
    expect(await pathExists(planSpecPath(root, "active", name))).toBe(false);

    const dry = await runOk(
      [
        "plan",
        "create",
        "--name",
        name,
        "--agent",
        "dsh",
        "--session",
        "sess-c",
        "--log-path",
        log,
        "--dry-run",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(dry["dryRun"]).toBe(true);
    expect(await pathExists(path.join(root, ".agents"))).toBe(false);

    const created = await runOk(
      [
        "plan",
        "create",
        "--name",
        name,
        "--agent",
        "dsh",
        "--session",
        "sess-c",
        "--log-path",
        log,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(created).toMatchObject({ bound: true, committed: true });
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    expect(asObject(created["binding"], "binding")).toMatchObject({
      action: "bind",
      changed: true,
    });
    expect(await pathExists(path.join(planDir(root, "active", name), "log.md"))).toBe(true);
    const queried = await runOk(
      ["plan", "bound", "--agent", "dsh", "--session", "sess-c", ...workspaceArgs],
      root,
      env,
    );
    expect(queried["bound"]).toBe(true);
    expect(asObject(queried["plan"], "plan")["id"]).toBe(id);

    const plain = await runOk(
      ["plan", "create", "--name", "2026-12-25-未绑计划", ...workspaceArgs],
      root,
      env,
    );
    expect(plain).toMatchObject({ binding: null, bound: false });
  });
});

describe("plan id uniqueness", (): void => {
  test("reports duplicate stable ids across lifecycles", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const name = "2026-12-25-重复计划";
    const workspaceArgs = ["--workspace", root];
    const created = await runOk(
      ["plan", "create", "--name", name, "--description", "重复测试", ...workspaceArgs],
      root,
      env,
    );
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    const spec = await readText(planSpecPath(root, "active", name));
    await writeText(planSpecPath(root, "reference", name), spec);

    const check = await runOk(["check", ...workspaceArgs], root, env);
    expect(check["ok"]).toBe(false);
    const errors = asArray(check["errors"], "errors").map((item: unknown) =>
      asString(item, "error"),
    );
    expect(errors.some((item: string) => item.includes("[id]") && item.includes(id))).toBe(true);
    const ambiguous = await runFail(["plan", "show", "--plan", id, ...workspaceArgs], root, env);
    expect(ambiguous.stderr).toContain("Ambiguous plan reference");
    const scan = await runOk(["dream", "scan", ...workspaceArgs], root, env);
    const reports = asArray(scan["plans"], "plans").map((item: unknown) =>
      asObject(item, "plan report"),
    );
    const warnings = reports.flatMap((item: JsonObject) =>
      asArray(item["warnings"], "warnings").map((warning: unknown) => asString(warning, "warning")),
    );
    expect(warnings.some((item: string) => item.includes("duplicate plan id"))).toBe(true);
  });
});

describe("session bindings and private plan logs", (): void => {
  test("binds, switches, and queries sessions by stable plan id with idempotent private logs", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const nameA = "2026-12-25-绑定计划甲";
    const nameB = "2026-12-25-绑定计划乙";
    const createdA = await runOk(
      ["plan", "create", "--name", nameA, "--description", "绑定测试甲", ...workspaceArgs],
      root,
      env,
    );
    const createdB = await runOk(
      ["plan", "create", "--name", nameB, "--description", "绑定测试乙", ...workspaceArgs],
      root,
      env,
    );
    const idA = asString(asObject(createdA["plan"], "plan")["id"], "idA");
    const idB = asString(asObject(createdB["plan"], "plan")["id"], "idB");
    const dirA = planDir(root, "active", nameA);
    const dirB = planDir(root, "active", nameB);
    const nativeDir = path.join(sandbox.root, "native");
    const log1 = path.join(nativeDir, "dsh-session-1.jsonl");
    const log2 = path.join(nativeDir, "codex-session-2.jsonl");
    const log3 = path.join(nativeDir, "dsh-session-1-b.jsonl");
    await writeText(log1, '{"type":"turn"}\n');
    await writeText(log2, '{"type":"turn"}\n');
    await writeText(log3, '{"type":"turn"}\n');

    const unbound = await runOk(
      ["plan", "bound", "--agent", "dsh", "--session", "sess-1", ...workspaceArgs],
      root,
      env,
    );
    expect(unbound).toMatchObject({
      binding: null,
      bound: false,
      plan: null,
      workspace: root,
    });
    await runFail(
      ["plan", "bind", "--plan", idA, "--agent", "dsh", "--session", "sess-1", ...workspaceArgs],
      root,
      env,
    );
    const missingLog = await runFail(
      [
        "plan",
        "bind",
        "--plan",
        idA,
        "--agent",
        "dsh",
        "--session",
        "sess-1",
        "--log-path",
        path.join(nativeDir, "missing.jsonl"),
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(missingLog.stderr).toContain("Log path is not usable");
    expect(await pathExists(path.join(dirA, "log.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);

    const dryBind = await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idA,
        "--agent",
        "dsh",
        "--session",
        "sess-1",
        "--log-path",
        log1,
        "--dry-run",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(dryBind["dryRun"]).toBe(true);
    expect(asObject(dryBind["preview"], "preview")).toMatchObject({
      action: "bind",
      changed: true,
      logPath: log1,
    });
    expect(await pathExists(path.join(dirA, "log.md"))).toBe(false);
    expect(await pathExists(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);

    const bound = await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idA,
        "--agent",
        "dsh",
        "--session",
        "sess-1",
        "--log-path",
        log1,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(bound).toMatchObject({ action: "bind", bound: true, changed: true });
    expect(asObject(bound["plan"], "plan")).toMatchObject({
      id: idA,
      lifecycle: "active",
      name: nameA,
      path: `.agents/plans/active/${nameA}`,
    });
    expect(bound["session"]).toEqual({ agent: "dsh", sessionId: "sess-1" });
    expect(asObject(bound["log"], "log")).toMatchObject({
      created: true,
      path: path.join(dirA, "log.md"),
    });
    const logText = await readText(path.join(dirA, "log.md"));
    expect(logText).toContain("# 会话日志索引");
    expect(logText).toContain("## dsh / sess-1");
    expect(logText).toContain(`- plan-id: ${idA}`);
    expect(logText).toContain(`- log-path: ${log1}`);

    const repeat = await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idA,
        "--agent",
        "dsh",
        "--session",
        "sess-1",
        "--log-path",
        log1,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(repeat).toMatchObject({ action: "noop", bound: true, changed: false });
    expect(await readText(path.join(dirA, "log.md"))).toBe(logText);
    const queried = await runOk(
      ["plan", "bound", "--agent", "dsh", "--session", "sess-1", ...workspaceArgs],
      root,
      env,
    );
    expect(queried["bound"]).toBe(true);
    expect(asObject(queried["plan"], "plan")).toMatchObject({
      id: idA,
      lifecycle: "active",
      name: nameA,
    });
    expect(asObject(queried["binding"], "binding")).toMatchObject({
      agent: "dsh",
      logPath: log1,
      planId: idA,
      sessionId: "sess-1",
    });

    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idA,
        "--agent",
        "codex",
        "--session",
        "sess-2",
        "--log-path",
        log2,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const logAWithBoth = await readText(path.join(dirA, "log.md"));
    expect(logAWithBoth).toContain("## dsh / sess-1");
    expect(logAWithBoth).toContain("## codex / sess-2");

    const switched = await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idB,
        "--agent",
        "dsh",
        "--session",
        "sess-1",
        "--log-path",
        log3,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(switched).toMatchObject({ action: "switch", bound: true, changed: true });
    expect(asObject(switched["previous"], "previous")).toMatchObject({ planId: idA });
    const boundAfterSwitch = await runOk(
      ["plan", "bound", "--agent", "dsh", "--session", "sess-1", ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(boundAfterSwitch["plan"], "plan")["id"]).toBe(idB);
    const logAClosed = await readText(path.join(dirA, "log.md"));
    expect(logAClosed).toContain("## dsh / sess-1");
    expect(logAClosed).toContain("- ended-at:");
    expect(logAClosed).toContain("## codex / sess-2");
    const logB = await readText(path.join(dirB, "log.md"));
    expect(logB).toContain("## dsh / sess-1");
    expect(logB).toContain(`- plan-id: ${idB}`);

    await runOk(["plan", "move", "--plan", idA, "--to", "reference", ...workspaceArgs], root, env);
    const afterMove = await runOk(
      ["plan", "bound", "--agent", "codex", "--session", "sess-2", ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(afterMove["plan"], "plan")).toMatchObject({
      id: idA,
      lifecycle: "reference",
      name: nameA,
    });
    expect(await pathExists(path.join(planDir(root, "reference", nameA), "log.md"))).toBe(true);

    expect(await gitIgnored(root, ".agents/.local/bindings.json")).toBe(true);
    expect(await gitIgnored(root, `.agents/plans/reference/${nameA}/log.md`)).toBe(true);
    const sharedSpec = await readText(planSpecPath(root, "reference", nameA));
    expect(sharedSpec).not.toContain("sess-1");
    expect(sharedSpec).not.toContain(log1);
    const notesIndex = await readText(
      path.join(planDir(root, "reference", nameA), "notes_index.md"),
    );
    expect(notesIndex).not.toContain("sess-1");
    expect(notesIndex).not.toContain(log1);
  });

  test("keeps concurrent binds idempotent with one segment per session", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const name = "2026-12-25-并发绑定计划";
    const created = await runOk(["plan", "create", "--name", name, ...workspaceArgs], root, env);
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    const log = path.join(sandbox.root, "native", "concurrent.jsonl");
    await writeText(log, '{"type":"turn"}\n');
    const bind = (index: number): readonly string[] => [
      "plan",
      "bind",
      "--plan",
      id,
      "--agent",
      `agent-${index}`,
      "--session",
      `sess-${index}`,
      "--log-path",
      log,
      ...workspaceArgs,
    ];
    const commands = [0, 1, 2, 3].map(bind);
    const results = await Promise.all(
      [...commands, ...commands.slice(0, 2)].map((argv: readonly string[]) =>
        runNnf(argv, root, env),
      ),
    );
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
    }
    const logText = await readText(path.join(planDir(root, "active", name), "log.md"));
    for (let index = 0; index < 4; index += 1) {
      expect(logText.split(`## agent-${index} / sess-${index}`)).toHaveLength(2);
    }
    const bindings = JSON.parse(
      await readText(path.join(root, ".agents", ".local", "bindings.json")),
    ) as { readonly segments: readonly unknown[] };
    expect(bindings.segments).toHaveLength(4);
  });
});

describe("dream incremental evidence", (): void => {
  test("scans documents, native boundaries, missing and unavailable sources, and marks incrementally", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const planName = "2026-12-25-Dream计划";
    const created = await runOk(
      ["plan", "create", "--name", planName, "--description", "Dream 测试", ...workspaceArgs],
      root,
      env,
    );
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    await runOk(
      ["note", "create", "--plan", id, "--title", "Dream任务", ...workspaceArgs],
      root,
      env,
    );
    const nativeDir = path.join(sandbox.root, "native");
    const codexLog = path.join(nativeDir, "codex-session.jsonl");
    await writeText(codexLog, "");
    const dshLog = path.join(nativeDir, "dsh-session.bin");
    await writeText(dshLog, "opaque");
    const claudeLog = path.join(nativeDir, "claude-session.jsonl");
    await writeText(claudeLog, '{"type":"turn"}\n');
    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        id,
        "--agent",
        "codex",
        "--session",
        "codex-native-1",
        "--log-path",
        codexLog,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        id,
        "--agent",
        "dsh",
        "--session",
        "dsh-native-1",
        "--log-path",
        dshLog,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        id,
        "--agent",
        "claude-code",
        "--session",
        "claude-native-1",
        "--log-path",
        claudeLog,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    await rm(claudeLog);
    const initialStamp = new Date().toISOString();
    await writeText(
      codexLog,
      `{"type":"turn","text":"one","timestamp":"${initialStamp}"}\n{"type":"turn","text":"two","timestamp":"${initialStamp}"}\n{"type":"turn","text":"three","timestamp":"${initialStamp}"}\n`,
    );

    const stateFile = path.join(root, ".agents", ".local", "dream.json");
    const firstScan = await runOk(["dream", "scan", ...workspaceArgs], root, env);
    expect(firstScan["workspace"]).toBe(root);
    expect(firstScan["statePath"]).toBe(stateFile);
    const report = findPlanReport(firstScan, id);
    expect(asObject(report["plan"], "plan")).toMatchObject({
      id,
      lifecycle: "active",
      name: planName,
    });
    const documents = asObject(report["documents"], "documents");
    expect(documents).toMatchObject({
      changed: true,
      notes: { completed: 0, total: 1 },
      spec: { status: "pending" },
    });
    const docToken = asString(documents["token"], "doc token");
    expect(docToken.length).toBeGreaterThan(0);
    const codex = sessionReport(report, "codex", "codex-native-1");
    expect(codex).toMatchObject({
      format: "jsonl",
      pendingCount: 3,
      planId: id,
      status: "ready",
    });
    const boundaries = asArray(codex["boundaries"], "boundaries").map((item: unknown) =>
      asObject(item, "boundary"),
    );
    expect(boundaries).toHaveLength(3);
    expect(sessionReport(report, "dsh", "dsh-native-1")).toMatchObject({ status: "unavailable" });
    expect(sessionReport(report, "claude-code", "claude-native-1")).toMatchObject({
      status: "missing",
    });
    const reportWarnings = asArray(report["warnings"], "warnings").map((item: unknown) =>
      asString(item, "warning"),
    );
    expect(
      reportWarnings.some(
        (item: string) => item.includes("claude-native-1") && item.includes("missing"),
      ),
    ).toBe(true);
    expect(await pathExists(stateFile)).toBe(false);

    const dryMark = await runOk(
      ["dream", "mark", "--plan", id, "--document", docToken, "--dry-run", ...workspaceArgs],
      root,
      env,
    );
    expect(dryMark["dryRun"]).toBe(true);
    expect(asObject(dryMark["preview"], "preview")).toMatchObject({
      action: "dream.mark",
      changed: true,
      kind: "document",
    });
    expect(await pathExists(stateFile)).toBe(false);

    const markedDoc = await runOk(
      ["dream", "mark", "--plan", id, "--document", docToken, ...workspaceArgs],
      root,
      env,
    );
    expect(markedDoc).toMatchObject({ changed: true, kind: "document", success: true });
    const repeatDoc = await runOk(
      ["dream", "mark", "--plan", id, "--document", docToken, ...workspaceArgs],
      root,
      env,
    );
    expect(repeatDoc["changed"]).toBe(false);

    const segmentId = asString(codex["segmentId"], "segment id");
    const lastBoundary = asString(boundaries[2]?.["token"], "boundary token");
    const sessionMarkArgs = [
      "dream",
      "mark",
      "--plan",
      id,
      "--agent",
      "codex",
      "--session",
      "codex-native-1",
      "--segment",
      segmentId,
      "--boundary",
      lastBoundary,
      ...workspaceArgs,
    ];
    const markedSession = await runOk(sessionMarkArgs, root, env);
    expect(markedSession).toMatchObject({ changed: true, kind: "session", success: true });
    const repeatSession = await runOk(sessionMarkArgs, root, env);
    expect(repeatSession["changed"]).toBe(false);

    const settled = await runOk(["dream", "scan", ...workspaceArgs], root, env);
    const settledReport = findPlanReport(settled, id);
    expect(asObject(settledReport["documents"], "documents")).toMatchObject({
      changed: false,
      progress: { token: docToken },
    });
    const settledCodex = sessionReport(settledReport, "codex", "codex-native-1");
    expect(settledCodex["pendingCount"]).toBe(0);
    expect(asArray(settledCodex["boundaries"], "boundaries")).toEqual([]);
    expect(asObject(settledCodex["progress"], "progress")).toMatchObject({
      token: lastBoundary,
      valid: true,
    });

    await writeText(
      codexLog,
      `${await readText(codexLog)}{"type":"turn","text":"four","timestamp":"${new Date().toISOString()}"}\n`,
    );
    const appended = await runOk(["dream", "scan", "--plan", id, ...workspaceArgs], root, env);
    const appendedCodex = sessionReport(findPlanReport(appended, id), "codex", "codex-native-1");
    expect(appendedCodex["pendingCount"]).toBe(1);
    const nextBoundaries = asArray(appendedCodex["boundaries"], "boundaries").map((item: unknown) =>
      asObject(item, "boundary"),
    );
    expect(nextBoundaries).toHaveLength(1);
    const nextBoundary = asString(nextBoundaries[0]?.["token"], "next boundary");
    await runOk(
      [
        "dream",
        "mark",
        "--plan",
        id,
        "--agent",
        "codex",
        "--session",
        "codex-native-1",
        "--segment",
        segmentId,
        "--boundary",
        nextBoundary,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const stateBeforeBackward = await readText(stateFile);
    const backward = await runFail(
      [
        "dream",
        "mark",
        "--plan",
        id,
        "--agent",
        "codex",
        "--session",
        "codex-native-1",
        "--segment",
        segmentId,
        "--boundary",
        lastBoundary,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(backward.stderr).toContain("Refusing to move dream progress backwards");
    expect(await readText(stateFile)).toBe(stateBeforeBackward);

    await runOk(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "001-Dream任务",
        "--status",
        "in_progress",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const changedScan = await runOk(["dream", "scan", "--plan", id, ...workspaceArgs], root, env);
    const changedDocs = asObject(findPlanReport(changedScan, id)["documents"], "documents");
    expect(changedDocs["changed"]).toBe(true);
    const newDocToken = asString(changedDocs["token"], "new doc token");
    expect(newDocToken).not.toBe(docToken);
    const staleMark = await runFail(
      ["dream", "mark", "--plan", id, "--document", docToken, ...workspaceArgs],
      root,
      env,
    );
    expect(staleMark.stderr).toContain("Document evidence does not match");
    const markedNew = await runOk(
      ["dream", "mark", "--plan", id, "--document", newDocToken, ...workspaceArgs],
      root,
      env,
    );
    expect(markedNew["changed"]).toBe(true);

    expect(await gitIgnored(root, ".agents/.local/dream.json")).toBe(true);
    expect(await gitIgnored(root, ".agents/.local/bindings.json")).toBe(true);
    expect(await gitIgnored(root, `.agents/plans/active/${planName}/log.md`)).toBe(true);
    const shared = `${await readText(planSpecPath(root, "active", planName))}\n${await readText(
      path.join(planDir(root, "active", planName), "notes_index.md"),
    )}`;
    expect(shared).not.toContain("codex-native-1");
    expect(shared).not.toContain("dsh-native-1");
    expect(shared).not.toContain(codexLog);
  });

  test("degrades a bound session whose records lack verifiable timestamps", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const name = "2026-12-25-缺时间戳计划";
    const created = await runOk(["plan", "create", "--name", name, ...workspaceArgs], root, env);
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    const log = path.join(sandbox.root, "native", "untimed.jsonl");
    await writeText(log, "");
    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        id,
        "--agent",
        "codex",
        "--session",
        "sess-untimed",
        "--log-path",
        log,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    await writeText(log, '{"type":"turn","text":"no-time"}\n');
    const scan = await runOk(["dream", "scan", "--plan", id, ...workspaceArgs], root, env);
    const report = findPlanReport(scan, id);
    const session = sessionReport(report, "codex", "sess-untimed");
    expect(session).toMatchObject({ format: "jsonl", pendingCount: 0, status: "untrusted" });
    expect(asString(session["reason"], "reason")).toContain("lack verifiable timestamps");
    expect(asArray(session["boundaries"], "boundaries")).toEqual([]);
    const planWarnings = asArray(report["warnings"], "warnings").map((item: unknown) =>
      asString(item, "warning"),
    );
    expect(planWarnings.some((item: string) => item.includes("untrusted"))).toBe(true);
    expect(await pathExists(path.join(root, ".agents", ".local", "dream.json"))).toBe(false);
  });

  test("isolates progress per plan, session, and segment across switches and moves", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const nameA = "2026-12-25-计划甲";
    const nameB = "2026-12-25-计划乙";
    const planA = asObject(
      (await runOk(["plan", "create", "--name", nameA, ...workspaceArgs], root, env))["plan"],
      "planA",
    );
    const planB = asObject(
      (await runOk(["plan", "create", "--name", nameB, ...workspaceArgs], root, env))["plan"],
      "planB",
    );
    const idA = asString(planA["id"], "idA");
    const idB = asString(planB["id"], "idB");
    const log = path.join(sandbox.root, "native", "shared-session.jsonl");
    await writeText(log, "");
    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idA,
        "--agent",
        "codex",
        "--session",
        "shared-session",
        "--log-path",
        log,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const firstStamp = new Date().toISOString();
    await writeText(
      log,
      `{"type":"turn","text":"one","timestamp":"${firstStamp}"}\n{"type":"turn","text":"two","timestamp":"${firstStamp}"}\n`,
    );
    const scanA = await runOk(["dream", "scan", "--plan", idA, ...workspaceArgs], root, env);
    const sessionA = sessionReport(findPlanReport(scanA, idA), "codex", "shared-session");
    const segmentA = asString(sessionA["segmentId"], "segment A");
    const boundaryA = asString(
      asObject(asArray(sessionA["boundaries"], "boundaries")[1], "boundary")["token"],
      "boundary A",
    );
    await runOk(
      [
        "dream",
        "mark",
        "--plan",
        idA,
        "--agent",
        "codex",
        "--session",
        "shared-session",
        "--segment",
        segmentA,
        "--boundary",
        boundaryA,
        ...workspaceArgs,
      ],
      root,
      env,
    );

    await runOk(["plan", "move", "--plan", idA, "--to", "reference", ...workspaceArgs], root, env);
    const scanMoved = await runOk(["dream", "scan", "--plan", idA, ...workspaceArgs], root, env);
    const movedReport = findPlanReport(scanMoved, idA);
    expect(asObject(movedReport["plan"], "plan")).toMatchObject({
      id: idA,
      lifecycle: "reference",
      name: nameA,
    });
    const movedSession = sessionReport(movedReport, "codex", "shared-session");
    expect(movedSession["pendingCount"]).toBe(0);
    expect(asObject(movedSession["progress"], "progress")["token"]).toBe(boundaryA);

    await runOk(
      [
        "plan",
        "bind",
        "--plan",
        idB,
        "--agent",
        "codex",
        "--session",
        "shared-session",
        "--log-path",
        log,
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const switchStamp = new Date().toISOString();
    await writeText(
      log,
      `${await readText(log)}{"type":"turn","timestamp":"${switchStamp}"}\n{"type":"turn","timestamp":"${new Date().toISOString()}"}\n`,
    );
    const scanB = await runOk(["dream", "scan", "--plan", idB, ...workspaceArgs], root, env);
    const sessionB = sessionReport(findPlanReport(scanB, idB), "codex", "shared-session");
    expect(sessionB["segmentId"]).not.toBe(segmentA);
    expect(sessionB["progress"]).toBeNull();
    expect(sessionB["pendingCount"]).toBe(2);

    const scanAAfter = await runOk(["dream", "scan", "--plan", idA, ...workspaceArgs], root, env);
    const sessionAAfter = sessionReport(findPlanReport(scanAAfter, idA), "codex", "shared-session");
    expect(sessionAAfter["segmentId"]).toBe(segmentA);
    expect(asString(sessionAAfter["endedAt"], "endedAt").length).toBeGreaterThan(0);
    expect(asObject(sessionAAfter["progress"], "progress")["token"]).toBe(boundaryA);
    const state = JSON.parse(
      await readText(path.join(root, ".agents", ".local", "dream.json")),
    ) as {
      readonly plans: Readonly<Record<string, unknown>>;
    };
    expect(Object.keys(state.plans)).toEqual([idA]);
    expect(state.plans[idB]).toBeUndefined();
  });
});

describe("managed skill distribution protection", (): void => {
  test("protects unmanaged directories, installs, checks, updates, and uninstalls", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const targetRoot = path.join(sandbox.root, "managed-skills");
    const skillName = "nano-flow-cli";
    const packageVersion = asString(
      asObject(JSON.parse(await readText(path.join(packageRoot, "package.json"))), "package")[
        "version"
      ],
      "version",
    );
    const unmanaged = path.join(targetRoot, skillName);
    await writeText(path.join(unmanaged, "SKILL.md"), "# manual skill\n");
    const conflict = await runFail(
      ["self", "skill", "install", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(conflict.stderr).toContain("Refusing to replace unmanaged skill directory");
    expect(await readText(path.join(unmanaged, "SKILL.md"))).toBe("# manual skill\n");
    expect(await pathExists(path.join(unmanaged, ".nano-flow-managed.json"))).toBe(false);

    await rm(unmanaged, { force: true, recursive: true });
    const installed = await runOk(
      ["self", "skill", "install", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(asObject(asArray(installed["changes"], "changes")[0], "change")).toMatchObject({
      action: "install",
      name: skillName,
      toVersion: packageVersion,
    });
    expect(await pathExists(path.join(unmanaged, ".nano-flow-managed.json"))).toBe(true);
    const checked = await runOk(
      ["self", "skill", "check", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(checked["status"]).toBe("current");

    const skillFile = path.join(unmanaged, "SKILL.md");
    await writeText(skillFile, `${await readText(skillFile)}\nlocal edit\n`);
    const modified = await runOk(
      ["self", "skill", "check", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(modified["status"]).toBe("modified");
    const updateFail = await runFail(
      ["self", "skill", "update", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(updateFail.stderr).toContain("Managed skill has local changes");
    await runOk(
      ["self", "skill", "update", "--name", skillName, "--force", "--target", targetRoot],
      root,
      env,
    );
    const restored = await runOk(
      ["self", "skill", "check", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(restored["status"]).toBe("current");

    await runOk(["self", "skill", "install", "--name", skillName, "--agent", "dsh"], root, env);
    expect(
      await pathExists(path.join(sandbox.home, ".agents", "skills", skillName, "SKILL.md")),
    ).toBe(true);
    await runOk(
      ["self", "skill", "uninstall", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(await pathExists(unmanaged)).toBe(false);
    const removedAgain = await runOk(
      ["self", "skill", "uninstall", "--name", skillName, "--target", targetRoot],
      root,
      env,
    );
    expect(asObject(asArray(removedAgain["changes"], "changes")[0], "change")["action"]).toBe(
      "uninstall",
    );
  });
});

describe("plan and note commands", (): void => {
  test("creates plans with stable ids and notes with derived status", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const planName = "2026-12-25-测试计划";
    const workspaceArgs = ["--workspace", root];

    const preview = await runOk(
      [
        "plan",
        "create",
        "--name",
        planName,
        "--description",
        "验收测试",
        "--dry-run",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(preview["dryRun"]).toBe(true);
    expect(asObject(preview["preview"], "preview")["action"]).toBe("plan.create");
    expect(await pathExists(path.join(root, ".agents"))).toBe(false);

    const created = await runOk(
      ["plan", "create", "--name", planName, "--description", "验收测试", ...workspaceArgs],
      root,
      env,
    );
    expect(created).toMatchObject({ action: "plan.create", committed: true });
    const plan = asObject(created["plan"], "plan");
    expect(plan).toMatchObject({ lifecycle: "active", name: planName });
    const id = asString(plan["id"], "plan id");
    expect(id).toMatch(uuidPattern);
    const dir = planDir(root, "active", planName);
    expect(plan["dir"]).toBe(dir);
    expect(planIdFromSpec(await readText(path.join(dir, "spec.md")))).toBe(id);
    expect(await pathExists(path.join(dir, "notes_index.md"))).toBe(true);
    expect(JSON.parse(await readText(path.join(root, ".agents", "nano-flow.json")))).toEqual({
      schemaVersion: 1,
    });
    const ignore = await readText(path.join(root, ".gitignore"));
    expect(ignore).toContain("/.agents/.local/");
    expect(ignore).toContain("/.agents/plans/**/log.md");

    const listed = await runOk(["plan", "list", ...workspaceArgs], root, env);
    expect(asArray(listed["plans"], "plans")).toHaveLength(1);
    expect(asObject(asArray(listed["plans"], "plans")[0], "listed plan")).toMatchObject({
      id,
      lifecycle: "active",
      name: planName,
    });

    const shown = await runOk(["plan", "show", "--plan", id, ...workspaceArgs], root, env);
    expect(asObject(shown["plan"], "plan")).toMatchObject({
      id,
      lifecycle: "active",
      name: planName,
    });
    expect(asObject(shown["spec"], "spec")).toMatchObject({
      description: "验收测试",
      id,
      name: "测试计划",
    });
    const shownByName = await runOk(
      ["plan", "show", "--plan", planName, ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(shownByName["plan"], "plan")["id"]).toBe(id);

    const first = await runOk(
      [
        "note",
        "create",
        "--plan",
        id,
        "--title",
        "首个任务",
        "--description",
        "第一项",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(first).toMatchObject({ action: "note.create", committed: true });
    const firstNote = asObject(first["note"], "note");
    expect(firstNote["name"]).toBe("001-首个任务");
    const firstFile = path.join(dir, "001-首个任务.md");
    expect(await readText(firstFile)).toContain("status: pending");
    const second = await runOk(
      ["note", "create", "--plan", id, "--title", "第二个任务", ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(second["note"], "note")["name"]).toBe("002-第二个任务");

    const noteList = await runOk(["note", "list", "--plan", id, ...workspaceArgs], root, env);
    const notes = asArray(noteList["notes"], "notes").map((item: unknown) =>
      asObject(item, "note"),
    );
    expect(notes.map((item: JsonObject) => item["name"])).toEqual([
      "001-首个任务",
      "002-第二个任务",
    ]);
    const detail = await runOk(
      ["note", "show", "--plan", id, "--note", "001-首个任务", ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(detail["note"], "note")["content"]).toContain("# 001-首个任务");

    await runFail(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "001-首个任务",
        "--status",
        "blocked",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(await readText(firstFile)).toContain("status: pending");
    const started = await runOk(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "001-首个任务",
        "--status",
        "in_progress",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    expect(started).toMatchObject({ action: "note.update", committed: true });
    const inProgressSpec = asObject(
      asObject(
        (await runOk(["plan", "show", "--plan", id, ...workspaceArgs], root, env))["spec"],
        "spec",
      ),
      "spec",
    );
    expect(inProgressSpec["status"]).toBe("in_progress");

    await runOk(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "001-首个任务",
        "--status",
        "blocked",
        "--reason",
        "等待外部输入",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const blockedNote = asObject(
      asObject(
        (
          await runOk(
            ["note", "show", "--plan", id, "--note", "001-首个任务", ...workspaceArgs],
            root,
            env,
          )
        )["note"],
        "note",
      ),
      "note",
    );
    expect(blockedNote).toMatchObject({ reason: "等待外部输入", status: "blocked" });

    await runOk(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "001-首个任务",
        "--status",
        "completed",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const completedNote = asObject(
      asObject(
        (
          await runOk(
            ["note", "show", "--plan", id, "--note", "001-首个任务", ...workspaceArgs],
            root,
            env,
          )
        )["note"],
        "note",
      ),
      "note",
    );
    expect(completedNote["status"]).toBe("completed");
    expect(completedNote["reason"]).toBeUndefined();
    const partialSpec = asObject(
      asObject(
        (await runOk(["plan", "show", "--plan", id, ...workspaceArgs], root, env))["spec"],
        "spec",
      ),
      "spec",
    );
    expect(partialSpec["status"]).toBe("in_progress");
    await runOk(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "002-第二个任务",
        "--status",
        "completed",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    const completedSpec = asObject(
      asObject(
        (await runOk(["plan", "show", "--plan", id, ...workspaceArgs], root, env))["spec"],
        "spec",
      ),
      "spec",
    );
    expect(completedSpec["status"]).toBe("completed");

    const checked = await runOk(["check", "--plan", id, ...workspaceArgs], root, env);
    expect(checked["ok"]).toBe(true);
    expect(asArray(checked["errors"], "errors")).toEqual([]);
    expect(asArray(checked["warnings"], "warnings")).toEqual([]);
  });

  test("moves plans across lifecycles and renames without changing the stable id", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const name = "2026-12-25-迁移计划";
    const newName = "2026-12-25-改名计划";
    const workspaceArgs = ["--workspace", root];
    const created = await runOk(
      ["plan", "create", "--name", name, "--description", "迁移测试", ...workspaceArgs],
      root,
      env,
    );
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    await runOk(
      ["note", "create", "--plan", id, "--title", "唯一任务", ...workspaceArgs],
      root,
      env,
    );

    const preview = await runOk(
      ["plan", "move", "--plan", id, "--to", "reference", "--dry-run", ...workspaceArgs],
      root,
      env,
    );
    expect(preview["dryRun"]).toBe(true);
    expect(asObject(preview["preview"], "preview")["action"]).toBe("plan.move");
    expect(await pathExists(planSpecPath(root, "active", name))).toBe(true);

    const moved = await runOk(
      ["plan", "move", "--plan", id, "--to", "reference", ...workspaceArgs],
      root,
      env,
    );
    expect(moved).toMatchObject({ action: "plan.move", committed: true });
    expect(asObject(moved["plan"], "plan")).toMatchObject({ id, lifecycle: "reference", name });
    expect(await pathExists(planSpecPath(root, "active", name))).toBe(false);
    expect(planIdFromSpec(await readText(planSpecPath(root, "reference", name)))).toBe(id);
    expect(await pathExists(path.join(planDir(root, "reference", name), "001-唯一任务.md"))).toBe(
      true,
    );
    const shownById = await runOk(["plan", "show", "--plan", id, ...workspaceArgs], root, env);
    expect(asObject(shownById["plan"], "plan")).toMatchObject({ id, lifecycle: "reference" });

    const renamed = await runOk(
      ["plan", "move", "--plan", id, "--to", "backup", "--name", newName, ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(renamed["plan"], "plan")).toMatchObject({
      id,
      lifecycle: "backup",
      name: newName,
    });
    expect(planIdFromSpec(await readText(planSpecPath(root, "backup", newName)))).toBe(id);
    expect(await pathExists(planSpecPath(root, "reference", name))).toBe(false);
    const oldName = await runFail(["plan", "show", "--plan", name, ...workspaceArgs], root, env);
    expect(oldName.stderr).toContain("Plan not found");
    await runOk(["plan", "show", "--plan", newName, ...workspaceArgs], root, env);
    const shownAfterRename = await runOk(
      ["plan", "show", "--plan", id, ...workspaceArgs],
      root,
      env,
    );
    expect(asObject(shownAfterRename["plan"], "plan")).toMatchObject({
      id,
      lifecycle: "backup",
      name: newName,
    });
    const notes = asArray(
      (await runOk(["note", "list", "--plan", id, ...workspaceArgs], root, env))["notes"],
      "notes",
    );
    expect(notes).toHaveLength(1);
    await runFail(["plan", "move", "--plan", id, "--to", "archived", ...workspaceArgs], root, env);
    expect(await pathExists(planSpecPath(root, "backup", newName))).toBe(true);
  });

  test("resolves workspace from nested cwd, marker, layout, and explicit option", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    await runOk(
      ["plan", "create", "--name", "2026-12-25-定位计划", "--workspace", root],
      root,
      env,
    );
    const nested = path.join(root, "repos", "sub", "deep");
    await mkdir(nested, { recursive: true });
    const listed = await runOk(["plan", "list"], nested, env);
    expect(listed["workspace"]).toBe(root);
    expect(asArray(listed["plans"], "plans")).toHaveLength(1);

    const layoutRoot = path.join(sandbox.root, "layout-root");
    await mkdir(path.join(layoutRoot, ".agents", "plans", "active"), { recursive: true });
    const layoutNested = path.join(layoutRoot, "nested");
    await mkdir(layoutNested, { recursive: true });
    const layoutList = await runOk(["plan", "list"], layoutNested, env);
    expect(layoutList["workspace"]).toBe(layoutRoot);
    expect(asArray(layoutList["plans"], "plans")).toEqual([]);

    const explicitRoot = path.join(sandbox.root, "explicit-root");
    await mkdir(explicitRoot, { recursive: true });
    const explicitList = await runOk(["plan", "list", "--workspace", explicitRoot], nested, env);
    expect(explicitList["workspace"]).toBe(explicitRoot);

    const legacyRoot = path.join(sandbox.root, "legacy-root");
    await mkdir(path.join(legacyRoot, ".agents", "domains", "demo"), { recursive: true });
    const legacy = await runFail(
      ["plan", "create", "--name", "2026-12-25-旧布局", "--workspace", legacyRoot],
      legacyRoot,
      env,
    );
    expect(legacy.stderr).toContain("Legacy .agents/domains layout detected");
    expect(await pathExists(path.join(legacyRoot, ".agents", "plans"))).toBe(false);
    expect(await pathExists(path.join(legacyRoot, ".agents", "nano-flow.json"))).toBe(false);
  });

  test("check reports drift, fixes deterministically, and keeps manual content", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const env = sandbox.env;
    const workspaceArgs = ["--workspace", root];
    const planName = "2026-12-25-校验计划";
    const created = await runOk(
      ["plan", "create", "--name", planName, "--description", "校验测试", ...workspaceArgs],
      root,
      env,
    );
    const id = asString(asObject(created["plan"], "plan")["id"], "id");
    await runOk(["note", "create", "--plan", id, "--title", "任务一", ...workspaceArgs], root, env);
    await runOk(
      [
        "note",
        "update",
        "--plan",
        id,
        "--note",
        "001-任务一",
        "--status",
        "in_progress",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    await runOk(
      [
        "domain",
        "create",
        "--domain",
        "demo",
        "--name",
        "演示域",
        "--description",
        "演示领域",
        ...workspaceArgs,
      ],
      root,
      env,
    );
    await runOk(
      [
        "domain",
        "create-doc",
        "--domain",
        "demo",
        "--type",
        "adr",
        "--title",
        "决策一",
        ...workspaceArgs,
      ],
      root,
      env,
    );

    const domainDirPath = domainDir(root, "demo");
    const contextMap = path.join(root, ".agents", "CONTEXT-MAP.md");
    const domainAdrIndex = path.join(domainDirPath, "adr", "index.md");
    const planSpec = planSpecPath(root, "active", planName);
    expect(await pathExists(contextMap)).toBe(false);
    const readOnly = await runOk(["check", ...workspaceArgs], root, env);
    expect(readOnly["ok"]).toBe(true);
    expect(asArray(readOnly["errors"], "errors")).toEqual([]);
    const readOnlyWarnings = asArray(readOnly["warnings"], "warnings").map((item: unknown) =>
      asString(item, "warning"),
    );
    expect(readOnlyWarnings.length).toBeGreaterThan(0);
    const readOnlyChanged = asArray(readOnly["changed"], "changed").map((item: unknown) =>
      asString(item, "changed"),
    );
    expect(readOnlyChanged).not.toContain(".agents/CONTEXT-MAP.md");
    expect(readOnlyChanged).toContain(".agents/skills/domain-demo/adr/index.md");
    expect(await pathExists(contextMap)).toBe(false);
    expect(await pathExists(domainAdrIndex)).toBe(false);

    const dryFix = await runOk(["check", "--fix", "--dry-run", ...workspaceArgs], root, env);
    expect(dryFix["dryRun"]).toBe(true);
    const dryPreview = asObject(dryFix["preview"], "preview");
    expect(dryPreview["ok"]).toBe(true);
    expect(asArray(dryPreview["changed"], "changed")).not.toContain(".agents/CONTEXT-MAP.md");
    expect(await pathExists(contextMap)).toBe(false);
    expect(await pathExists(domainAdrIndex)).toBe(false);

    const fixed = await runOk(["check", "--fix", ...workspaceArgs], root, env);
    expect(fixed["ok"]).toBe(true);
    expect(asArray(fixed["errors"], "errors")).toEqual([]);
    expect(asArray(fixed["changed"], "changed")).not.toContain(".agents/CONTEXT-MAP.md");
    expect(await pathExists(contextMap)).toBe(false);
    expect(await pathExists(domainAdrIndex)).toBe(true);
    expect(await readText(domainAdrIndex)).toContain("001-决策一");
    expect(
      await readText(path.join(root, ".agents", "plans", "active", planName, "notes_index.md")),
    ).toContain("001-任务一");
    const stable = await runOk(["check", ...workspaceArgs], root, env);
    expect(stable["ok"]).toBe(true);
    expect(asArray(stable["warnings"], "warnings")).toEqual([]);
    expect(asArray(stable["changed"], "changed")).toEqual([]);
    const repeatedFix = await runOk(["check", "--fix", ...workspaceArgs], root, env);
    expect(repeatedFix["ok"]).toBe(true);
    expect(asArray(repeatedFix["changed"], "changed")).toEqual([]);
    expect(await pathExists(contextMap)).toBe(false);

    const userMap = "# user notes\n\n- keep me\n";
    await writeText(contextMap, userMap);
    const withUserMap = await runOk(["check", ...workspaceArgs], root, env);
    expect(withUserMap["ok"]).toBe(true);
    expect(asArray(withUserMap["errors"], "errors")).toEqual([]);
    expect(asArray(withUserMap["warnings"], "warnings")).toEqual([]);
    expect(asArray(withUserMap["changed"], "changed")).toEqual([]);
    expect(await readText(contextMap)).toBe(userMap);
    const fixWithUserMap = await runOk(["check", "--fix", ...workspaceArgs], root, env);
    expect(fixWithUserMap["ok"]).toBe(true);
    expect(asArray(fixWithUserMap["changed"], "changed")).toEqual([]);
    expect(await readText(contextMap)).toBe(userMap);
    await rm(contextMap);

    const manualContext = `${await readText(path.join(domainDirPath, "CONTEXT.md"))}\n人工维护段落\n`;
    await writeText(path.join(domainDirPath, "CONTEXT.md"), manualContext);
    await rm(domainAdrIndex);
    await rm(path.join(domainDirPath, "questions"), { force: true, recursive: true });
    const domainFix = await runOk(
      ["check", "--domain", "demo", "--fix", ...workspaceArgs],
      root,
      env,
    );
    expect(domainFix["ok"]).toBe(true);
    expect(await readText(path.join(domainDirPath, "CONTEXT.md"))).toBe(manualContext);
    expect(await pathExists(domainAdrIndex)).toBe(true);
    expect(await pathExists(path.join(domainDirPath, "questions"))).toBe(true);

    const domainOnly = await runOk(
      ["check", "--domain", "demo", "--fix", ...workspaceArgs],
      root,
      env,
    );
    expect(domainOnly["ok"]).toBe(true);
    expect(await pathExists(contextMap)).toBe(false);
    await runOk(["check", "--fix", ...workspaceArgs], root, env);
    expect(await pathExists(contextMap)).toBe(false);

    const specText = await readText(planSpec);
    await writeText(planSpec, specText.replace("status: in_progress", "status: pending"));
    const drifted = await runOk(["check", "--plan", id, ...workspaceArgs], root, env);
    expect(drifted["ok"]).toBe(true);
    const driftWarnings = asArray(drifted["warnings"], "warnings").map((item: unknown) =>
      asString(item, "warning"),
    );
    expect(driftWarnings.some((item: string) => item.includes("[status]"))).toBe(true);
    expect(await readText(planSpec)).toContain("status: pending");
    const repaired = await runOk(["check", "--plan", id, "--fix", ...workspaceArgs], root, env);
    expect(repaired["ok"]).toBe(true);
    expect(await readText(planSpec)).toContain("status: in_progress");

    const noteFile = path.join(planDir(root, "active", planName), "001-任务一.md");
    const noteText = await readText(noteFile);
    await writeText(noteFile, noteText.replace("reason:\n", "reason: 不该保留\n"));
    await runOk(["check", "--plan", id, "--fix", ...workspaceArgs], root, env);
    expect(await readText(noteFile)).not.toContain("不该保留");
  });
});

describe("domain knowledge scaffolding", (): void => {
  test("creates a domain skill tree, numbered docs, and preserves manual content", async (): Promise<void> => {
    const sandbox = await createTestSandbox();
    const root = sandbox.workspace;
    const workspaceArgs = ["--workspace", root];

    const preview = await runOk(
      [
        "domain",
        "create",
        "--domain",
        "demo",
        "--name",
        "演示域",
        "--description",
        "演示领域",
        "--dry-run",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(preview["dryRun"]).toBe(true);
    const previewBody = asObject(preview["preview"], "preview");
    expect(previewBody).toMatchObject({
      command: "domain create",
      dir: ".agents/skills/domain-demo",
      domain: "demo",
      workspace: root,
    });
    expect(asArray(previewBody["create"], "preview create")).toHaveLength(2);
    expect(await pathExists(path.join(root, ".agents"))).toBe(false);

    const created = await runOk(
      [
        "domain",
        "create",
        "--domain",
        "demo",
        "--name",
        "演示域",
        "--description",
        "演示领域",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(created).toMatchObject({
      command: "domain create",
      dir: ".agents/skills/domain-demo",
      domain: "demo",
      success: true,
      workspace: root,
    });
    expect(
      asArray(created["created"], "created").map((item: unknown) => asString(item, "path")),
    ).toEqual([".agents/skills/domain-demo/SKILL.md", ".agents/skills/domain-demo/CONTEXT.md"]);
    const dir = domainDir(root, "demo");
    expect(await readText(path.join(dir, "SKILL.md"))).toContain('name: "domain-demo"');
    expect(await readText(path.join(dir, "CONTEXT.md"))).toContain('name: "演示域"');
    for (const section of ["adr", "questions", "workflows"]) {
      expect(await readdir(path.join(dir, section))).toEqual([]);
    }

    const manualContext = `${await readText(path.join(dir, "CONTEXT.md"))}\n人工补充内容\n`;
    await writeText(path.join(dir, "CONTEXT.md"), manualContext);
    const repeated = await runOk(
      ["domain", "create", "--domain", "demo", ...workspaceArgs],
      root,
      sandbox.env,
    );
    expect(asArray(repeated["created"], "created")).toEqual([]);
    expect(asArray(repeated["existing"], "existing")).toHaveLength(2);
    expect(await readText(path.join(dir, "CONTEXT.md"))).toBe(manualContext);

    const manualDir = domainDir(root, "manual");
    await writeText(path.join(manualDir, "SKILL.md"), "# manual skill\n");
    const conflict = await runFail(
      ["domain", "create", "--domain", "manual", ...workspaceArgs],
      root,
      sandbox.env,
    );
    expect(conflict.stderr).toContain("已存在同名 skill 目录");
    expect(await pathExists(path.join(manualDir, "CONTEXT.md"))).toBe(false);
    expect(await readText(path.join(manualDir, "SKILL.md"))).toBe("# manual skill\n");

    const adrPreview = await runOk(
      [
        "domain",
        "create-doc",
        "--domain",
        "demo",
        "--type",
        "adr",
        "--title",
        "首个决策",
        "--dry-run",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(asObject(adrPreview["preview"], "preview")["name"]).toBe("001-首个决策");
    expect(await pathExists(path.join(dir, "adr", "001-首个决策.md"))).toBe(false);

    const firstAdr = await runOk(
      [
        "domain",
        "create-doc",
        "--domain",
        "demo",
        "--type",
        "adr",
        "--title",
        "首个决策",
        "--description",
        "为什么这样做",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(firstAdr).toMatchObject({
      command: "domain create-doc",
      name: "001-首个决策",
      path: ".agents/skills/domain-demo/adr/001-首个决策.md",
      success: true,
      type: "adr",
    });
    expect(await readText(path.join(dir, "adr", "001-首个决策.md"))).toContain("status: proposed");

    const secondAdr = await runOk(
      [
        "domain",
        "create-doc",
        "--domain",
        "demo",
        "--type",
        "adr",
        "--title",
        "第二决策",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(secondAdr["name"]).toBe("002-第二决策");
    const question = await runOk(
      [
        "domain",
        "create-doc",
        "--domain",
        "demo",
        "--type",
        "question",
        "--title",
        "复发问题",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(question).toMatchObject({
      name: "001-复发问题",
      path: ".agents/skills/domain-demo/questions/001-复发问题.md",
    });
    const workflow = await runOk(
      [
        "domain",
        "create-doc",
        "--domain",
        "demo",
        "--type",
        "workflow",
        "--title",
        "操作流程",
        ...workspaceArgs,
      ],
      root,
      sandbox.env,
    );
    expect(workflow).toMatchObject({
      name: "001-操作流程",
      path: ".agents/skills/domain-demo/workflows/001-操作流程/001-操作流程.md",
    });

    const list = await runOk(["domain", "list", ...workspaceArgs], root, sandbox.env);
    const domains = asArray(list["domains"], "domains");
    const demo = domains.find(
      (item: unknown): boolean => asObject(item, "domain")["slug"] === "demo",
    );
    expect(asObject(demo, "demo summary")).toMatchObject({
      description: "演示领域",
      docs: { adr: 2, questions: 1, workflows: 1 },
      name: "演示域",
      skill: "domain-demo",
    });
    const shown = await runOk(
      ["domain", "show", "--domain", "demo", ...workspaceArgs],
      root,
      sandbox.env,
    );
    const detail = asObject(shown["domain"], "domain detail");
    const entries = asObject(detail["entries"], "entries");
    expect(asArray(entries["adr"], "adr entries")).toHaveLength(2);
    expect(asArray(entries["questions"], "question entries")).toHaveLength(1);
    expect(asArray(entries["workflows"], "workflow entries")).toHaveLength(1);
  });
});
