import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LoadedSkillFile, ManagedSkill } from "./skill-catalog";
import { encodeSkillFile, hashSkillFiles } from "./skill-files";

const packageName = "@kxh4892636/nano-flow";

const isMissingFile = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

export const resolvePackageRoot = async (moduleUrl: string = import.meta.url): Promise<string> => {
  let directory = path.dirname(fileURLToPath(moduleUrl));
  for (;;) {
    try {
      const metadata: unknown = JSON.parse(
        await readFile(path.join(directory, "package.json"), "utf8"),
      );
      if (
        typeof metadata === "object" &&
        metadata !== null &&
        "name" in metadata &&
        metadata.name === packageName
      ) {
        return directory;
      }
    } catch (error) {
      if (!isMissingFile(error)) {
        throw new Error(`Unable to read package metadata under ${directory}`, { cause: error });
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error("Unable to locate the Nano Flow package root");
    directory = parent;
  }
};

export const resolvePackagedSkillsRoot = async (
  moduleUrl: string = import.meta.url,
): Promise<string> => path.join(await resolvePackageRoot(moduleUrl), "skills");

export interface PackagedSkillSourceOptions {
  readonly moduleUrl?: string;
}

export const loadPackagedSkillFiles = async (
  skill: ManagedSkill,
  options: PackagedSkillSourceOptions = {},
): Promise<readonly LoadedSkillFile[]> => {
  const root = await resolvePackagedSkillsRoot(options.moduleUrl ?? import.meta.url);
  const directory = path.resolve(root, skill.name);
  if (!directory.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Skill name escapes the packaged skills root: ${skill.name}`);
  }
  const files: LoadedSkillFile[] = [];
  for (const entry of skill.files) {
    const absolute = path.resolve(directory, ...entry.path.split("/"));
    if (!absolute.startsWith(`${directory}${path.sep}`)) {
      throw new Error(`Skill file escapes its directory: ${entry.path}`);
    }
    files.push(encodeSkillFile(entry.path, await readFile(absolute)));
  }
  if (hashSkillFiles(files) !== skill.contentHash) {
    throw new Error(`Packaged skill source does not match manifest: ${skill.name}`);
  }
  return files;
};
