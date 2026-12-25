import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { LoadedSkillFile, ManagedSkill } from "./skill-catalog";
import { encodeSkillFile, hashSkillFiles, isShippedSkillFile, readSkillFiles } from "./skill-files";
import {
  loadPackagedSkillFiles,
  resolvePackageRoot,
  resolvePackagedSkillsRoot,
} from "./skill-source";
import { prepareSkillChange } from "./skill-store";
import { inspectSkill } from "./skill-state";

const directories: string[] = [];

const createTemporary = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "nf-skill-source-"));
  directories.push(directory);
  return directory;
};

const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x80]);

afterEach(async (): Promise<void> => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory: string): Promise<void> => rm(directory, { force: true, recursive: true })),
  );
});

const createFakePackage = async (): Promise<{ root: string; moduleUrl: string }> => {
  const root = await createTemporary();
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@kxh4892636/nano-flow" }),
    "utf8",
  );
  const skillRoot = path.join(root, "skills", "media");
  await mkdir(path.join(skillRoot, "assets"), { recursive: true });
  await mkdir(path.join(skillRoot, "references"), { recursive: true });
  await mkdir(path.join(skillRoot, "scripts", "testing"), { recursive: true });
  await writeFile(path.join(skillRoot, "SKILL.md"), "# media", "utf8");
  await writeFile(path.join(skillRoot, "assets", "photo.jpg"), jpegBytes);
  await writeFile(path.join(skillRoot, "references", "guide.md"), "guide", "utf8");
  await writeFile(path.join(skillRoot, "helper.test.mjs"), "test", "utf8");
  await writeFile(path.join(skillRoot, "scripts", "testing", "fixture.mjs"), "fixture", "utf8");
  const dist = path.join(root, "dist");
  await mkdir(dist, { recursive: true });
  await writeFile(path.join(dist, "main.mjs"), "", "utf8");
  return { moduleUrl: pathToFileURL(path.join(dist, "main.mjs")).href, root };
};

const lightweightSkill = async (root: string): Promise<ManagedSkill> => {
  const files = (await readSkillFiles(path.join(root, "skills", "media"))).filter(
    isShippedSkillFile,
  );
  return {
    name: "media",
    version: "0.0.1",
    contentHash: hashSkillFiles(files),
    files: files.map((file) => ({ path: file.path })),
  };
};

describe("packaged skill source", (): void => {
  test("locates the package root from source and dist module urls", async (): Promise<void> => {
    const { moduleUrl, root } = await createFakePackage();
    await expect(resolvePackageRoot(moduleUrl)).resolves.toBe(root);
    await expect(resolvePackagedSkillsRoot(moduleUrl)).resolves.toBe(path.join(root, "skills"));
    const realRoot = await resolvePackageRoot();
    await expect(readFile(path.join(realRoot, "package.json"), "utf8")).resolves.toContain(
      "@kxh4892636/nano-flow",
    );
  });

  test("loads manifest-listed files on demand with binary fidelity and excludes test helpers", async (): Promise<void> => {
    const { moduleUrl, root } = await createFakePackage();
    const skill = await lightweightSkill(root);
    expect(skill.files.map((file) => file.path)).toEqual([
      "assets/photo.jpg",
      "references/guide.md",
      "SKILL.md",
    ]);

    const loaded = await loadPackagedSkillFiles(skill, { moduleUrl });
    expect(loaded.map((file) => file.path)).toEqual(skill.files.map((file) => file.path));
    const binary = loaded.find((file) => file.path === "assets/photo.jpg");
    expect(binary).toMatchObject({ encoding: "base64", content: jpegBytes.toString("base64") });
    expect(hashSkillFiles(loaded)).toBe(skill.contentHash);

    await writeFile(path.join(root, "skills", "media", "SKILL.md"), "changed", "utf8");
    await expect(loadPackagedSkillFiles(skill, { moduleUrl })).rejects.toThrow(
      "Packaged skill source does not match manifest: media",
    );
  });

  test("installs a lightweight manifest entry by loading files from the packaged skills directory", async (): Promise<void> => {
    const skillsRoot = await resolvePackagedSkillsRoot();
    const files = (await readSkillFiles(path.join(skillsRoot, "nano-flow-cli"))).filter(
      isShippedSkillFile,
    );
    const lightweight: ManagedSkill = {
      name: "nano-flow-cli",
      version: "0.0.1",
      contentHash: hashSkillFiles(files),
      files: files.map((file) => ({ path: file.path })),
    };
    const targetRoot = await createTemporary();
    const plan = await prepareSkillChange([lightweight], {
      kind: "install",
      names: ["nano-flow-cli"],
      targetRoot,
      force: false,
    });
    await plan.commit();
    await expect(inspectSkill(lightweight, targetRoot)).resolves.toMatchObject({
      status: "current",
    });
    const installed = path.join(targetRoot, "nano-flow-cli");
    const installedFiles = await readSkillFiles(installed);
    expect(installedFiles.some((file) => file.path === "SKILL.md")).toBe(true);
    expect(hashSkillFiles(installedFiles)).toBe(lightweight.contentHash);
  });

  test("does not load content for uninstall and rejects mismatched loaded files", async (): Promise<void> => {
    const targetRoot = await createTemporary();
    const lightweight: ManagedSkill = {
      name: "media",
      version: "0.0.1",
      contentHash: hashSkillFiles([{ path: "SKILL.md", content: "# media" }]),
      files: [{ path: "SKILL.md" }],
    };
    const uninstall = await prepareSkillChange(
      [lightweight],
      { kind: "uninstall", names: ["media"], targetRoot, force: false },
      {
        loadSkillFiles: async (): Promise<readonly LoadedSkillFile[]> => {
          throw new Error("uninstall must not load skill content");
        },
      },
    );
    await expect(uninstall.commit()).resolves.toMatchObject({ success: true });

    await expect(
      prepareSkillChange(
        [lightweight],
        { kind: "install", names: ["media"], targetRoot, force: false },
        {
          loadSkillFiles: async (): Promise<readonly LoadedSkillFile[]> => [
            encodeSkillFile("SKILL.md", Buffer.from("other", "utf8")),
          ],
        },
      ),
    ).rejects.toThrow("Loaded skill files do not match manifest: media");
  });
});
