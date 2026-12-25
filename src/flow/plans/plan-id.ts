import path from "node:path";
import { listPlans, readPlanId } from "../workspace";

export interface DuplicatePlanId {
  readonly id: string;
  readonly planPaths: readonly string[];
}

const relativePosix = (root: string, target: string): string =>
  path.relative(path.resolve(root), path.resolve(target)).split(path.sep).join("/");

export const findDuplicatePlanIds = (root: string): DuplicatePlanId[] => {
  const byId = new Map<string, string[]>();
  for (const plan of listPlans(root)) {
    const id = readPlanId(path.join(plan.dir, "spec.md"));
    if (id === "") continue;
    const paths = byId.get(id) ?? [];
    paths.push(relativePosix(root, plan.dir));
    byId.set(id, paths);
  }
  return [...byId.entries()]
    .filter(([, paths]: [string, string[]]): boolean => paths.length > 1)
    .map(([id, paths]: [string, string[]]): DuplicatePlanId => ({
      id,
      planPaths: paths.sort(),
    }))
    .sort((left: DuplicatePlanId, right: DuplicatePlanId): number =>
      left.id.localeCompare(right.id),
    );
};

export const assertUniquePlanIds = (root: string): void => {
  const duplicates = findDuplicatePlanIds(root);
  if (duplicates.length === 0) return;
  const detail = duplicates
    .map((item: DuplicatePlanId): string => `${item.id} (${item.planPaths.join(", ")})`)
    .join("; ");
  throw new Error(`Duplicate plan ids: ${detail}`);
};
