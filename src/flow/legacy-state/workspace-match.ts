import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const aliases = [[/^\/home\/(.*)$/u, "/data00/home/$1"]] as const;

const realOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

export const workspacePathVariants = (path: string): string[] => {
  const resolved = resolve(path);
  const real = realOrUndefined(resolved);
  if (real !== undefined) return [real];
  const variants = new Set<string>([resolved]);
  for (const [pattern, replacement] of aliases) {
    if (!pattern.test(resolved)) continue;
    const aliasReal = realOrUndefined(resolved.replace(pattern, replacement));
    if (aliasReal !== undefined) variants.add(aliasReal);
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
