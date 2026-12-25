export type MigrationCrashStep =
  | "workspace"
  | "backup"
  | "moves"
  | "links"
  | "skills"
  | "ids"
  | "guide"
  | "check"
  | "legacy-state";

export class MigrationCrashError extends Error {
  readonly step: MigrationCrashStep;

  constructor(step: MigrationCrashStep) {
    super(`Injected migration crash after ${step}`);
    this.name = "MigrationCrashError";
    this.step = step;
  }
}

export class MigrationConflictError extends Error {
  constructor(message: string) {
    super(message.startsWith("Rollback conflict: ") ? message : `Rollback conflict: ${message}`);
    this.name = "MigrationConflictError";
  }
}
