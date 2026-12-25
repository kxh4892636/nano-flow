import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, type Dirent } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { domainSkillDir, domainSkillRelativeDir, domainSkillSlug } from "../domains/paths";
import { lstatOrUndefined } from "../files";
import {
  collectMarkdownFiles,
  relabelMarkdownLinks,
  resolveLinkTarget,
  rewriteMarkdownLinks,
  rewriteWorkspaceLinks,
  unwrapMarkdownLinks,
  type BrokenLink,
  type LinkChange,
  type LinkRewrite,
  type PathMove,
  type RewriteReport,
} from "../links";
import { readPlanId, type Lifecycle } from "../workspace";
import { mergeGuide } from "./guide";
import { pendingApplyingRecord } from "./record";
import { refreshDomainSkill } from "./skill-refresh";
import type {
  DomainDocItem,
  DomainMigrationEntry,
  GuidePlan,
  LegacyLifecycle,
  LinkPlanSummary,
  MigrationOptions,
  MigrationPlan,
  MigrationSummary,
  PlanMigrationEntry,
  StatePlanSummary,
} from "./types";

const legacyLifecycles: readonly LegacyLifecycle[] = ["active", "reference", "archived"];
const lifecycleMap: Readonly<Record<LegacyLifecycle, Lifecycle>> = {
  active: "active",
  reference: "reference",
  archived: "backup",
};
const notePattern = /^\d{3}-.+\.md$/u;

const relPosix = (root: string, target: string): string =>
  path.relative(path.resolve(root), path.resolve(target)).replaceAll("\\", "/");

const listDir = (directory: string): Dirent[] => {
  try {
    return readdirSync(directory, { withFileTypes: true }).sort(
      (left: Dirent, right: Dirent): number => left.name.localeCompare(right.name),
    );
  } catch (error) {
    if (lstatOrUndefined(directory) === undefined) return [];
    throw error;
  }
};

const collectSymlinks = (directory: string, prefix: string, found: string[]): void => {
  for (const entry of listDir(directory)) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) found.push(rel);
    else if (entry.isDirectory()) collectSymlinks(path.join(directory, entry.name), rel, found);
  }
};

const gitTrackedFiles = (root: string): Set<string> | null => {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z", "--", ".agents/domains"], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) return null;
  return new Set(result.stdout.split("\0").filter((item: string): boolean => item !== ""));
};

const frontmatter = (content: string): Record<string, unknown> => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
  if (match?.[1] === undefined) return {};
  try {
    const parsed: unknown = parse(match[1]);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

interface ScanContext {
  readonly root: string;
  readonly errors: string[];
  readonly warnings: string[];
  readonly preserved: string[];
  readonly tracked: Set<string> | null;
  readonly plans: PlanMigrationEntry[];
  readonly domains: DomainMigrationEntry[];
  readonly newPaths: Map<string, string>;
  readonly ids: Map<string, string[]>;
}

const legacyPlanId = (specPath: string): string => {
  const meta = frontmatter(readFileSync(specPath, "utf8"));
  const metadata = meta["metadata"];
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return "";
  const nanoFlow = (metadata as Record<string, unknown>)["nanoFlow"];
  if (typeof nanoFlow !== "object" || nanoFlow === null || Array.isArray(nanoFlow)) return "";
  const id = (nanoFlow as Record<string, unknown>)["id"];
  return typeof id === "string" ? id.trim() : "";
};

const scanPlan = (
  ctx: ScanContext,
  domain: string,
  oldLifecycle: LegacyLifecycle,
  planAbs: string,
): void => {
  const { root } = ctx;
  const name = path.basename(planAbs);
  const oldPath = relPosix(root, planAbs);
  const entries = listDir(planAbs);
  const privateFiles = entries
    .map((entry: Dirent): string => entry.name)
    .filter((item: string): boolean => item === "log.jsonl" || item === "log.md");
  const hasSpec = entries.some(
    (entry: Dirent): boolean => entry.name === "spec.md" && entry.isFile(),
  );
  const logOnly = !hasSpec && privateFiles.length > 0;
  // Log-only shells are not plans: keep them in private local storage instead of the plans layout.
  const newPath = logOnly
    ? `.agents/.local/legacy-log-only/${domain}/plans/${oldLifecycle}/${name}`
    : `.agents/plans/${lifecycleMap[oldLifecycle]}/${name}`;
  const newAbs = path.join(root, newPath);
  const prior = ctx.newPaths.get(newPath);
  if (prior !== undefined)
    ctx.errors.push(`Duplicate target path ${newPath}: ${prior}, ${oldPath}`);
  ctx.newPaths.set(newPath, oldPath);
  if (lstatOrUndefined(newAbs) !== undefined)
    ctx.errors.push(`Target path already exists: ${newPath}`);
  const names = entries.map((entry: Dirent): string => entry.name);
  const artifacts = entries.some(
    (entry: Dirent): boolean => entry.name === "artifacts" && entry.isDirectory(),
  );
  const noteCount = names.filter((item: string): boolean => notePattern.test(item)).length;
  if (!hasSpec && !logOnly) ctx.warnings.push(`Plan directory has no spec.md: ${oldPath}`);
  let id: string | null = null;
  let idSource: PlanMigrationEntry["idSource"] = "none";
  if (hasSpec) {
    try {
      const specPath = path.join(planAbs, "spec.md");
      const existing = readPlanId(specPath);
      if (existing !== "") {
        id = existing;
        idSource = "existing";
      } else {
        const legacy = legacyPlanId(specPath);
        if (legacy !== "") {
          id = legacy;
          idSource = "legacy";
        } else {
          id = null;
          idSource = "assigned";
        }
      }
    } catch (error) {
      ctx.errors.push(`Invalid spec front matter at ${oldPath}/spec.md: ${String(error)}`);
    }
    if (id !== null) ctx.ids.set(id, [...(ctx.ids.get(id) ?? []), oldPath]);
  }
  const tracked =
    ctx.tracked === null
      ? null
      : [...ctx.tracked].some((file: string): boolean => file.startsWith(`${oldPath}/`));
  ctx.plans.push({
    domain,
    name,
    oldLifecycle,
    newLifecycle: lifecycleMap[oldLifecycle],
    oldPath,
    newPath,
    id,
    idSource,
    hasSpec,
    logOnly,
    privateFiles,
    artifacts,
    noteCount,
    gitTracked: tracked,
  });
};

const scanDomainPlans = (ctx: ScanContext, domain: string, domainAbs: string): void => {
  const plansAbs = path.join(domainAbs, "plans");
  for (const lifecycleEntry of listDir(plansAbs)) {
    const lifecycleRel = relPosix(ctx.root, path.join(plansAbs, lifecycleEntry.name));
    if (!lifecycleEntry.isDirectory()) {
      ctx.preserved.push(lifecycleRel);
      continue;
    }
    if (!legacyLifecycles.includes(lifecycleEntry.name as LegacyLifecycle)) {
      ctx.errors.push(`Unexpected lifecycle directory: ${lifecycleRel}`);
      continue;
    }
    const lifecycleAbs = path.join(plansAbs, lifecycleEntry.name);
    for (const planEntry of listDir(lifecycleAbs)) {
      const planAbs = path.join(lifecycleAbs, planEntry.name);
      if (!planEntry.isDirectory()) {
        ctx.errors.push(`Unexpected file in plans directory: ${relPosix(ctx.root, planAbs)}`);
        continue;
      }
      scanPlan(ctx, domain, lifecycleEntry.name as LegacyLifecycle, planAbs);
    }
  }
};

const domainMeta = (
  domainAbs: string,
  domain: string,
): { readonly name: string; readonly description: string } => {
  const contextPath = path.join(domainAbs, "CONTEXT.md");
  const content =
    lstatOrUndefined(contextPath)?.isFile() === true ? readFileSync(contextPath, "utf8") : "";
  const meta = frontmatter(content);
  const name = typeof meta["name"] === "string" ? meta["name"].trim() : "";
  const description = typeof meta["description"] === "string" ? meta["description"].trim() : "";
  return {
    name: name === "" ? domain : name,
    description: description === "" ? `处理 ${domain} 领域相关问题与文档维护。` : description,
  };
};

const planDomainItem = (
  ctx: ScanContext,
  oldAbs: string,
  newAbs: string,
  newRel: string,
): DomainDocItem => {
  const oldRel = relPosix(ctx.root, oldAbs);
  const oldStat = lstatOrUndefined(oldAbs);
  const newStat = lstatOrUndefined(newAbs);
  if (newStat === undefined)
    return { name: path.basename(oldAbs), oldPath: oldRel, newPath: newRel, action: "move" };
  if (
    oldStat?.isFile() === true &&
    newStat.isFile() &&
    readFileSync(oldAbs, "utf8") === readFileSync(newAbs, "utf8")
  ) {
    return { name: path.basename(oldAbs), oldPath: oldRel, newPath: newRel, action: "identical" };
  }
  ctx.errors.push(`Target already exists with different content: ${newRel}`);
  return { name: path.basename(oldAbs), oldPath: oldRel, newPath: newRel, action: "conflict" };
};

const scanDomain = (ctx: ScanContext, domain: string, domainAbs: string): void => {
  let slug: string;
  try {
    slug = domainSkillSlug(domain);
  } catch {
    ctx.errors.push(`Domain directory is not kebab-case: ${relPosix(ctx.root, domainAbs)}`);
    return;
  }
  const targetRel = domainSkillRelativeDir(slug);
  const targetAbs = domainSkillDir(ctx.root, slug);
  const targetStat = lstatOrUndefined(targetAbs);
  if (targetStat !== undefined && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) {
    ctx.errors.push(`Refusing to write non-directory domain skill: ${targetRel}`);
    return;
  }
  const items: DomainDocItem[] = [];
  for (const entry of listDir(domainAbs)) {
    if (entry.name === "plans") continue;
    const oldAbs = path.join(domainAbs, entry.name);
    items.push(
      planDomainItem(ctx, oldAbs, path.join(targetAbs, entry.name), `${targetRel}/${entry.name}`),
    );
  }
  const skillAbs = path.join(targetAbs, "SKILL.md");
  const skillStat = lstatOrUndefined(skillAbs);
  if (skillStat !== undefined && (skillStat.isSymbolicLink() || !skillStat.isFile())) {
    ctx.errors.push(`Refusing to use domain skill file: ${targetRel}/SKILL.md`);
  }
  const meta = domainMeta(domainAbs, domain);
  ctx.domains.push({
    domain,
    slug,
    oldPath: relPosix(ctx.root, domainAbs),
    newPath: targetRel,
    items,
    skillFile: skillStat === undefined ? "create" : "existing",
    skillName: meta.name,
    skillDescription: meta.description,
    skillAction: "unchanged",
    skillHints: [],
  });
  scanDomainPlans(ctx, domain, domainAbs);
};

const scanGuide = (root: string, domainsAbs: string, errors: string[]): GuidePlan | null => {
  const guideAbs = path.join(domainsAbs, "GUIDE.md");
  const guideStat = lstatOrUndefined(guideAbs);
  if (guideStat === undefined) return null;
  const source = ".agents/domains/GUIDE.md";
  const target = "AGENTS.md";
  if (guideStat.isSymbolicLink() || !guideStat.isFile()) {
    errors.push(`Refusing to migrate non-file GUIDE: ${source}`);
    return { source, target, action: "conflict", reason: "GUIDE.md is not a regular file" };
  }
  const agentsAbs = path.join(root, target);
  const agentsStat = lstatOrUndefined(agentsAbs);
  if (agentsStat !== undefined && (agentsStat.isSymbolicLink() || !agentsStat.isFile())) {
    errors.push(`Refusing to write workspace AGENTS.md: ${agentsAbs}`);
    return { source, target, action: "conflict", reason: "AGENTS.md is not a regular file" };
  }
  const existing = agentsStat === undefined ? null : readFileSync(agentsAbs, "utf8");
  const merge = mergeGuide(existing, readFileSync(guideAbs, "utf8"));
  if (merge.action === "conflict") errors.push(`AGENTS.md: ${merge.reason ?? "conflict"}`);
  return {
    source,
    target,
    action: merge.action,
    ...(merge.reason === undefined ? {} : { reason: merge.reason }),
  };
};

export const buildPathMoves = (root: string, plan: MigrationPlan): PathMove[] => {
  const moves: PathMove[] = [];
  for (const entry of plan.plans) {
    moves.push({
      from: path.join(root, entry.oldPath),
      to: path.join(root, entry.newPath),
    });
  }
  for (const domain of plan.domains) {
    for (const item of domain.items) {
      moves.push({ from: path.join(root, item.oldPath), to: path.join(root, item.newPath) });
    }
  }
  moves.push({
    from: path.join(root, ".agents/domains/GUIDE.md"),
    to: path.join(root, "AGENTS.md"),
  });
  return moves;
};

export const buildLiteralMoves = (
  plan: Pick<MigrationPlan, "plans" | "domains">,
): { readonly from: string; readonly to: string }[] => {
  const moves: { from: string; to: string }[] = [];
  for (const entry of plan.plans) moves.push({ from: entry.oldPath, to: entry.newPath });
  for (const domain of plan.domains) {
    moves.push({ from: domain.oldPath, to: domain.newPath });
    for (const item of domain.items) moves.push({ from: item.oldPath, to: item.newPath });
  }
  moves.push({ from: ".agents/domains/GUIDE.md", to: "AGENTS.md" });
  return moves;
};

const withSkillPreview = (
  root: string,
  domain: DomainMigrationEntry,
  moves: readonly { readonly from: string; readonly to: string }[],
): DomainMigrationEntry => {
  const skillAbs = path.join(root, domain.newPath, "SKILL.md");
  const existing =
    lstatOrUndefined(skillAbs)?.isFile() === true ? readFileSync(skillAbs, "utf8") : undefined;
  const result = refreshDomainSkill({
    slug: domain.slug,
    displayName: domain.skillName,
    description: domain.skillDescription,
    existing,
    moves,
    hasAdr: domain.items.some(
      (item: DomainDocItem): boolean => item.name === "adr" && item.action !== "conflict",
    ),
    hasWorkflows: domain.items.some(
      (item: DomainDocItem): boolean => item.name === "workflows" && item.action !== "conflict",
    ),
  });
  return { ...domain, skillAction: result.action, skillHints: result.hints };
};

const withSkillPreviewAll = (
  root: string,
  domains: readonly DomainMigrationEntry[],
  plans: readonly PlanMigrationEntry[],
): DomainMigrationEntry[] => {
  const moves = buildLiteralMoves({ plans, domains });
  return domains.map((domain: DomainMigrationEntry): DomainMigrationEntry =>
    withSkillPreview(root, domain, moves),
  );
};

const emptyLinks: LinkPlanSummary = { checked: 0, rewrites: 0, broken: 0, newBroken: [] };

const oldContextMapPath = (root: string): string =>
  path.join(path.resolve(root), ".agents/domains/CONTEXT-MAP.md");

const oldDomainOfPath = (oldRel: string): string | null => {
  const match = /^\.agents\/domains\/([^/]+)\/(.+)$/u.exec(oldRel);
  return match?.[1] ?? null;
};

const mapAbsWithMoves = (target: string, moves: readonly PathMove[]): string => {
  const ordered = [...moves].sort((left, right): number => right.from.length - left.from.length);
  for (const move of ordered) {
    if (target === move.from || target.startsWith(`${move.from}${path.sep}`)) {
      return `${move.to}${target.slice(move.from.length)}`;
    }
  }
  return target;
};

const isContextMapTarget = (raw: string): boolean => {
  const parsed = resolveLinkTarget(raw);
  return parsed !== null && path.posix.basename(parsed.path) === "CONTEXT-MAP.md";
};

const oldContextMapLinks = (root: string, file: string, content: string): LinkRewrite[] => {
  if (!content.includes("CONTEXT-MAP")) return [];
  const oldMap = oldContextMapPath(root);
  const probe = rewriteMarkdownLinks(content, {
    file,
    newFile: file,
    moves: [{ from: oldMap, to: `${oldMap}.__probe__` }],
    root: path.resolve(root),
    exists: (target: string): boolean => lstatOrUndefined(target) !== undefined,
  });
  return probe.rewrites.filter((rewrite: LinkRewrite): boolean => {
    const parsed = resolveLinkTarget(rewrite.from);
    if (parsed === null) return false;
    return path.resolve(path.dirname(file), parsed.path) === oldMap;
  });
};

// Rewrite links to the deprecated CONTEXT-MAP to the source doc's own domain CONTEXT.md.
export const computeLinkRewrites = (root: string, plan: MigrationPlan): RewriteReport => {
  const absoluteRoot = path.resolve(root);
  const moves = buildPathMoves(absoluteRoot, plan);
  const report = rewriteWorkspaceLinks(absoluteRoot, moves);
  const oldMap = oldContextMapPath(absoluteRoot);
  const changes = report.changes.filter((change: LinkChange): boolean => change.path !== oldMap);
  const newBroken = report.newBroken.filter((link: BrokenLink): boolean => link.file !== oldMap);
  const broken = report.broken.filter((link: BrokenLink): boolean => link.file !== oldMap);
  const domains = new Map(plan.domains.map((domain) => [domain.domain, domain]));
  for (const file of collectMarkdownFiles(absoluteRoot)) {
    if (file === oldMap) continue;
    const before = readFileSync(file, "utf8");
    const oldLinks = oldContextMapLinks(absoluteRoot, file, before);
    if (oldLinks.length === 0) continue;
    const newFile = mapAbsWithMoves(file, moves);
    const domainName = oldDomainOfPath(relPosix(absoluteRoot, file));
    const domain = domainName === null ? undefined : domains.get(domainName);
    if (domain === undefined) {
      const unwrapped = unwrapMarkdownLinks(before, {
        file,
        root: absoluteRoot,
        targets: [oldMap],
      });
      if (unwrapped.changed) {
        const result = rewriteMarkdownLinks(unwrapped.content, {
          file,
          newFile,
          moves,
          root: absoluteRoot,
          exists: (target: string): boolean => lstatOrUndefined(target) !== undefined,
        });
        const remaining = oldContextMapLinks(absoluteRoot, newFile, result.content);
        if (remaining.length > 0) {
          for (const link of remaining) {
            newBroken.push({
              file: newFile,
              line: link.line,
              target: link.from,
              reason: "missing",
            });
          }
          continue;
        }
        const change: LinkChange = {
          path: file,
          newFile,
          before,
          after: result.content,
          rewrites: result.rewrites,
        };
        const index = changes.findIndex((item: LinkChange): boolean => item.path === file);
        if (index === -1) changes.push(change);
        else changes[index] = change;
        continue;
      }
      for (const link of oldLinks) {
        newBroken.push({ file: newFile, line: link.line, target: link.from, reason: "missing" });
      }
      continue;
    }
    const contextAbs = path.join(absoluteRoot, `.agents/skills/domain-${domain.slug}/CONTEXT.md`);
    // A domain CONTEXT.md linking the old map points at its own domain skill instead of itself.
    const selfLink = newFile === contextAbs;
    const targetAbs = selfLink
      ? path.join(absoluteRoot, `.agents/skills/domain-${domain.slug}/SKILL.md`)
      : contextAbs;
    const relabeled = relabelMarkdownLinks(before, {
      file,
      root: absoluteRoot,
      targets: [oldMap],
      from: "CONTEXT-MAP.md",
      to: selfLink ? "SKILL.md" : "CONTEXT.md",
    });
    const result = rewriteMarkdownLinks(relabeled.content, {
      file,
      newFile,
      moves: [...moves, { from: oldMap, to: targetAbs }],
      root: absoluteRoot,
      exists: (target: string): boolean => lstatOrUndefined(target) !== undefined,
    });
    const remaining = oldContextMapLinks(absoluteRoot, newFile, result.content);
    if (remaining.length > 0) {
      for (const link of remaining) {
        newBroken.push({ file: newFile, line: link.line, target: link.from, reason: "missing" });
      }
      continue;
    }
    if (result.changed || relabeled.changed) {
      const change: LinkChange = {
        path: file,
        newFile,
        before,
        after: result.content,
        rewrites: result.rewrites,
      };
      const index = changes.findIndex((item: LinkChange): boolean => item.path === file);
      if (index === -1) changes.push(change);
      else changes[index] = change;
    }
    for (let index = newBroken.length - 1; index >= 0; index -= 1) {
      const link = newBroken[index];
      if (link !== undefined && link.file === newFile && isContextMapTarget(link.target)) {
        newBroken.splice(index, 1);
      }
    }
  }
  return { changes, checked: report.checked, broken, newBroken };
};

const planLinks = (root: string, plan: MigrationPlan, errors: string[]): LinkPlanSummary => {
  const report = computeLinkRewrites(root, plan);
  const newBroken = report.newBroken.map(
    (item): string => `${item.file}:${item.line} -> ${item.target} (${item.reason})`,
  );
  for (const item of newBroken) errors.push(`New broken link after migration: ${item}`);
  return {
    checked: report.checked,
    rewrites: report.changes.reduce(
      (total: number, change): number => total + change.rewrites.length,
      0,
    ),
    broken: report.broken.length,
    newBroken,
  };
};

const stateSummary = (options: MigrationOptions): StatePlanSummary => ({
  bindingsFile: options.bindingsFile ?? null,
  dreamFile: options.dreamFile ?? null,
  bindingsPresent:
    options.bindingsFile !== undefined && lstatOrUndefined(options.bindingsFile) !== undefined,
  dreamPresent:
    options.dreamFile !== undefined && lstatOrUndefined(options.dreamFile) !== undefined,
});

const buildSummary = (
  plans: readonly PlanMigrationEntry[],
  domains: readonly DomainMigrationEntry[],
): MigrationSummary => ({
  completePlans: plans.filter((plan: PlanMigrationEntry): boolean => plan.hasSpec).length,
  logOnlyPlans: plans.filter((plan: PlanMigrationEntry): boolean => plan.logOnly).length,
  active: plans.filter(
    (plan: PlanMigrationEntry): boolean => plan.hasSpec && plan.newLifecycle === "active",
  ).length,
  reference: plans.filter(
    (plan: PlanMigrationEntry): boolean => plan.hasSpec && plan.newLifecycle === "reference",
  ).length,
  backup: plans.filter(
    (plan: PlanMigrationEntry): boolean => plan.hasSpec && plan.newLifecycle === "backup",
  ).length,
  domains: domains.length,
});

const emptySummary: MigrationSummary = {
  completePlans: 0,
  logOnlyPlans: 0,
  active: 0,
  reference: 0,
  backup: 0,
  domains: 0,
};

const newLayoutHasContent = (plansRoot: string): boolean => {
  for (const entry of listDir(plansRoot)) {
    if (!entry.isDirectory()) return true;
    if (!legacyLifecycles.includes(entry.name as LegacyLifecycle) && entry.name !== "backup") {
      return true;
    }
    if (listDir(path.join(plansRoot, entry.name)).length > 0) return true;
  }
  return false;
};

const blocked = (
  root: string,
  errors: readonly string[],
  state: StatePlanSummary,
): MigrationPlan => ({
  root,
  status: "blocked",
  errors,
  warnings: [],
  plans: [],
  domains: [],
  guide: null,
  preserved: [],
  links: emptyLinks,
  state,
  summary: emptySummary,
});

export const planMigration = (root: string, options: MigrationOptions = {}): MigrationPlan => {
  const resolvedRoot = path.resolve(root);
  const state = stateSummary(options);
  const pending = pendingApplyingRecord(resolvedRoot);
  if (pending !== undefined) {
    return blocked(
      resolvedRoot,
      [
        `Incomplete migration record ${pending.recordId}; run nnf migrate --rollback --record ${pending.recordId}`,
      ],
      state,
    );
  }
  const agentsAbs = path.join(resolvedRoot, ".agents");
  const domainsAbs = path.join(agentsAbs, "domains");
  const plansRoot = path.join(agentsAbs, "plans");
  const domainsStat = lstatOrUndefined(domainsAbs);
  if (domainsStat === undefined) {
    if (lstatOrUndefined(plansRoot)?.isDirectory() === true && newLayoutHasContent(plansRoot)) {
      return {
        root: resolvedRoot,
        status: "already-migrated",
        errors: [],
        warnings: [],
        plans: [],
        domains: [],
        guide: null,
        preserved: [],
        links: emptyLinks,
        state,
        summary: emptySummary,
      };
    }
    return blocked(
      resolvedRoot,
      [`Legacy domains directory not found and no migrated plans: ${domainsAbs}`],
      state,
    );
  }
  if (domainsStat.isSymbolicLink() || !domainsStat.isDirectory()) {
    return blocked(resolvedRoot, [`Refusing to migrate non-directory: ${domainsAbs}`], state);
  }
  const plansRootStat = lstatOrUndefined(plansRoot);
  if (plansRootStat !== undefined) {
    if (plansRootStat.isSymbolicLink() || !plansRootStat.isDirectory()) {
      return blocked(resolvedRoot, [`Refusing to use plans path: ${plansRoot}`], state);
    }
    if (newLayoutHasContent(plansRoot)) {
      return blocked(resolvedRoot, ["New plan layout .agents/plans already has content"], state);
    }
  }
  const errors: string[] = [];
  const warnings: string[] = [];
  if (lstatOrUndefined(path.join(agentsAbs, "nano-flow", "workspace.json")) !== undefined) {
    warnings.push(
      "Legacy .agents/nano-flow/workspace.json is preserved; verify it is obsolete after migration",
    );
  }
  const preserved: string[] = [];
  const symlinks: string[] = [];
  collectSymlinks(domainsAbs, ".agents/domains", symlinks);
  for (const link of symlinks) errors.push(`Symlink is not supported in migration source: ${link}`);
  const ctx: ScanContext = {
    root: resolvedRoot,
    errors,
    warnings,
    preserved,
    tracked: gitTrackedFiles(resolvedRoot),
    plans: [],
    domains: [],
    newPaths: new Map(),
    ids: new Map(),
  };
  for (const entry of listDir(domainsAbs)) {
    const entryAbs = path.join(domainsAbs, entry.name);
    if (entry.name === "GUIDE.md") continue;
    // Old CONTEXT-MAP.md is a deprecated generated artifact: leave it in the private backup for rollback.
    if (entry.name === "CONTEXT-MAP.md") continue;
    if (!entry.isDirectory()) {
      preserved.push(relPosix(resolvedRoot, entryAbs));
      continue;
    }
    scanDomain(ctx, entry.name, entryAbs);
  }
  const guide = scanGuide(resolvedRoot, domainsAbs, errors);
  for (const [id, paths] of ctx.ids) {
    if (paths.length > 1) errors.push(`Duplicate plan id ${id}: ${paths.join(", ")}`);
  }
  const preview = withSkillPreviewAll(resolvedRoot, ctx.domains, ctx.plans);
  const summary = buildSummary(ctx.plans, preview);
  const base: MigrationPlan = {
    root: resolvedRoot,
    status: errors.length > 0 ? "blocked" : "ready",
    errors,
    warnings,
    plans: ctx.plans,
    domains: preview,
    guide,
    preserved,
    links: emptyLinks,
    state,
    summary,
  };
  const links = planLinks(resolvedRoot, base, errors);
  return { ...base, links, status: errors.length > 0 ? "blocked" : "ready" };
};
