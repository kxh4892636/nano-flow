import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CliUsageError } from "../../cli/errors";
import type { JsonValue } from "../../cli/types";
import type { LoadedSkillFile, ManagedSkill, SkillState } from "./skill-catalog";
import { hashSkillFiles, managedMarkerName, readSkillFiles, skillFileBytes } from "./skill-files";
import { loadPackagedSkillFiles } from "./skill-source";
import { inspectSkill, readManagedMarker } from "./skill-state";

export type SkillChangeKind = "install" | "uninstall" | "update";

export interface SkillChangeRequest {
  readonly kind: SkillChangeKind;
  readonly names: readonly string[];
  readonly targetRoot: string;
  readonly force: boolean;
}

export interface SkillChangePlan {
  readonly preview: JsonValue;
  commit(): Promise<JsonValue>;
}

export interface SkillStoreDependencies {
  beforeReplace?(name: string): Promise<void>;
  beforeRestore?(name: string): Promise<void>;
  loadSkillFiles?(skill: ManagedSkill): Promise<readonly LoadedSkillFile[]>;
}

interface PlannedChange {
  readonly action: SkillChangeKind;
  readonly skill: ManagedSkill;
  readonly state: SkillState;
  readonly managed: boolean;
  readonly installedVersion: null | string;
  readonly noop: boolean;
}

interface AppliedChange {
  readonly change: PlannedChange;
  backupMoved: boolean;
  targetInstalled: boolean;
}

const writeSkillTree = async (directory: string, skill: ManagedSkill): Promise<void> => {
  for (const file of skill.files) {
    const destination = path.resolve(directory, ...file.path.split("/"));
    if (!destination.startsWith(`${directory}${path.sep}`)) {
      throw new Error(`Skill file escapes its directory: ${file.path}`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, skillFileBytes(file));
  }
  await writeFile(
    path.join(directory, managedMarkerName),
    JSON.stringify({ name: skill.name, version: skill.version, contentHash: skill.contentHash }),
    "utf8",
  );
};

const withHint = (message: string, hint: string): Error =>
  Object.assign(new Error(message), { hint });

const validateChange = (change: PlannedChange, force: boolean): void => {
  const { action, managed, state } = change;
  if (state.status === "not_installed") {
    if (action === "install" || action === "uninstall") return;
    throw new Error(`Managed skill is not installed: ${state.name}`);
  }
  if (!managed) {
    throw withHint(
      `Refusing to replace unmanaged skill directory: ${state.target}`,
      "The directory has no valid .nano-flow-managed.json marker; move or remove it manually, or install to another --target or --agent.",
    );
  }
  if (state.status === "modified" && !force) {
    throw withHint(
      `Managed skill has local changes: ${state.target}`,
      "Re-run with --force to replace the locally modified managed skill, or restore its files first.",
    );
  }
};

const changePreview = (change: PlannedChange): JsonValue => ({
  name: change.skill.name,
  action: change.action,
  source: `package://skills/${change.skill.name}`,
  target: change.state.target,
  fromVersion: change.installedVersion,
  toVersion: change.action === "uninstall" ? null : change.skill.version,
});

const commitChanges = async (
  changes: readonly PlannedChange[],
  targetRoot: string,
  dependencies: SkillStoreDependencies,
): Promise<JsonValue> => {
  const activeChanges = changes.filter((change: PlannedChange): boolean => !change.noop);
  if (activeChanges.length > 0) {
    await mkdir(targetRoot, { recursive: true });
    const transaction = path.join(targetRoot, `.nf-transaction-${randomUUID()}`);
    const stagedRoot = path.join(transaction, "staged");
    const backupRoot = path.join(transaction, "backup");
    await mkdir(stagedRoot, { recursive: true });
    const appliedChanges: AppliedChange[] = [];
    let keepTransaction = false;
    try {
      for (const change of activeChanges) {
        if (change.action !== "uninstall") {
          const staged = path.join(stagedRoot, change.skill.name);
          await writeSkillTree(staged, change.skill);
          if (hashSkillFiles(await readSkillFiles(staged)) !== change.skill.contentHash) {
            throw new Error(`Staged skill failed validation: ${change.skill.name}`);
          }
        }
      }
      for (const change of activeChanges) {
        const applied: AppliedChange = { change, backupMoved: false, targetInstalled: false };
        appliedChanges.push(applied);
        if (change.state.status !== "not_installed") {
          await mkdir(backupRoot, { recursive: true });
          await rename(change.state.target, path.join(backupRoot, change.skill.name));
          applied.backupMoved = true;
        }
        await dependencies.beforeReplace?.(change.skill.name);
        if (change.action !== "uninstall") {
          await rename(path.join(stagedRoot, change.skill.name), change.state.target);
          applied.targetInstalled = true;
        }
      }
    } catch (error) {
      const restoreErrors: unknown[] = [];
      for (const applied of [...appliedChanges].reverse()) {
        try {
          await dependencies.beforeRestore?.(applied.change.skill.name);
          if (applied.targetInstalled) {
            await rm(applied.change.state.target, { force: true, recursive: true });
            applied.targetInstalled = false;
          }
          if (applied.backupMoved) {
            const backup = path.join(backupRoot, applied.change.skill.name);
            await rename(backup, applied.change.state.target);
            applied.backupMoved = false;
          }
        } catch (restoreError) {
          restoreErrors.push(restoreError);
        }
      }
      if (restoreErrors.length > 0) {
        keepTransaction = true;
        throw new AggregateError(
          [error, ...restoreErrors],
          `Managed skill transaction failed and rollback was incomplete; backups kept at ${transaction}`,
        );
      }
      throw new Error("Managed skill transaction failed and was rolled back", { cause: error });
    } finally {
      if (!keepTransaction) await rm(transaction, { force: true, recursive: true });
    }
  }
  return { success: true, changes: changes.map(changePreview) };
};

export const prepareSkillChange = async (
  catalog: readonly ManagedSkill[],
  request: SkillChangeRequest,
  dependencies: SkillStoreDependencies = {},
): Promise<SkillChangePlan> => {
  const loadSkillFiles = dependencies.loadSkillFiles ?? loadPackagedSkillFiles;
  const changes: PlannedChange[] = [];
  for (const name of request.names) {
    const entry = catalog.find((candidate: ManagedSkill): boolean => candidate.name === name);
    if (entry === undefined) throw new CliUsageError(`Unknown managed skill: ${name}`);
    const skill =
      request.kind === "uninstall" || entry.files.every((file) => file.content !== undefined)
        ? entry
        : await resolveSkillFiles(entry, loadSkillFiles);
    const state = await inspectSkill(skill, request.targetRoot);
    const marker = await readManagedMarker(state.target);
    const change = {
      action: request.kind,
      skill,
      state,
      managed: marker?.name === skill.name,
      installedVersion: marker?.version ?? null,
      noop:
        request.kind === "uninstall"
          ? state.status === "not_installed"
          : state.status === "current",
    };
    validateChange(change, request.force);
    changes.push(change);
  }
  const preview: JsonValue = { success: true, changes: changes.map(changePreview) };
  return {
    preview,
    commit: async (): Promise<JsonValue> =>
      commitChanges(changes, request.targetRoot, dependencies),
  };
};

const resolveSkillFiles = async (
  skill: ManagedSkill,
  loadSkillFiles: (skill: ManagedSkill) => Promise<readonly LoadedSkillFile[]>,
): Promise<ManagedSkill> => {
  const files = await loadSkillFiles(skill);
  if (hashSkillFiles(files) !== skill.contentHash) {
    throw new Error(`Loaded skill files do not match manifest: ${skill.name}`);
  }
  return { ...skill, files };
};
