import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { LoadedSkillFile, ManagedSkillFile } from "./skill-catalog";

export const managedMarkerName = ".nano-flow-managed.json";

// Deterministic, locale-independent path order; keeps the historical en-US order (references before SKILL.md).
export const compareSkillPaths = (left: string, right: string): number => {
  const leftKey = left.toLowerCase();
  const rightKey = right.toLowerCase();
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  if (left !== right) return left < right ? -1 : 1;
  return 0;
};

export const isShippedSkillFile = (file: { readonly path: string }): boolean =>
  !file.path.endsWith(".test.mjs") && !file.path.startsWith("scripts/testing/");

export const skillFileBytes = (file: ManagedSkillFile): Buffer => {
  if (file.content === undefined) {
    throw new Error(`Skill file content is not loaded: ${file.path}`);
  }
  return file.encoding === "base64"
    ? Buffer.from(file.content, "base64")
    : Buffer.from(file.content, "utf8");
};

export const encodeSkillFile = (relativePath: string, bytes: Buffer): LoadedSkillFile => {
  const text = bytes.toString("utf8");
  if (Buffer.from(text, "utf8").equals(bytes)) return { path: relativePath, content: text };
  return { path: relativePath, content: bytes.toString("base64"), encoding: "base64" };
};

export const readSkillFiles = async (
  directory: string,
  prefix = "",
): Promise<readonly LoadedSkillFile[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: LoadedSkillFile[] = [];
  for (const entry of entries.sort((left: Dirent, right: Dirent): number =>
    compareSkillPaths(left.name, right.name),
  )) {
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await readSkillFiles(absolutePath, relativePath)));
    else if (entry.isFile() && entry.name !== managedMarkerName) {
      files.push(encodeSkillFile(relativePath, await readFile(absolutePath)));
    }
  }
  return files;
};

export const hashSkillFiles = (files: readonly ManagedSkillFile[]): string => {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.path, "utf8").update("\0").update(skillFileBytes(file)).update("\0");
  }
  return hash.digest("hex");
};
