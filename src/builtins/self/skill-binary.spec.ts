import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { ManagedSkill } from "./skill-catalog";
import { compareSkillPaths, hashSkillFiles, readSkillFiles, skillFileBytes } from "./skill-files";
import { inspectSkill } from "./skill-state";
import { prepareSkillChange, type SkillStoreDependencies } from "./skill-store";

const directories: string[] = [];

const createTarget = async (): Promise<string> => {
  const target = await mkdtemp(path.join(tmpdir(), "nf-skill-binary-"));
  directories.push(target);
  return target;
};

const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0xfe, 0x0a, 0x00]);

const binarySkill = (version = "1.0.0"): ManagedSkill => {
  const files = [
    {
      path: "assets/photo.jpg",
      content: jpegBytes.toString("base64"),
      encoding: "base64" as const,
    },
    { path: "references/guide.md", content: "guide" },
    { path: "SKILL.md", content: `# media ${version}` },
  ];
  return { name: "media", version, contentHash: hashSkillFiles(files), files };
};

afterEach(async (): Promise<void> => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory: string): Promise<void> => rm(directory, { force: true, recursive: true })),
  );
});

describe("managed skill binary format", (): void => {
  test("orders skill files deterministically regardless of machine locale", async (): Promise<void> => {
    const root = await createTarget();
    await mkdir(root, { recursive: true });
    for (const name of ["sequence.txt", "schedule.txt", "cz.txt", "ch.txt", "SKILL.md"]) {
      await writeFile(path.join(root, name), name, "utf8");
    }
    const files = await readSkillFiles(root);
    expect(files.map((file) => file.path)).toEqual([
      "ch.txt",
      "cz.txt",
      "schedule.txt",
      "sequence.txt",
      "SKILL.md",
    ]);
    expect(compareSkillPaths("references/self.md", "SKILL.md")).toBeLessThan(0);
    expect(compareSkillPaths("SKILL.md", "SKILL.md")).toBe(0);
    expect(compareSkillPaths("SKILL.md", "references/self.md")).toBeGreaterThan(0);
  });

  test("reads binary files losslessly and keeps text hash compatibility", async (): Promise<void> => {
    const root = await createTarget();
    const skill = binarySkill();
    const directory = path.join(root, skill.name);
    await mkdir(path.join(directory, "assets"), { recursive: true });
    await writeFile(path.join(directory, "SKILL.md"), "# media 1.0.0", "utf8");
    await writeFile(path.join(directory, "assets", "photo.jpg"), jpegBytes);
    await mkdir(path.join(directory, "references"), { recursive: true });
    await writeFile(path.join(directory, "references", "guide.md"), "guide", "utf8");

    const files = await readSkillFiles(directory);
    expect(files).toEqual(skill.files);
    expect(hashSkillFiles(files)).toBe(skill.contentHash);
    const binary = files.find((file) => file.encoding === "base64");
    if (binary === undefined) throw new Error("Expected a base64 skill file");
    expect(skillFileBytes(binary)).toEqual(jpegBytes);

    const legacy = createHash("sha256")
      .update("SKILL.md")
      .update("\0")
      .update("# media 1.0.0")
      .update("\0")
      .digest("hex");
    expect(hashSkillFiles([{ path: "SKILL.md", content: "# media 1.0.0" }])).toBe(legacy);
  });

  test("installs, checks, updates, and uninstalls binary skills byte for byte", async (): Promise<void> => {
    const root = await createTarget();
    const skill = binarySkill();
    const plan = await prepareSkillChange([skill], {
      kind: "install",
      names: [skill.name],
      targetRoot: root,
      force: false,
    });
    await plan.commit();
    expect(await readFile(path.join(root, skill.name, "assets", "photo.jpg"))).toEqual(jpegBytes);
    await expect(inspectSkill(skill, root)).resolves.toMatchObject({ status: "current" });

    let replacements = 0;
    const dependencies: SkillStoreDependencies = {
      beforeReplace: async (): Promise<void> => {
        replacements += 1;
      },
    };
    const repeat = await prepareSkillChange(
      [skill],
      {
        kind: "install",
        names: [skill.name],
        targetRoot: root,
        force: false,
      },
      dependencies,
    );
    await repeat.commit();
    expect(replacements).toBe(0);

    const next = binarySkill("2.0.0");
    const update = await prepareSkillChange(
      [next],
      {
        kind: "update",
        names: [next.name],
        targetRoot: root,
        force: false,
      },
      dependencies,
    );
    expect(update.preview).toMatchObject({
      changes: [{ action: "update", fromVersion: "1.0.0", toVersion: "2.0.0" }],
    });
    await update.commit();
    expect(replacements).toBe(1);
    expect(await readFile(path.join(root, next.name, "SKILL.md"), "utf8")).toBe("# media 2.0.0");
    expect(await readFile(path.join(root, next.name, "assets", "photo.jpg"))).toEqual(jpegBytes);
    await expect(inspectSkill(next, root)).resolves.toMatchObject({ status: "current" });

    await (
      await prepareSkillChange([next], {
        kind: "uninstall",
        names: [next.name],
        targetRoot: root,
        force: false,
      })
    ).commit();
    await expect(inspectSkill(next, root)).resolves.toMatchObject({ status: "not_installed" });
  });

  test("protects corrupt markers and unmanaged directories", async (): Promise<void> => {
    const root = await createTarget();
    const skill = binarySkill();
    const directory = path.join(root, skill.name);
    await mkdir(directory);
    await writeFile(path.join(directory, "SKILL.md"), "manual", "utf8");
    await writeFile(path.join(directory, ".nano-flow-managed.json"), "{", "utf8");
    for (const kind of ["install", "update", "uninstall"] as const) {
      await expect(
        prepareSkillChange([skill], {
          kind,
          names: [skill.name],
          targetRoot: root,
          force: true,
        }),
      ).rejects.toMatchObject({
        message: `Refusing to replace unmanaged skill directory: ${directory}`,
        hint: expect.stringContaining(".nano-flow-managed.json"),
      });
    }
    expect(await readFile(path.join(directory, "SKILL.md"), "utf8")).toBe("manual");
  });

  test("uninstall is idempotent when the skill is not installed", async (): Promise<void> => {
    const root = await createTarget();
    const skill = binarySkill();
    const plan = await prepareSkillChange([skill], {
      kind: "uninstall",
      names: [skill.name],
      targetRoot: path.join(root, "missing"),
      force: false,
    });
    expect(plan.preview).toStrictEqual({
      success: true,
      changes: [
        {
          name: "media",
          action: "uninstall",
          source: "package://skills/media",
          target: path.join(root, "missing", "media"),
          fromVersion: null,
          toVersion: null,
        },
      ],
    });
    await expect(plan.commit()).resolves.toMatchObject({ success: true });
    await expect(access(path.join(root, "missing"))).rejects.toThrow();
  });
});
