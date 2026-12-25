import { readdirSync, readFileSync, type Dirent } from "node:fs";
import path from "node:path";

export interface CheckSnapshot {
  readonly files: Map<string, string>;
  readonly dirs: Set<string>;
}

const relPosix = (root: string, target: string): string =>
  path.relative(path.resolve(root), path.resolve(target)).replaceAll("\\", "/");

export const isCheckScopePath = (rel: string): boolean => {
  if (rel.startsWith(".agents/plans/")) {
    return !rel.split("/").includes("artifacts") && path.posix.basename(rel) !== "log.md";
  }
  if (rel.startsWith(".agents/skills/domain-")) return path.posix.basename(rel) !== "log.md";
  return false;
};

// Snapshot only public docs that doc-core check may touch; never read private logs or artifacts.
export const snapshotCheckScope = (root: string): CheckSnapshot => {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const walk = (directory: string, relDirectory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const rel = relDirectory === "" ? entry.name : `${relDirectory}/${entry.name}`;
      if (!entry.isDirectory()) {
        if (
          entry.isFile() &&
          entry.name.endsWith(".md") &&
          entry.name !== "log.md" &&
          isCheckScopePath(rel)
        ) {
          files.set(rel, readFileSync(full, "utf8"));
        }
        continue;
      }
      if (entry.name === "artifacts") continue;
      if (relDirectory === ".agents/skills" && !entry.name.startsWith("domain-")) continue;
      if (!isCheckScopePath(`${rel}/placeholder.md`)) continue;
      dirs.add(rel);
      walk(full, rel);
    }
  };
  walk(path.join(path.resolve(root), ".agents/plans"), ".agents/plans");
  walk(path.join(path.resolve(root), ".agents/skills"), ".agents/skills");
  return { files, dirs };
};

export const relPosixFromRoot = relPosix;
