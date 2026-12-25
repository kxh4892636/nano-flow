import type { Lifecycle } from "../workspace";
import type { MigrationCrashStep } from "./errors";
import type { SkillRefreshAction } from "./skill-refresh";

export type LegacyLifecycle = "active" | "reference" | "archived";

export interface PlanMigrationEntry {
  readonly domain: string;
  readonly name: string;
  readonly oldLifecycle: LegacyLifecycle;
  readonly newLifecycle: Lifecycle;
  readonly oldPath: string;
  readonly newPath: string;
  readonly id: string | null;
  readonly idSource: "existing" | "legacy" | "assigned" | "none";
  readonly hasSpec: boolean;
  readonly logOnly: boolean;
  readonly privateFiles: readonly string[];
  readonly artifacts: boolean;
  readonly noteCount: number;
  readonly gitTracked: boolean | null;
}

export interface DomainDocItem {
  readonly name: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly action: "move" | "identical" | "conflict";
}

export interface DomainMigrationEntry {
  readonly domain: string;
  readonly slug: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly items: readonly DomainDocItem[];
  readonly skillFile: "existing" | "create";
  readonly skillName: string;
  readonly skillDescription: string;
  readonly skillAction: SkillRefreshAction;
  readonly skillHints: readonly string[];
}

export interface GuidePlan {
  readonly source: string;
  readonly target: string;
  readonly action: "create" | "append" | "append-block" | "none" | "conflict";
  readonly reason?: string;
}

export interface LinkPlanSummary {
  readonly checked: number;
  readonly rewrites: number;
  readonly broken: number;
  readonly newBroken: readonly string[];
}

export interface StatePlanSummary {
  readonly bindingsFile: string | null;
  readonly dreamFile: string | null;
  readonly bindingsPresent: boolean;
  readonly dreamPresent: boolean;
}

export interface MigrationSummary {
  readonly completePlans: number;
  readonly logOnlyPlans: number;
  readonly active: number;
  readonly reference: number;
  readonly backup: number;
  readonly domains: number;
}

export interface MigrationOptions {
  readonly bindingsFile?: string;
  readonly dreamFile?: string;
  readonly crashAfter?: MigrationCrashStep;
}

export interface MigrationPlan {
  readonly root: string;
  readonly status: "ready" | "already-migrated" | "blocked";
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly plans: readonly PlanMigrationEntry[];
  readonly domains: readonly DomainMigrationEntry[];
  readonly guide: GuidePlan | null;
  readonly preserved: readonly string[];
  readonly links: LinkPlanSummary;
  readonly state: StatePlanSummary;
  readonly summary: MigrationSummary;
}
