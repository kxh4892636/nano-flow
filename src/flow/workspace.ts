import { mkdirSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { atomicWrite, isMissingError, lstatOrUndefined } from "./files";

export const lifecycles = ["active", "reference", "backup"] as const;
export type Lifecycle = (typeof lifecycles)[number];

export interface PlanRef {
  readonly id: string;
  readonly name: string;
  readonly lifecycle: Lifecycle;
  readonly dir: string;
}

const ignorePatterns = [
  "/.agents/.local/",
  "/.agents/plans/**/log.md",
  "/.agents/plans/**/log.jsonl",
] as const;

const isDirectory = (target: string): boolean => {
  const stat = lstatOrUndefined(target);
  return stat !== undefined && stat.isDirectory();
};

const exists = (target: string): boolean => lstatOrUndefined(target) !== undefined;

// Vitest 模式下，TMPDIR 内的合成夹具止步于临时根，避免命中真实工作区 marker。
const testBoundary = (base: string): string | undefined => {
  const meta = import.meta as ImportMeta & { readonly env?: { readonly MODE?: string } };
  if (meta.env?.MODE !== "test") return undefined;
  const boundary = path.resolve(tmpdir());
  const relative = path.relative(boundary, base);
  const outside =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return relative === "" || !outside ? boundary : undefined;
};

const findUp = (
  start: string,
  predicate: (directory: string) => boolean,
  boundary: string | undefined,
): string | undefined => {
  let current = start;
  for (;;) {
    if (predicate(current)) return current;
    const parent = path.dirname(current);
    if (parent === current || current === boundary) return undefined;
    current = parent;
  }
};

export const resolveWorkspace = (cwd: string, explicit?: string): string => {
  const base = path.resolve(cwd);
  if (explicit !== undefined && explicit !== "") {
    const resolved = path.resolve(base, explicit);
    if (exists(resolved) && !isDirectory(resolved)) {
      throw new Error(`Workspace path is not a directory: ${resolved}`);
    }
    return resolved;
  }
  const boundary = testBoundary(base);
  const markerRoot = findUp(
    base,
    (directory: string): boolean => exists(path.join(directory, ".agents", "nano-flow.json")),
    boundary,
  );
  if (markerRoot !== undefined) return markerRoot;
  const layoutRoot = findUp(
    base,
    (directory: string): boolean =>
      isDirectory(path.join(directory, ".agents", "plans")) ||
      isDirectory(path.join(directory, ".agents", "domains")),
    boundary,
  );
  return layoutRoot ?? base;
};

const frontMatter = (content: string): string | undefined => {
  const body = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const match = /^---\r?\n([\s\S]*?)(?:\r?\n)?---(?=\r?\n|$)/u.exec(body);
  return match?.[1];
};

export const readPlanId = (specPath: string): string => {
  const content = readFileSync(specPath, "utf8");
  const yaml = frontMatter(content);
  if (yaml === undefined) return "";
  let parsed: unknown;
  try {
    parsed = parse(yaml);
  } catch (error) {
    throw new Error(`Invalid plan spec front matter: ${specPath}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "";
  const id = (parsed as { id?: unknown }).id;
  return typeof id === "string" ? id.trim() : "";
};

export const writePlanId = (specPath: string, id: string): void => {
  const value = id.trim();
  if (value === "" || /[\r\n]/u.test(value)) {
    throw new Error(`Invalid plan id: ${JSON.stringify(id)}`);
  }
  const current = readPlanId(specPath);
  if (current === value) return;
  if (current !== "") {
    throw new Error(`Plan id already set to ${current} in ${specPath}`);
  }
  const raw = readFileSync(specPath, "utf8");
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content = bom === "" ? raw : raw.slice(1);
  const match = /^---\r?\n/u.exec(content);
  if (match === null) throw new Error(`Missing YAML front matter in plan spec: ${specPath}`);
  const eol = match[0].endsWith("\r\n") ? "\r\n" : "\n";
  const updated = `${match[0]}id: ${value}${eol}${content.slice(match[0].length)}`;
  atomicWrite(specPath, `${bom}${updated}`);
};

export const listPlans = (root: string): PlanRef[] => {
  const plansRoot = path.resolve(root, ".agents", "plans");
  const plans: PlanRef[] = [];
  for (const lifecycle of lifecycles) {
    const lifecycleDirectory = path.join(plansRoot, lifecycle);
    let entries: Dirent[];
    try {
      entries = readdirSync(lifecycleDirectory, { withFileTypes: true });
    } catch (error) {
      if (isMissingError(error)) continue;
      throw error;
    }
    for (const entry of entries.sort((left: Dirent, right: Dirent): number =>
      left.name.localeCompare(right.name),
    )) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(lifecycleDirectory, entry.name);
      const specPath = path.join(dir, "spec.md");
      const stat = lstatOrUndefined(specPath);
      if (stat === undefined || !stat.isFile()) continue;
      plans.push({ id: readPlanId(specPath), name: entry.name, lifecycle, dir });
    }
  }
  return plans;
};

export const resolvePlan = (root: string, ref: string): PlanRef => {
  const needle = ref.trim();
  if (needle === "") throw new Error("Plan reference must not be empty");
  const plans = listPlans(root);
  const matches = new Map<string, PlanRef>();
  for (const plan of plans) {
    if ((plan.id !== "" && plan.id === needle) || plan.name === needle) {
      matches.set(plan.dir, plan);
    }
  }
  if (matches.size === 1) {
    const [plan] = matches.values();
    if (plan !== undefined) return plan;
  }
  if (matches.size > 1) {
    const listed = [...matches.values()]
      .map((plan: PlanRef): string => `${plan.lifecycle}/${plan.name}`)
      .sort()
      .join(", ");
    throw new Error(`Ambiguous plan reference ${JSON.stringify(ref)}: ${listed}`);
  }
  throw new Error(`Plan not found: ${ref}`);
};

const ensureMarker = (agentsDirectory: string): void => {
  const markerPath = path.join(agentsDirectory, "nano-flow.json");
  const stat = lstatOrUndefined(markerPath);
  if (stat === undefined) {
    atomicWrite(markerPath, `${JSON.stringify({ schemaVersion: 1 }, null, 2)}\n`);
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to use workspace marker: ${markerPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid workspace marker: ${markerPath}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid workspace marker: ${markerPath}`);
  }
  const version = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (version !== 1) {
    throw new Error(`Unsupported workspace schemaVersion at ${markerPath}: ${String(version)}`);
  }
};

const normalizeIgnore = (line: string): string =>
  line.trim().replace(/^\/+/, "").replace(/\/+$/, "");

const ensureIgnore = (root: string): void => {
  const ignorePath = path.join(root, ".gitignore");
  const stat = lstatOrUndefined(ignorePath);
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error(`Refusing to write workspace ignore file: ${ignorePath}`);
  }
  const existing = stat === undefined ? "" : readFileSync(ignorePath, "utf8");
  const present = new Set(
    existing
      .split(/\r?\n/u)
      .filter((line: string): boolean => line.trim() !== "" && !line.trim().startsWith("#"))
      .map(normalizeIgnore),
  );
  const missing = ignorePatterns.filter(
    (pattern: string): boolean => !present.has(normalizeIgnore(pattern)),
  );
  if (missing.length === 0) return;
  const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  atomicWrite(ignorePath, `${prefix}${missing.join("\n")}\n`);
};

export const ensureWorkspace = (root: string): void => {
  const resolvedRoot = path.resolve(root);
  const rootStat = lstatOrUndefined(resolvedRoot);
  if (rootStat !== undefined && !rootStat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolvedRoot}`);
  }
  mkdirSync(resolvedRoot, { recursive: true });
  const agentsDirectory = path.join(resolvedRoot, ".agents");
  const agentsStat = lstatOrUndefined(agentsDirectory);
  if (agentsStat !== undefined && (agentsStat.isSymbolicLink() || !agentsStat.isDirectory())) {
    throw new Error(`Refusing to use workspace .agents directory: ${agentsDirectory}`);
  }
  const plansDirectory = path.join(agentsDirectory, "plans");
  const domainsDirectory = path.join(agentsDirectory, "domains");
  if (exists(domainsDirectory) && !exists(plansDirectory)) {
    throw new Error(
      `Legacy .agents/domains layout detected at ${resolvedRoot}; migrate explicitly before writing the new layout`,
    );
  }
  const plansStat = lstatOrUndefined(plansDirectory);
  if (plansStat !== undefined && (plansStat.isSymbolicLink() || !plansStat.isDirectory())) {
    throw new Error(`Refusing to use workspace plans directory: ${plansDirectory}`);
  }
  mkdirSync(agentsDirectory, { recursive: true });
  ensureMarker(agentsDirectory);
  ensureIgnore(resolvedRoot);
};
