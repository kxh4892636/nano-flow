import type { JsonValue } from "../../cli/types";
import { MigrationConflictError, MigrationCrashError } from "./errors";
import { executeMigration, previewRollback, rollbackMigration } from "./execute";
import { planMigration } from "./inventory";
import type { MigrationPlan } from "./types";

export const planToJson = (plan: MigrationPlan): JsonValue => ({
  success: true,
  status: plan.status,
  root: plan.root,
  summary: {
    completePlans: plan.summary.completePlans,
    logOnlyPlans: plan.summary.logOnlyPlans,
    active: plan.summary.active,
    reference: plan.summary.reference,
    backup: plan.summary.backup,
    domains: plan.summary.domains,
  },
  errors: plan.errors,
  warnings: plan.warnings,
  plans: plan.plans.map((entry): JsonValue => ({
    domain: entry.domain,
    name: entry.name,
    oldLifecycle: entry.oldLifecycle,
    newLifecycle: entry.newLifecycle,
    oldPath: entry.oldPath,
    newPath: entry.newPath,
    id: entry.id,
    idSource: entry.idSource,
    hasSpec: entry.hasSpec,
    logOnly: entry.logOnly,
    privateFiles: entry.privateFiles,
    artifacts: entry.artifacts,
    noteCount: entry.noteCount,
    gitTracked: entry.gitTracked,
  })),
  domains: plan.domains.map((domain): JsonValue => ({
    domain: domain.domain,
    slug: domain.slug,
    oldPath: domain.oldPath,
    newPath: domain.newPath,
    skillFile: domain.skillFile,
    skillAction: domain.skillAction,
    skillHints: domain.skillHints,
    items: domain.items.map((item): JsonValue => ({
      name: item.name,
      oldPath: item.oldPath,
      newPath: item.newPath,
      action: item.action,
    })),
  })),
  guide:
    plan.guide === null
      ? null
      : {
          source: plan.guide.source,
          target: plan.guide.target,
          action: plan.guide.action,
          ...(plan.guide.reason === undefined ? {} : { reason: plan.guide.reason }),
        },
  preserved: plan.preserved,
  links: {
    checked: plan.links.checked,
    rewrites: plan.links.rewrites,
    broken: plan.links.broken,
    newBroken: plan.links.newBroken,
  },
  state: {
    bindingsFile: plan.state.bindingsFile,
    dreamFile: plan.state.dreamFile,
    bindingsPresent: plan.state.bindingsPresent,
    dreamPresent: plan.state.dreamPresent,
  },
});

export {
  MigrationConflictError,
  MigrationCrashError,
  executeMigration,
  planMigration,
  previewRollback,
  rollbackMigration,
};
export type { MigrationCrashStep } from "./errors";
export type {
  DomainDocItem,
  DomainMigrationEntry,
  GuidePlan,
  LegacyLifecycle,
  MigrationOptions,
  MigrationPlan,
  MigrationSummary,
  PlanMigrationEntry,
} from "./types";
