import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import packageMetadata from "../../../package.json" with { type: "json" };
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand } from "../../cli/types";
import { generatedSkills } from "./generated-skill-manifest";
import { createSelfCommand } from "./self-command";
import type { ManagedSkill } from "./skill-catalog";
import { loadPackagedSkillFiles } from "./skill-source";
import { inspectSkill, readManagedMarker } from "./skill-state";
import { prepareSkillChange } from "./skill-store";

const temporaryDirectories: string[] = [];

const invoke = async (target: string, argv: readonly string[]): Promise<unknown> => {
  let stdout = "";
  const request: CliRequest = {
    argv: ["self", "skill", ...argv, "--target", target, "--compact"],
    cwd: target,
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
  const code = await runCli(request, [(): BuiltinCommand => createSelfCommand(generatedSkills)]);
  expect(code).toBe(0);
  return JSON.parse(stdout);
};

const createTarget = async (): Promise<string> => {
  const target = await mkdtemp(path.join(tmpdir(), "nf-skill-state-"));
  temporaryDirectories.push(target);
  return target;
};

const findSkill = (name: string): ManagedSkill => {
  const skill = generatedSkills.find((candidate) => candidate.name === name);
  if (skill === undefined) throw new Error(`Missing generated skill fixture: ${name}`);
  return skill;
};

const writeManagedSkill = async (target: string, version: string): Promise<void> => {
  const skill = findSkill("nano-flow-cli");
  const directory = path.join(target, skill.name);
  for (const file of await loadPackagedSkillFiles(skill)) {
    const destination = path.join(directory, ...file.path.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, file.content, "utf8");
  }
  await writeFile(
    path.join(directory, ".nano-flow-managed.json"),
    JSON.stringify({ name: skill.name, version, contentHash: skill.contentHash }),
    "utf8",
  );
};

afterEach(async (): Promise<void> => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory: string): Promise<void> => rm(directory, { force: true, recursive: true })),
  );
});

describe("self skill query interface", (): void => {
  test("treats missing, invalid, and malformed managed markers as unmanaged", async (): Promise<void> => {
    const target = await createTarget();
    const directory = path.join(target, "marker");
    await mkdir(directory);
    await expect(readManagedMarker(directory)).resolves.toBeNull();
    for (const marker of [
      "{",
      "null",
      "[]",
      "{}",
      '{"name":1,"version":"1","contentHash":"x"}',
      '{"name":"x","version":1,"contentHash":"x"}',
      '{"name":"x","version":"1","contentHash":1}',
    ]) {
      await writeFile(path.join(directory, ".nano-flow-managed.json"), marker, "utf8");
      await expect(readManagedMarker(directory)).resolves.toBeNull();
    }
  });

  test("wraps marker and skill tree filesystem failures", async (): Promise<void> => {
    const target = await createTarget();
    const directory = path.join(target, "broken-marker");
    await mkdir(path.join(directory, ".nano-flow-managed.json"), { recursive: true });
    await expect(readManagedMarker(directory)).rejects.toThrow(
      "Unable to read managed skill marker",
    );

    const skill = findSkill("nano-flow-cli");
    await writeFile(path.join(target, skill.name), "not a directory", "utf8");
    await expect(inspectSkill(skill, target)).rejects.toThrow("Unable to inspect skill");
  });

  test("enforces managed update and uninstall state boundaries", async (): Promise<void> => {
    const skill = findSkill("nano-flow-cli");

    const missing = await createTarget();
    await expect(
      prepareSkillChange([skill], {
        kind: "update",
        names: [skill.name],
        targetRoot: missing,
        force: false,
      }),
    ).rejects.toThrow("is not installed");

    const unmanaged = await createTarget();
    await mkdir(path.join(unmanaged, skill.name));
    await writeFile(path.join(unmanaged, skill.name, "SKILL.md"), "local", "utf8");
    await expect(
      prepareSkillChange([skill], {
        kind: "update",
        names: [skill.name],
        targetRoot: unmanaged,
        force: true,
      }),
    ).rejects.toThrow("unmanaged skill directory");

    const modified = await createTarget();
    await writeManagedSkill(modified, skill.version);
    await writeFile(path.join(modified, skill.name, "SKILL.md"), "changed", "utf8");
    await expect(
      prepareSkillChange([skill], {
        kind: "update",
        names: [skill.name],
        targetRoot: modified,
        force: false,
      }),
    ).rejects.toThrow("local changes");
    await expect(
      prepareSkillChange([skill], {
        kind: "update",
        names: [skill.name],
        targetRoot: modified,
        force: true,
      }),
    ).resolves.toMatchObject({ preview: { success: true } });
  });

  test("lists packaged skills without writing the target", async (): Promise<void> => {
    const target = await createTarget();
    const result = await invoke(target, ["list", "--dry-run"]);
    const skills = (result as { readonly skills: readonly Record<string, string>[] }).skills;
    expect(skills).toHaveLength(generatedSkills.length);
    expect(skills).toEqual(
      expect.arrayContaining([
        {
          name: "nano-flow-cli",
          status: "not_installed",
          target: path.join(target, "nano-flow-cli"),
          version: packageMetadata.version,
        },
      ]),
    );
  });

  test("packages the nano-flow-cli routing skill", (): void => {
    const routing = generatedSkills.find((skill) => skill.name === "nano-flow-cli");
    if (routing === undefined) throw new Error("Missing nano-flow-cli generated skill");
    const paths = routing.files.map((file) => file.path);

    expect(paths).toContain("SKILL.md");
    expect(paths).toContain("references/self.md");
    expect(paths).toContain("references/anki.md");
    expect(generatedSkills.length).toBeGreaterThan(1);
  });

  test("installs, checks, and uninstalls nano-flow-cli", async (): Promise<void> => {
    const target = await createTarget();
    await invoke(target, ["install", "--name", "nano-flow-cli"]);
    expect(await invoke(target, ["check", "--name", "nano-flow-cli"])).toMatchObject({
      name: "nano-flow-cli",
      status: "current",
    });
    await invoke(target, ["uninstall", "--name", "nano-flow-cli"]);
    expect(await invoke(target, ["check", "--name", "nano-flow-cli"])).toMatchObject({
      name: "nano-flow-cli",
      status: "not_installed",
    });
  });
});

describe("self skill query interface", (): void => {
  test("installs and uninstalls every packaged skill", async (): Promise<void> => {
    const target = await createTarget();
    await invoke(target, ["install", "--all"]);
    const installed = (await invoke(target, ["list"])) as {
      readonly skills: readonly { readonly name: string; readonly status: string }[];
    };
    expect(installed.skills).toHaveLength(generatedSkills.length);
    expect(installed.skills.every((skill) => skill.status === "current")).toBe(true);
    await invoke(target, ["uninstall", "--all"]);
    const removed = (await invoke(target, ["list"])) as {
      readonly skills: readonly { readonly name: string; readonly status: string }[];
    };
    expect(removed.skills.every((skill) => skill.status === "not_installed")).toBe(true);
  });

  test.each([
    { expected: "current", version: "current" },
    { expected: "outdated", version: "0.0.0" },
  ])(
    "detects $expected managed state",
    async ({ expected, version }: { expected: string; version: string }): Promise<void> => {
      const target = await createTarget();
      const skill = findSkill("nano-flow-cli");
      await writeManagedSkill(target, version === "current" ? skill.version : version);
      const result = await invoke(target, ["check", "--name", skill.name, "--dry-run"]);
      expect(result).toMatchObject({ name: skill.name, status: expected, version: skill.version });
    },
  );

  test("detects a locally modified managed file", async (): Promise<void> => {
    const target = await createTarget();
    const skill = findSkill("nano-flow-cli");
    await writeManagedSkill(target, skill.version);
    await writeFile(path.join(target, skill.name, "SKILL.md"), "locally modified", "utf8");
    const result = await invoke(target, ["check", "--name", skill.name]);
    expect(result).toMatchObject({ name: skill.name, status: "modified" });
  });
});
