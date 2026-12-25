import type { Lifecycle } from "../workspace";

export const DREAM_STATE_VERSION = 1 as const;
export const DREAM_STATE_RELATIVE_PATH = ".agents/.local/dream.json";

export type DreamSessionProgress = {
  readonly token: string;
  readonly records: number;
  readonly bytes?: number;
  readonly seq?: number;
  readonly updatedAt: string;
};

export type DreamDocumentProgress = {
  readonly token: string;
  readonly fingerprint: string;
  readonly updatedAt: string;
};

export type DreamPlanState = {
  readonly documents?: DreamDocumentProgress;
  readonly sessions?: Readonly<
    Record<string, Readonly<Record<string, Readonly<Record<string, DreamSessionProgress>>>>>
  >;
};

export type DreamState = {
  readonly version: typeof DREAM_STATE_VERSION;
  readonly plans: Readonly<Record<string, DreamPlanState>>;
  readonly extras: Readonly<Record<string, unknown>>;
};

export type DreamSourceFormat = "jsonl" | "zstd-jsonl" | "unknown";

export type DreamSourceStatus =
  | "ready"
  | "missing"
  | "unreadable"
  | "unsupported"
  | "unavailable"
  | "untrusted";

export type DreamBoundary = {
  readonly token: string;
  readonly position: {
    readonly records?: number;
    readonly bytes?: number;
    readonly seq?: number;
  };
  readonly timestamp?: string;
};

export type DreamSessionReport = {
  readonly agent: string;
  readonly sessionId: string;
  readonly segmentId: string;
  readonly planId: string;
  readonly logPath: string;
  readonly boundAt: string;
  readonly endedAt: string | null;
  readonly status: DreamSourceStatus;
  readonly format: DreamSourceFormat;
  readonly reason?: string;
  readonly progress: {
    readonly token: string;
    readonly updatedAt: string;
    readonly valid: boolean;
    readonly reason?: string;
  } | null;
  readonly boundaries: readonly DreamBoundary[];
  readonly pendingCount: number;
  readonly remainingCount: number;
  readonly warnings: readonly string[];
};

export type DreamDocumentReport = {
  readonly token: string;
  readonly fingerprint: string;
  readonly spec: { readonly status: string | null; readonly modifiedAt: string | null };
  readonly notes: { readonly total: number; readonly completed: number };
  readonly progress: { readonly token: string; readonly updatedAt: string } | null;
  readonly changed: boolean;
};

export type DreamPlanReport = {
  readonly plan: {
    readonly id: string;
    readonly name: string;
    readonly lifecycle: Lifecycle;
    readonly dir: string;
  };
  readonly documents: DreamDocumentReport;
  readonly sessions: readonly DreamSessionReport[];
  readonly warnings: readonly string[];
};

export type DreamDomainReport = {
  readonly domain: string;
  readonly dir: string;
  readonly skillModifiedAt: string | null;
  readonly contextModifiedAt: string | null;
  readonly adr: {
    readonly count: number;
    readonly maxNumber: number | null;
    readonly hasIndex: boolean;
  };
  readonly questions: {
    readonly count: number;
    readonly maxNumber: number | null;
    readonly hasIndex: boolean;
  };
  readonly workflows: {
    readonly count: number;
    readonly maxNumber: number | null;
    readonly hasIndex: boolean;
  };
};

export type DreamScanResult = {
  readonly workspace: string;
  readonly statePath: string;
  readonly plans: readonly DreamPlanReport[];
  readonly domains: readonly DreamDomainReport[];
  readonly agentsModifiedAt: string | null;
  readonly warnings: readonly string[];
};

export type DreamMarkRequest = {
  readonly plan: string;
  readonly document?: string;
  readonly readSession?: string;
  readonly agent?: string;
  readonly session?: string;
  readonly segment?: string;
  readonly boundary?: string;
  readonly workspace?: string;
};

export type DreamMarkResult = {
  readonly success: true;
  readonly workspace: string;
  readonly statePath: string;
  readonly plan: {
    readonly id: string;
    readonly name: string;
    readonly lifecycle: Lifecycle;
    readonly dir: string;
  };
  readonly kind: "document" | "session";
  readonly changed: boolean;
  readonly token: string;
  readonly progress: DreamSessionProgress | DreamDocumentProgress;
  readonly warnings: readonly string[];
};
