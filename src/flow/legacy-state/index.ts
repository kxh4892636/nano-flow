export { LegacyStateError } from "./errors";
export { readLegacyBindings, readLegacyDreamState } from "./read";
export { createLegacyPlanMapper, mapLegacyPlanPath } from "./plan-map";
export { isSameWorkspace, workspacePathVariants } from "./workspace-match";
export { legacyBackupDir, legacyStatePath, readLegacyState } from "./state-file";
export { dreamStatePath, readDreamLegacyEntries, readLegacyHighWater } from "./dream-state";
export { previewLegacyImport } from "./preview";
export { importLegacyState, rollbackLegacyImport } from "./import";
export type {
  LegacyBackupFile,
  LegacyBindingPreviewItem,
  LegacyBindingRecord,
  LegacyBindingsRead,
  LegacyDreamEntry,
  LegacyDreamPlan,
  LegacyDreamPreviewItem,
  LegacyDreamRead,
  LegacyDreamSection,
  LegacyDreamSession,
  LegacyDreamSessionState,
  LegacyHighWater,
  LegacyImportAction,
  LegacyImportCounts,
  LegacyImportOptions,
  LegacyImportPreview,
  LegacyImportResult,
  LegacyImportSources,
  LegacyPlanMapping,
  LegacyRollbackOptions,
  LegacyRollbackResult,
  LegacyStateBinding,
  LegacyStateFile,
} from "./types";
