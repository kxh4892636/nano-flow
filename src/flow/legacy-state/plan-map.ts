import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { listPlans, type PlanRef } from "../workspace";
import type { LegacyPlanMapping } from "./types";
import { workspacePathVariants } from "./workspace-match";

const OLD_PLAN = /^\.agents\/domains\/([^/]+)\/plans\/(active|reference|archived)\/([^/]+)$/u;
const NEW_PLAN = /^\.agents\/plans\/(active|reference|backup)\/([^/]+)$/u;
const LEGACY_LOG_ONLY = ".agents/.local/legacy-log-only/";
const LIFECYCLE: Readonly<Record<string, string>> = {
  active: "active",
  reference: "reference",
  archived: "backup",
  backup: "backup",
};

const slash = (value: string): string =>
  value.replaceAll("\\", "/").replace(/\/+$/u, "").replace(/^\.\//u, "");

const insideRoot = (root: string, target: string): string | null => {
  const roots = new Set([resolve(root), ...workspacePathVariants(root)]);
  const targets = new Set([resolve(target), ...workspacePathVariants(target)]);
  for (const rootPath of roots)
    for (const targetPath of targets) {
      const rel = slash(relative(rootPath, targetPath));
      if (rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
    }
  return null;
};

const locate = (root: string, planPath: string, cwd?: string): string | null => {
  const cleaned = slash(planPath.trim());
  if (!cleaned) return null;
  if (isAbsolute(cleaned) || /^[A-Za-z]:\//u.test(cleaned)) return insideRoot(root, cleaned);
  if (cleaned.startsWith(".agents/")) return cleaned;
  if (cwd && isAbsolute(cwd)) return insideRoot(root, resolve(cwd, cleaned));
  return cleaned;
};

interface ParsedPlanPath {
  readonly domain?: string;
  readonly oldLifecycle?: string;
  readonly name: string;
  readonly lifecycle: string;
}

const parsePlanPath = (rel: string): ParsedPlanPath | null => {
  const old = OLD_PLAN.exec(rel);
  if (old?.[1] && old[2] && old[3])
    return {
      domain: old[1],
      oldLifecycle: old[2],
      name: old[3],
      lifecycle: LIFECYCLE[old[2]] ?? old[2],
    };
  const next = NEW_PLAN.exec(rel);
  if (next?.[1] && next[2]) return { name: next[2], lifecycle: LIFECYCLE[next[1]] ?? next[1] };
  return null;
};

export const createLegacyPlanMapper = (
  root: string,
  planIdByOldPath?: Readonly<Record<string, string>>,
): ((legacyPlanPath: string, cwd?: string) => LegacyPlanMapping) => {
  let cached: readonly PlanRef[] | null = null;
  const plans = (): readonly PlanRef[] => (cached ??= listPlans(root));
  const explicit = new Map<string, string>();
  const explicitByDomainName = new Map<
    string,
    { readonly oldPath: string; readonly planId: string }[]
  >();
  for (const [oldPath, planId] of Object.entries(planIdByOldPath ?? {})) {
    const key = slash(oldPath.trim());
    const value = planId.trim();
    if (!key || !value) continue;
    explicit.set(key, value);
    const parsed = parsePlanPath(key);
    if (parsed?.domain === undefined) continue;
    const bucketKey = `${parsed.domain}\u0000${parsed.name}`;
    const bucket = explicitByDomainName.get(bucketKey) ?? [];
    bucket.push({ oldPath: key, planId: value });
    explicitByDomainName.set(bucketKey, bucket);
  }
  const mappedTo = (legacyPlanPath: string, plan: PlanRef): LegacyPlanMapping => ({
    legacyPlanPath,
    status: "mapped",
    planId: plan.id,
    planName: plan.name,
    lifecycle: plan.lifecycle,
    plan,
  });
  return (legacyPlanPath: string, cwd?: string): LegacyPlanMapping => {
    const rel = locate(root, legacyPlanPath, cwd);
    if (rel === null) return { legacyPlanPath, status: "unmapped", reason: "outside-workspace" };
    const parsed = parsePlanPath(rel);
    const mappedId = explicit.get(rel);
    if (mappedId !== undefined) {
      const matched = plans().find((plan: PlanRef): boolean => plan.id === mappedId);
      return {
        legacyPlanPath,
        status: "mapped",
        planId: mappedId,
        planName: matched?.name ?? parsed?.name ?? rel.split("/").at(-1) ?? rel,
        lifecycle: matched?.lifecycle ?? parsed?.lifecycle ?? "",
        ...(matched && { plan: matched }),
      };
    }
    if (!parsed) return { legacyPlanPath, status: "unmapped", reason: "unrecognized-legacy-path" };
    if (parsed.domain !== undefined && parsed.oldLifecycle !== undefined) {
      const logOnly = join(
        resolve(root),
        LEGACY_LOG_ONLY,
        parsed.domain,
        "plans",
        parsed.oldLifecycle,
        parsed.name,
      );
      if (existsSync(logOnly))
        return { legacyPlanPath, status: "unmapped", reason: "log-only-plan" };
      const candidates = explicitByDomainName.get(`${parsed.domain}\u0000${parsed.name}`) ?? [];
      const ids = new Set(candidates.map((candidate): string => candidate.planId));
      if (ids.size > 1)
        return { legacyPlanPath, status: "unmapped", reason: "ambiguous-migration-move" };
      const candidate = candidates[0];
      if (candidate !== undefined) {
        const target = plans().find((plan: PlanRef): boolean => plan.id === candidate.planId);
        if (target && target.name === parsed.name && target.id.trim())
          return mappedTo(legacyPlanPath, target);
        return {
          legacyPlanPath,
          status: "unmapped",
          reason: target ? "missing-plan-id" : "plan-not-found",
        };
      }
    }
    const matches = plans().filter(
      (plan: PlanRef): boolean => plan.name === parsed.name && plan.lifecycle === parsed.lifecycle,
    );
    if (matches.length === 0)
      return { legacyPlanPath, status: "unmapped", reason: "plan-not-found" };
    const plan = matches[0];
    if (!plan || !plan.id.trim())
      return { legacyPlanPath, status: "unmapped", reason: "missing-plan-id" };
    return mappedTo(legacyPlanPath, plan);
  };
};

export const mapLegacyPlanPath = (
  root: string,
  legacyPlanPath: string,
  cwd?: string,
  planIdByOldPath?: Readonly<Record<string, string>>,
): LegacyPlanMapping => createLegacyPlanMapper(root, planIdByOldPath)(legacyPlanPath, cwd);
