import type { PlanRef } from "../workspace";

export interface LegacyBindingRecord {
  readonly sessionId: string;
  readonly planPath: string;
  readonly cwd: string;
  readonly boundAt: string;
}

export interface LegacyBindingsRead {
  readonly file: string;
  readonly exists: boolean;
  readonly records: readonly LegacyBindingRecord[];
  readonly skipped: number;
  readonly warnings: readonly string[];
}

export interface LegacyDreamSession {
  readonly sessionId: string;
  readonly lastTurn: number;
  readonly updatedAt?: string;
}

export interface LegacyDreamPlan {
  readonly planPath: string;
  readonly sessions: readonly LegacyDreamSession[];
}

export interface LegacyDreamRead {
  readonly file: string;
  readonly exists: boolean;
  readonly version: number | null;
  readonly supported: boolean;
  readonly plans: readonly LegacyDreamPlan[];
  readonly ignoredLogHints: number;
  readonly skipped: number;
  readonly warnings: readonly string[];
}

export interface LegacyPlanMapping {
  readonly legacyPlanPath: string;
  readonly status: "mapped" | "unmapped";
  readonly reason?: string;
  readonly planId?: string;
  readonly planName?: string;
  readonly lifecycle?: string;
  readonly plan?: PlanRef;
}

export interface LegacyStateBinding {
  readonly origin: "legacy";
  readonly host: "dsh";
  readonly sessionId: string;
  readonly planId: string | null;
  readonly legacyPlanPath: string;
  readonly cwd: string;
  readonly boundAt: string;
  readonly source: string;
  readonly importedAt: string;
}

export interface LegacyStateFile {
  readonly schemaVersion: 1;
  readonly bindings: readonly LegacyStateBinding[];
  readonly updatedAt: string;
}

export type LegacyImportAction = "add" | "update" | "unchanged" | "skip";

export interface LegacyBindingPreviewItem {
  readonly sessionId: string;
  readonly legacyPlanPath: string;
  readonly cwd: string;
  readonly boundAt: string;
  readonly planId: string | null;
  readonly planName: string | null;
  readonly lifecycle: string | null;
  readonly action: LegacyImportAction;
  readonly reason?: string;
  readonly record?: LegacyStateBinding;
}

export interface LegacyDreamPreviewItem {
  readonly originalPlanPath: string;
  readonly planId: string | null;
  readonly planName: string | null;
  readonly lifecycle: string | null;
  readonly sessionId: string;
  readonly lastTurn: number;
  readonly updatedAt: string | null;
  readonly action: LegacyImportAction;
  readonly reason?: string;
}

export interface LegacyImportCounts {
  readonly add: number;
  readonly update: number;
  readonly unchanged: number;
  readonly skip: number;
}

export interface LegacyImportSources {
  readonly bindingsFile: string | null;
  readonly dreamFile: string | null;
}

export interface LegacyImportPreview {
  readonly root: string;
  readonly importId: string;
  readonly now: string;
  readonly sources: LegacyImportSources;
  readonly bindings: readonly LegacyBindingPreviewItem[];
  readonly dream: readonly LegacyDreamPreviewItem[];
  readonly warnings: readonly string[];
  readonly counts: LegacyImportCounts;
  readonly changed: boolean;
  readonly stateFile: string;
  readonly dreamStateFile: string;
}

export interface LegacyImportOptions {
  readonly root: string;
  readonly bindingsFile?: string;
  readonly dreamFile?: string;
  readonly planIdByOldPath?: Readonly<Record<string, string>>;
  readonly importId?: string;
  readonly now?: string;
}

export interface LegacyImportResult extends LegacyImportPreview {
  readonly backupFile: string | null;
  readonly written: boolean;
  readonly legacyStateWritten: boolean;
  readonly dreamStateWritten: boolean;
  readonly state: LegacyStateFile;
}

export interface LegacyRollbackOptions {
  readonly root: string;
  readonly importId: string;
  readonly now?: string;
}

export interface LegacyRollbackResult {
  readonly importId: string;
  readonly restored: boolean;
  readonly alreadyRolledBack: boolean;
  readonly backupFile: string;
  readonly state: LegacyStateFile | null;
}

export interface LegacyBackupFile {
  readonly schemaVersion: 1;
  readonly importId: string;
  readonly createdAt: string;
  readonly before: {
    readonly legacyState: LegacyStateFile | null;
    readonly dreamState: Record<string, unknown> | null;
  };
  readonly afterHash: {
    readonly legacyState: string | null;
    readonly dreamState: string | null;
  };
  readonly written: {
    readonly legacyState: boolean;
    readonly dreamState: boolean;
  };
  readonly status: "applied" | "rolled-back";
  readonly rolledBackAt?: string;
}

export interface LegacyHighWater {
  readonly originalPlanPath: string;
  readonly planId: string | null;
  readonly host: "dsh";
  readonly sessionId: string;
  readonly lastTurn: number;
  readonly updatedAt: string | null;
}

export interface LegacyDreamSessionState {
  readonly lastTurn: number;
  readonly updatedAt?: string;
}

export interface LegacyDreamEntry {
  readonly originalPlanPath: string;
  readonly planId: string | null;
  readonly planName: string | null;
  readonly lifecycle: string | null;
  readonly sessions: Readonly<Record<string, LegacyDreamSessionState>>;
}

export interface LegacyDreamSection {
  readonly sourceFile: string;
  readonly importedAt: string;
  readonly entries: readonly LegacyDreamEntry[];
}
