import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand } from "../../cli/types";
import noteCommand from "../note";
import planCommand from "./index";

const temporaryDirectories: string[] = [];

interface CliResult {
  readonly code: number;
  readonly output: Record<string, unknown> | null;
  readonly error: Record<string, unknown> | null;
}

const invoke = async (cwd: string, argv: readonly string[]): Promise<CliResult> => {
  let stdout = "";
  let stderr = "";
  const request: CliRequest = {
    argv: [...argv, "--workspace", cwd],
    cwd,
    env: {},
    signal: new AbortController().signal,
    stdin: { readLine: async (): Promise<null> => null },
    stdout: { write: (chunk: string): void => void (stdout += chunk) },
    stderr: { write: (chunk: string): void => void (stderr += chunk) },
  };
  const factories = [(): BuiltinCommand => planCommand, (): BuiltinCommand => noteCommand];
  const code = await runCli(request, factories);
  return {
    code,
    output: stdout === "" ? null : (JSON.parse(stdout) as Record<string, unknown>),
    error: stderr === "" ? null : (JSON.parse(stderr) as Record<string, unknown>),
  };
};

const outputOf = (result: CliResult): Record<string, unknown> => {
  if (result.output === null) throw new Error("Missing CLI output");
  return result.output;
};

const errorOf = (result: CliResult): Record<string, unknown> => {
  if (result.error === null) throw new Error("Missing CLI error");
  return result.error;
};

const makeWorkspace = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "nf-plan-cli-"));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(async (): Promise<void> => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory): Promise<void> => rm(directory, { force: true, recursive: true })),
  );
});

describe("plan and note commands", (): void => {
  test("previews with --dry-run without writing, then commits", async (): Promise<void> => {
    const root = await makeWorkspace();
    const name = "2026-12-25-命令行示例";
    const dry = await invoke(root, ["plan", "create", "--name", name, "--dry-run", "--compact"]);
    expect(dry.code).toBe(0);
    expect(outputOf(dry)["dryRun"]).toBe(true);
    expect(existsSync(path.join(root, ".agents", "plans", "active", name))).toBe(false);
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(false);
    const preview = outputOf(dry)["preview"] as Record<string, unknown>;
    const previewPlan = preview["plan"] as Record<string, unknown>;
    expect(String(previewPlan["id"])).toMatch(/^[0-9a-f-]{36}$/u);
    const created = await invoke(root, ["plan", "create", "--name", name, "--compact"]);
    expect(created.error).toBeNull();
    expect(created.code).toBe(0);
    expect(outputOf(created)["committed"]).toBe(true);
    expect(outputOf(created)["bound"]).toBe(false);
    expect(outputOf(created)["binding"]).toBeNull();
    const plan = outputOf(created)["plan"] as Record<string, unknown>;
    const id = String(plan["id"]);
    const spec = await readFile(
      path.join(root, ".agents", "plans", "active", name, "spec.md"),
      "utf8",
    );
    expect(spec).toContain(`id: ${id}`);
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(true);
    const listed = await invoke(root, ["plan", "list", "--compact"]);
    expect(listed.code).toBe(0);
    expect((outputOf(listed)["plans"] as unknown[]).length).toBe(1);
  });

  test("creates, updates, shows and moves notes with derived state", async (): Promise<void> => {
    const root = await makeWorkspace();
    const name = "2026-12-25-命令行示例";
    const created = await invoke(root, ["plan", "create", "--name", name, "--compact"]);
    const plan = outputOf(created)["plan"] as Record<string, unknown>;
    const id = String(plan["id"]);
    const dryNote = await invoke(root, [
      "note",
      "create",
      "--plan",
      id,
      "--title",
      "第一条",
      "--dry-run",
      "--compact",
    ]);
    expect(dryNote.code).toBe(0);
    expect((outputOf(dryNote)["preview"] as Record<string, unknown>)["action"]).toBe("note.create");
    expect(
      (
        (outputOf(dryNote)["preview"] as Record<string, unknown>)["note"] as Record<string, unknown>
      )["file"],
    ).toBe(`.agents/plans/active/${name}/001-第一条.md`);
    expect(existsSync(path.join(root, ".agents", "plans", "active", name, "001-第一条.md"))).toBe(
      false,
    );
    const note = await invoke(root, [
      "note",
      "create",
      "--plan",
      id,
      "--title",
      "第一条",
      "--compact",
    ]);
    expect(note.code).toBe(0);
    expect((outputOf(note)["note"] as Record<string, unknown>)["name"]).toBe("001-第一条");
    const show = await invoke(root, [
      "note",
      "show",
      "--plan",
      id,
      "--note",
      "001-第一条",
      "--compact",
    ]);
    expect(show.code).toBe(0);
    expect(String((outputOf(show)["note"] as Record<string, unknown>)["content"])).toContain(
      "status: pending",
    );
    const blocked = await invoke(root, [
      "note",
      "update",
      "--plan",
      id,
      "--note",
      "001-第一条",
      "--status",
      "blocked",
      "--reason",
      "等确认",
      "--compact",
    ]);
    expect(blocked.code).toBe(0);
    expect((outputOf(blocked)["changed"] as string[]).sort()).toEqual(["reason", "status"]);
    const status = await invoke(root, ["plan", "status", "--plan", id, "--compact"]);
    expect(status.code).toBe(0);
    const snapshot = outputOf(status);
    expect(snapshot["planId"]).toBe(id);
    expect(snapshot["planTitle"]).toBe("命令行示例");
    expect(snapshot["planPath"]).toBe(`.agents/plans/active/${name}`);
    expect(snapshot["etag"]).toEqual(expect.stringMatching(/^W\//u));
    const notes = snapshot["notes"] as Record<string, unknown>[];
    expect(notes[0]).toMatchObject({ name: "001-第一条", status: "blocked", reason: "等确认" });
    const next = await invoke(root, [
      "note",
      "update",
      "--plan",
      id,
      "--note",
      "001-第一条",
      "--status",
      "in_progress",
      "--next-step",
      "继续实现",
      "--compact",
    ]);
    expect(next.code).toBe(0);
    const updated = await readFile(
      path.join(root, ".agents", "plans", "active", name, "001-第一条.md"),
      "utf8",
    );
    expect(updated).not.toContain("reason:");
    expect(updated).toContain("next_step: 继续实现");
    const moved = await invoke(root, [
      "plan",
      "move",
      "--plan",
      id,
      "--to",
      "reference",
      "--compact",
    ]);
    expect(moved.code).toBe(0);
    expect((outputOf(moved)["plan"] as Record<string, unknown>)["id"]).toBe(id);
    expect((outputOf(moved)["plan"] as Record<string, unknown>)["lifecycle"]).toBe("reference");
    const movedShow = await invoke(root, ["plan", "show", "--plan", id, "--compact"]);
    expect(movedShow.code).toBe(0);
    expect((outputOf(movedShow)["plan"] as Record<string, unknown>)["lifecycle"]).toBe("reference");
  });

  test("binds the created plan only when all binding parameters are provided", async (): Promise<void> => {
    const root = await makeWorkspace();
    await writeFile(path.join(root, "session.log"), "log\n", "utf8");
    const name = "2026-12-25-绑定示例";
    const partial = await invoke(root, [
      "plan",
      "create",
      "--name",
      name,
      "--agent",
      "dsh",
      "--compact",
    ]);
    expect(partial.code).toBe(2);
    expect(existsSync(path.join(root, ".agents", "plans", "active", name))).toBe(false);
    const bindArgs = ["--agent", "dsh", "--session", "s1", "--log-path", "session.log"];
    const dry = await invoke(root, [
      "plan",
      "create",
      "--name",
      name,
      ...bindArgs,
      "--dry-run",
      "--compact",
    ]);
    expect(dry.code).toBe(0);
    expect(existsSync(path.join(root, ".agents", "plans", "active", name))).toBe(false);
    expect(existsSync(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);
    const created = await invoke(root, [
      "plan",
      "create",
      "--name",
      name,
      ...bindArgs,
      "--compact",
    ]);
    expect(created.code).toBe(0);
    const output = outputOf(created);
    expect(output["bound"]).toBe(true);
    const plan = output["plan"] as Record<string, unknown>;
    const binding = output["binding"] as Record<string, unknown>;
    expect((binding["segment"] as Record<string, unknown>)["planId"]).toBe(plan["id"]);
    expect((binding["log"] as Record<string, unknown>)["created"]).toBe(true);
    expect(existsSync(path.join(root, ".agents", "plans", "active", name, "log.md"))).toBe(true);
    const bound = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "dsh",
      "--session",
      "s1",
      "--compact",
    ]);
    expect(bound.code).toBe(0);
    expect((outputOf(bound)["plan"] as Record<string, unknown>)["id"]).toBe(plan["id"]);
  });

  test("reports usage errors and registers bound command", async (): Promise<void> => {
    const root = await makeWorkspace();
    const missing = await invoke(root, ["plan", "show", "--plan", "nope", "--compact"]);
    expect(missing.code).toBe(1);
    expect(String(errorOf(missing)["error"])).toContain("Plan not found");
    const badLifecycle = await invoke(root, ["plan", "list", "--lifecycle", "bogus", "--compact"]);
    expect(badLifecycle.code).toBe(2);
    const badUpdate = await invoke(root, [
      "note",
      "update",
      "--plan",
      "x",
      "--note",
      "001-x",
      "--compact",
    ]);
    expect(badUpdate.code).toBe(2);
    const bound = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "dsh",
      "--session",
      "s1",
      "--compact",
    ]);
    expect(bound.code).toBe(0);
    expect(outputOf(bound)["bound"]).toBe(false);
  });
});
