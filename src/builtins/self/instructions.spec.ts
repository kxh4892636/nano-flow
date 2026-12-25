import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { CliUsageError } from "../../cli/errors";
import {
  instructionBlockEnd,
  instructionBlockStart,
  inspectInstructions,
  prepareInstructionChange,
  resolveInstructionTarget,
} from "./instructions";

const temporaryDirectories: string[] = [];

const createDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "nf-instructions-"));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(async (): Promise<void> => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory: string): Promise<void> => rm(directory, { force: true, recursive: true })),
  );
});

const source = "# Nano Flow\n\nbody line\n";
const block = `${instructionBlockStart}\n${source}${instructionBlockEnd}`;

describe("instruction target resolution", (): void => {
  test("resolves default and overridden agent paths", (): void => {
    const context = { cwd: "/work", env: { HOME: "/home/user" } };
    expect(resolveInstructionTarget({ agent: "dsh" }, context)).toEqual({
      agent: "dsh",
      target: path.join("/home/user", ".agents", "AGENTS.md"),
    });
    expect(
      resolveInstructionTarget(
        { agent: "dsh" },
        { cwd: "/work", env: { DSH_AGENTS_HOME: "/custom/agents", HOME: "/home/user" } },
      ),
    ).toEqual({
      agent: "dsh",
      target: path.join("/custom/agents", "AGENTS.md"),
    });
    expect(
      resolveInstructionTarget(
        { agent: "dsh" },
        { cwd: "/work", env: { DSH_AGENTS_HOME: "", HOME: "/home/user" } },
      ),
    ).toEqual({
      agent: "dsh",
      target: path.join("/home/user", ".agents", "AGENTS.md"),
    });
    expect(
      resolveInstructionTarget(
        { agent: "codex" },
        { cwd: "/work", env: { CODEX_HOME: "/custom/codex", HOME: "/home/user" } },
      ),
    ).toEqual({
      agent: "codex",
      target: path.join("/custom/codex", "AGENTS.md"),
    });
    expect(
      resolveInstructionTarget({ agent: "codex" }, { cwd: "/work", env: { HOME: "/home/user" } }),
    ).toEqual({
      agent: "codex",
      target: path.join("/home/user", ".codex", "AGENTS.md"),
    });
    expect(
      resolveInstructionTarget(
        { agent: "claude-code" },
        { cwd: "/work", env: { CLAUDE_CONFIG_DIR: "/custom/claude", HOME: "/home/user" } },
      ),
    ).toEqual({
      agent: "claude-code",
      target: path.join("/custom/claude", "CLAUDE.md"),
    });
    expect(
      resolveInstructionTarget(
        { agent: "claude-code" },
        { cwd: "/work", env: { HOME: "/home/user" } },
      ),
    ).toEqual({
      agent: "claude-code",
      target: path.join("/home/user", ".claude", "CLAUDE.md"),
    });
  });

  test("resolves file targets relative to cwd", (): void => {
    const context = { cwd: "/work", env: { HOME: "/home/user" } };
    expect(resolveInstructionTarget({ file: "docs/AGENTS.md" }, context)).toEqual({
      agent: null,
      target: path.join("/work", "docs", "AGENTS.md"),
    });
  });

  test.each([
    [{}, "Provide exactly one of --agent or --file"],
    [{ agent: "dsh", file: "AGENTS.md" }, "Provide exactly one of --agent or --file"],
    [{ agent: "unknown" }, "Unknown agent: unknown"],
  ])("rejects invalid selection %j", (selection, message): void => {
    const context = { cwd: "/work", env: { HOME: "/home/user" } };
    expect((): unknown => resolveInstructionTarget(selection, context)).toThrow(CliUsageError);
    expect((): unknown => resolveInstructionTarget(selection, context)).toThrow(message);
  });
});

describe("instruction block lifecycle", (): void => {
  test("installs, checks, updates, and uninstalls while preserving outside bytes", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "AGENTS.md");
    const original = "\uFEFF# Personal\r\n\r\nkeep me\r\n";
    await writeFile(target, original, "utf8");
    const context = { cwd: directory, env: {} };

    await expect(inspectInstructions({ agent: null, source, target })).resolves.toEqual({
      agent: null,
      status: "not_installed",
      target,
    });

    const install = await prepareInstructionChange(
      { kind: "install", selection: { file: "AGENTS.md" }, source },
      context,
    );
    expect(install.preview).toStrictEqual({
      success: true,
      changes: [
        {
          target,
          agent: null,
          action: "install",
          from: "not_installed",
          to: "current",
          changed: true,
        },
      ],
    });
    await expect(install.commit()).resolves.toStrictEqual(install.preview);
    const installed = await readFile(target, "utf8");
    expect(installed.startsWith(original)).toBe(true);
    expect(installed.slice(original.length)).toBe(`${block}\n`);
    expect(await readdir(directory)).toEqual(["AGENTS.md"]);
    await expect(inspectInstructions({ agent: null, source, target })).resolves.toEqual({
      agent: null,
      status: "current",
      target,
    });

    const repeat = await prepareInstructionChange(
      { kind: "install", selection: { file: "AGENTS.md" }, source },
      context,
    );
    expect(repeat.preview).toMatchObject({
      changes: [{ action: "update", from: "current", to: "current", changed: false }],
    });
    await repeat.commit();
    await expect(readFile(target, "utf8")).resolves.toBe(installed);

    const edited = installed.replace("body line", "kaizen edit") + "after\n";
    await writeFile(target, edited, "utf8");
    await expect(inspectInstructions({ agent: null, source, target })).resolves.toEqual({
      agent: null,
      status: "outdated",
      target,
    });

    const update = await prepareInstructionChange(
      { kind: "update", selection: { file: "AGENTS.md" }, source },
      context,
    );
    expect(update.preview).toMatchObject({
      changes: [{ action: "update", from: "outdated", to: "current", changed: true }],
    });
    await update.commit();
    await expect(readFile(target, "utf8")).resolves.toBe(`${installed}after\n`);

    const uninstall = await prepareInstructionChange(
      { kind: "uninstall", selection: { file: "AGENTS.md" }, source },
      context,
    );
    expect(uninstall.preview).toMatchObject({
      changes: [{ action: "uninstall", from: "current", to: "not_installed", changed: true }],
    });
    await uninstall.commit();
    await expect(readFile(target, "utf8")).resolves.toBe(`${original}after\n`);

    const again = await prepareInstructionChange(
      { kind: "uninstall", selection: { file: "AGENTS.md" }, source },
      context,
    );
    expect(again.preview).toMatchObject({
      changes: [{ action: "uninstall", from: "not_installed", changed: false }],
    });
    await again.commit();
    await expect(readFile(target, "utf8")).resolves.toBe(`${original}after\n`);
  });

  test("preserves bytes after the block across CRLF updates", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "AGENTS.md");
    const prefix = "\uFEFF# Personal\r\n";
    const suffix = "\r\n## After\r\n";
    await writeFile(target, `${prefix}${block}${suffix}`, "utf8");
    const updatedSource = "# Nano Flow\n\nnew body\n";
    const plan = await prepareInstructionChange(
      { kind: "update", selection: { file: "AGENTS.md" }, source: updatedSource },
      { cwd: directory, env: {} },
    );
    await plan.commit();
    const actual = await readFile(target, "utf8");
    expect(actual.startsWith(prefix)).toBe(true);
    expect(actual.endsWith(suffix)).toBe(true);
    expect(actual).toContain(`${instructionBlockStart}\n${updatedSource}${instructionBlockEnd}`);
  });

  test("creates missing files and parents, and leaves absent files on uninstall", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "nested", "AGENTS.md");
    const context = { cwd: directory, env: {} };

    const uninstall = await prepareInstructionChange(
      { kind: "uninstall", selection: { file: "nested/AGENTS.md" }, source },
      context,
    );
    expect(uninstall.preview).toMatchObject({ changes: [{ changed: false }] });
    await uninstall.commit();
    await expect(readFile(target, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const install = await prepareInstructionChange(
      { kind: "install", selection: { file: "nested/AGENTS.md" }, source: "no trailing newline" },
      context,
    );
    await install.commit();
    await expect(readFile(target, "utf8")).resolves.toBe(
      `${instructionBlockStart}\nno trailing newline\n${instructionBlockEnd}\n`,
    );
  });

  test.each([
    ["duplicate start", `${instructionBlockStart}\n${block}\n`],
    ["missing end", `${instructionBlockStart}\nbody\n`],
    ["missing start", `${instructionBlockEnd}\n`],
    ["reversed", `${instructionBlockEnd}\n${instructionBlockStart}\n`],
  ])("rejects broken markers: %s", async (_label, content): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "AGENTS.md");
    await writeFile(target, content, "utf8");
    const context = { cwd: directory, env: {} };
    const state = await inspectInstructions({ agent: null, source, target });
    expect(state.status).toBe("invalid");
    expect(state.reason).toBeTruthy();
    for (const kind of ["install", "update", "uninstall"] as const) {
      await expect(
        prepareInstructionChange({ kind, selection: { file: "AGENTS.md" }, source }, context),
      ).rejects.toThrow("Refusing to modify");
    }
    await expect(readFile(target, "utf8")).resolves.toBe(content);
  });

  test("wraps unreadable instruction files", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "AGENTS.md");
    await writeFile(target, "", "utf8");
    await rm(target);
    await writeFile(target, "x", "utf8");
    await expect(inspectInstructions({ agent: null, source, target: directory })).rejects.toThrow(
      "Unable to read instructions file",
    );
  });

  test("refuses to modify a symlinked instruction file", async (): Promise<void> => {
    const directory = await createDirectory();
    const external = path.join(directory, "dotfiles-AGENTS.md");
    const target = path.join(directory, "AGENTS.md");
    await writeFile(external, "external content\n", "utf8");
    await symlink(external, target);
    const context = { cwd: directory, env: {} };
    for (const kind of ["install", "update", "uninstall"] as const) {
      await expect(
        prepareInstructionChange({ kind, selection: { file: "AGENTS.md" }, source }, context),
      ).rejects.toThrow("symbolic link");
    }
    await expect(readFile(external, "utf8")).resolves.toBe("external content\n");
    expect((await lstat(target)).isSymbolicLink()).toBe(true);
  });
});
