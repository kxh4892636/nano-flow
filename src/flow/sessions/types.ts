import type { Lifecycle } from "../workspace";

export const BINDINGS_SCHEMA_VERSION = 1 as const;
export const BINDINGS_RELATIVE_PATH = ".agents/.local/bindings.json";
export const PLAN_LOG_NAME = "log.md";

export interface BindingSegment {
  readonly segmentId: string;
  readonly agent: string;
  readonly sessionId: string;
  readonly planId: string;
  readonly planName: string;
  readonly lifecycle: Lifecycle;
  readonly logPath: string;
  readonly boundAt: string;
  readonly endedAt?: string;
}

export interface BindingState {
  readonly schemaVersion: typeof BINDINGS_SCHEMA_VERSION;
  readonly segments: readonly BindingSegment[];
}

export interface BindSessionInput {
  readonly agent: string;
  readonly session: string;
  readonly logPath: string;
  readonly cwd?: string;
}

export type BindAction = "bind" | "switch" | "replace-log" | "noop";

export interface PlanSummary {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly lifecycle: Lifecycle;
}

export interface BindPreview {
  readonly action: BindAction;
  readonly changed: boolean;
  readonly plan: PlanSummary;
  readonly session: { readonly agent: string; readonly sessionId: string };
  readonly logPath: string;
  readonly logFile: string;
  readonly previous: { readonly segmentId: string; readonly planId: string } | null;
  readonly closed: { readonly segmentId: string; readonly planId: string } | null;
}

export interface BindResult {
  readonly bound: true;
  readonly changed: boolean;
  readonly action: BindAction;
  readonly plan: PlanSummary;
  readonly session: { readonly agent: string; readonly sessionId: string };
  readonly log: { readonly path: string; readonly created: boolean };
  readonly previous: { readonly segmentId: string; readonly planId: string } | null;
  readonly binding: BindingSegment;
  readonly warnings: readonly string[];
}

export type BoundSource = "binding" | "legacy";

export interface LegacyBoundRecord {
  readonly origin: "legacy";
  readonly host: "dsh";
  readonly sessionId: string;
  readonly planId: string;
  readonly legacyPlanPath: string;
  readonly cwd: string;
  readonly boundAt: string;
  readonly source: string;
  readonly importedAt: string;
}

export interface BoundResult {
  readonly bound: boolean;
  readonly source: BoundSource | null;
  readonly needsBind: boolean;
  readonly workspace: string;
  readonly session: { readonly agent: string; readonly sessionId: string };
  readonly plan: PlanSummary | null;
  readonly binding: BindingSegment | null;
  readonly legacy: LegacyBoundRecord | null;
  readonly warnings: readonly string[];
}

export interface LegacyBindingEntry {
  readonly sessionId: string;
  readonly planPath: string;
  readonly cwd?: string;
  readonly boundAt: string;
  readonly agent?: string;
  readonly logPath?: string;
  readonly planId?: string;
}

export interface LegacyImportSkip {
  readonly sessionId: string;
  readonly planPath: string;
  readonly reason: string;
}

export interface LegacyImportResult {
  readonly imported: readonly BindingSegment[];
  readonly skipped: readonly LegacyImportSkip[];
  readonly logFiles: readonly string[];
}

export type LogPathKind = "file" | "missing" | "not-file" | "unreadable" | "error";

export interface LogPathStatus {
  readonly available: boolean;
  readonly kind: LogPathKind;
  readonly path: string;
  readonly reason?: string;
}

export interface PlanLogRead {
  readonly path: string;
  readonly exists: boolean;
  readonly content: string | null;
  readonly segments: readonly BindingSegment[];
}

export interface PlanLogWrite {
  readonly path: string;
  readonly created: boolean;
  readonly changed: boolean;
  readonly segments: readonly BindingSegment[];
}
