import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand } from "../../cli/types";
import { generatedSkills } from "./generated-skill-manifest";
import { createSelfCommand } from "./self-command";

const temporaryDirectories: string[] = [];
const source = "# Nano Flow\n\nbody\n";

interface Invocation {
  readonly code: number;
  readonly json: unknown;
  readonly stderr: string;
  readonly stdout: string;
}

const invoke = async (
  argv: readonly string[],
  options: { cwd: string; env?: Readonly<Record<string, string | undefined>> },
): Promise<Invocation> => {
  let stdout = "";
  let stderr = "";
  const request: CliRequest = {
    argv: ["self", "instructions", ...argv, "--compact"],
    cwd: options.cwd,
    env: options.env ?? {},
    signal: new AbortController().signal,
    stdin: { readLine: async (): Promise<null> => null },
    stdout: {
      write: (chunk: string): void => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk: string): void => {
        stderr += chunk;
      },
    },
  };
  const code = await runCli(request, [
    (): BuiltinCommand => createSelfCommand(generatedSkills, { instructionsSource: source }),
  ]);
  return {
    code,
    json: stdout.trim() === "" ? undefined : JSON.parse(stdout),
    stderr,
    stdout,
  };
};

const createDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "nf-instructions-cli-"));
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

describe("self instructions command", (): void => {
  test("installs, checks, updates, previews, and uninstalls through --agent", async (): Promise<void> => {
    const home = await createDirectory();
    const env = { DSH_AGENTS_HOME: path.join(home, "agents"), HOME: home };
    const target = path.join(home, "agents", "AGENTS.md");

    const before = await invoke(["check", "--agent", "dsh"], { cwd: home, env });
    expect(before.code).toBe(0);
    expect(before.json).toEqual({ agent: "dsh", status: "not_installed", target });

    const preview = await invoke(["install", "--agent", "dsh", "--dry-run"], { cwd: home, env });
    expect(preview.code).toBe(0);
    expect(preview.json).toMatchObject({
      dryRun: true,
      preview: {
        success: true,
        changes: [{ action: "install", changed: true, target }],
      },
    });
    await expect(readFile(target, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const install = await invoke(["install", "--agent", "dsh"], { cwd: home, env });
    expect(install.code).toBe(0);
    expect(install.json).toMatchObject({
      success: true,
      changes: [{ action: "install", changed: true, from: "not_installed", to: "current" }],
    });

    const after = await invoke(["check", "--agent", "dsh"], { cwd: home, env });
    expect(after.json).toEqual({ agent: "dsh", status: "current", target });

    const content = await readFile(target, "utf8");
    await writeFile(target, content.replace("body", "manual"), "utf8");
    const update = await invoke(["update", "--agent", "dsh"], { cwd: home, env });
    expect(update.json).toMatchObject({
      changes: [{ action: "update", changed: true, from: "outdated", to: "current" }],
    });
    await expect(readFile(target, "utf8")).resolves.toBe(content);

    const uninstall = await invoke(["uninstall", "--agent", "dsh"], { cwd: home, env });
    expect(uninstall.json).toMatchObject({
      changes: [{ action: "uninstall", changed: true, to: "not_installed" }],
    });
    await expect(readFile(target, "utf8")).resolves.toBe("");
  });

  test("uses --file relative to cwd and rejects invalid selections", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "custom.md");
    const install = await invoke(["install", "--file", "custom.md"], { cwd: directory });
    expect(install.code).toBe(0);
    expect(install.json).toMatchObject({ changes: [{ target }] });
    await expect(readFile(target, "utf8")).resolves.toContain("# Nano Flow");

    for (const argv of [
      ["check"],
      ["install"],
      ["install", "--agent", "dsh", "--file", "x.md"],
      ["check", "--agent", "other"],
    ]) {
      const result = await invoke(argv, { cwd: directory });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('"success":false');
    }
  });

  test("reports broken markers on check and refuses writes", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "AGENTS.md");
    const broken = "<!-- nano-flow:instructions:start -->\nbody\n";
    await writeFile(target, broken, "utf8");

    const check = await invoke(["check", "--file", "AGENTS.md"], { cwd: directory });
    expect(check.code).toBe(0);
    expect(check.json).toMatchObject({ status: "invalid" });
    expect((check.json as { reason?: string }).reason).toBeTruthy();

    const install = await invoke(["install", "--file", "AGENTS.md"], { cwd: directory });
    expect(install.code).toBe(1);
    expect(install.stderr).toContain("Refusing to modify");
    await expect(readFile(target, "utf8")).resolves.toBe(broken);
  });

  test("routes self skill --agent and keeps --target", async (): Promise<void> => {
    const home = await createDirectory();
    const env = { DSH_AGENTS_HOME: path.join(home, "agents"), HOME: home };
    let stdout = "";
    let stderr = "";
    const run = async (argv: readonly string[]): Promise<number> => {
      stdout = "";
      stderr = "";
      return runCli(
        {
          argv: ["self", "skill", ...argv, "--compact"],
          cwd: home,
          env,
          signal: new AbortController().signal,
          stdin: { readLine: async (): Promise<null> => null },
          stdout: {
            write: (chunk: string): void => {
              stdout += chunk;
            },
          },
          stderr: {
            write: (chunk: string): void => {
              stderr += chunk;
            },
          },
        },
        [(): BuiltinCommand => createSelfCommand(generatedSkills, { instructionsSource: source })],
      );
    };

    expect(await run(["list", "--agent", "dsh"])).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      skills: expect.arrayContaining([
        expect.objectContaining({
          name: "nano-flow-cli",
          target: path.join(home, "agents", "skills", "nano-flow-cli"),
        }),
      ]),
    });

    expect(await run(["install", "--all", "--agent", "dsh"])).toBe(0);
    const installed = JSON.parse(stdout) as { changes: { name: string; target: string }[] };
    expect(installed.changes.find((change) => change.name === "nano-flow-cli")?.target).toBe(
      path.join(home, "agents", "skills", "nano-flow-cli"),
    );
    await expect(
      readFile(path.join(home, "agents", "skills", "nano-flow-cli", "SKILL.md"), "utf8"),
    ).resolves.toContain("nano-flow-cli");

    expect(await run(["list", "--target", "custom-skills"])).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      skills: expect.arrayContaining([
        expect.objectContaining({
          name: "nano-flow-cli",
          target: path.join(home, "custom-skills", "nano-flow-cli"),
        }),
      ]),
    });

    expect(await run(["list", "--agent", "dsh", "--target", "custom-skills"])).toBe(2);
    expect(stderr).toContain("Provide either --target or --agent");
  });

  test("uses the bundled prompt source by default", async (): Promise<void> => {
    const directory = await createDirectory();
    const target = path.join(directory, "AGENTS.md");
    let stdout = "";
    const code = await runCli(
      {
        argv: ["self", "instructions", "install", "--file", target, "--compact"],
        cwd: directory,
        env: {},
        signal: new AbortController().signal,
        stdin: { readLine: async (): Promise<null> => null },
        stdout: {
          write: (chunk: string): void => {
            stdout += chunk;
          },
        },
        stderr: { write: (): void => undefined },
      },
      [(): BuiltinCommand => createSelfCommand(generatedSkills)],
    );
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ success: true });
    const written = await readFile(target, "utf8");
    expect(written).toContain("# Nano Flow");
    expect(written.startsWith("<!-- nano-flow:instructions:start -->\n")).toBe(true);
    expect(written.trimEnd().endsWith("<!-- nano-flow:instructions:end -->")).toBe(true);
  });
});
