import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const aliases = [[/^\/home\/(.*)$/u, "/data00/home/$1"]] as const;

const realOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

const realOfNearest = (path: string): string | undefined => {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    const real = realOrUndefined(current);
    if (real !== undefined) return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    const parent = dirname(current);
    if (parent === current) return undefined;
    tail.push(basename(current));
    current = parent;
  }
};

export const workspacePathVariants = (path: string): string[] => {
  const resolved = resolve(path);
  const real = realOrUndefined(resolved);
  if (real !== undefined) return [real];
  const variants = new Set<string>([resolved]);
  const ancestor = realOfNearest(resolved);
  if (ancestor !== undefined) variants.add(ancestor);
  for (const value of variants) {
    for (const [pattern, replacement] of aliases) {
      if (!pattern.test(value)) continue;
      const aliasReal = realOrUndefined(value.replace(pattern, replacement));
      if (aliasReal !== undefined) variants.add(aliasReal);
    }
  }
  return [...variants];
};

export const isSameWorkspace = (root: string, cwd: string): boolean => {
  const trimmed = cwd.trim();
  if (trimmed === "" || !isAbsolute(trimmed)) return false;
  const rootVariants = new Set(workspacePathVariants(root));
  return workspacePathVariants(trimmed).some((variant: string): boolean =>
    rootVariants.has(variant),
  );
};
