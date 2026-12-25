import os from "node:os";
import path from "node:path";
import { command, option } from "../../cli/definition";
import { CliUsageError } from "../../cli/errors";
import type {
  BuiltinCommand,
  InvocationContext,
  JsonOutput,
  JsonValue,
  PreparedMutation,
  ValuesFromOptions,
} from "../../cli/types";
import {
  executeMigration,
  planMigration,
  planToJson,
  previewRollback,
  rollbackMigration,
  type MigrationOptions,
} from "../../flow/migrate";
import { resolveWorkspace } from "../../flow/workspace";

const migrateOptions = [
  option.string("workspace", "Workspace root directory", {}),
  option.boolean("apply", "Execute the workspace migration", { conflicts: ["rollback"] }),
  option.boolean("rollback", "Roll back a migration record", { conflicts: ["apply"] }),
  option.string("record", "Migration record id for rollback", {}),
  option.string("bindings-file", "Legacy binding table path", {}),
  option.string("dream-file", "Legacy dream cursor path", {}),
] as const;
type MigrateOptions = ValuesFromOptions<typeof migrateOptions>;

const stateOptions = (options: MigrateOptions, context: InvocationContext): MigrationOptions => {
  const dshHome = context.env["DSH_HOME"];
  const base = dshHome !== undefined && dshHome !== "" ? dshHome : path.join(os.homedir(), ".dsh");
  const toolkit = path.join(base, "toolkit");
  return {
    bindingsFile: options["bindings-file"] ?? path.join(toolkit, "nano-flow-plan-bindings.json"),
    dreamFile: options["dream-file"] ?? path.join(toolkit, "nano-flow-dream.json"),
  };
};

const rejectRecord = (options: MigrateOptions): void => {
  if (options.record !== undefined && options.rollback !== true) {
    throw new CliUsageError("--record requires --rollback");
  }
};

const runPreview = (options: MigrateOptions, context: InvocationContext): JsonOutput => {
  rejectRecord(options);
  const root = resolveWorkspace(context.cwd, options.workspace);
  if (options.rollback === true) return previewRollback(root, options.record) as JsonValue;
  return planToJson(planMigration(root, stateOptions(options, context)));
};

const prepareMutation = (options: MigrateOptions, context: InvocationContext): PreparedMutation => {
  rejectRecord(options);
  const root = resolveWorkspace(context.cwd, options.workspace);
  if (options.rollback === true) {
    return {
      preview: previewRollback(root, options.record) as JsonValue,
      commit: async (): Promise<JsonOutput> =>
        rollbackMigration(
          root,
          options.record === undefined ? {} : { recordId: options.record },
        ) as JsonValue,
    };
  }
  const state = stateOptions(options, context);
  const plan = planMigration(root, state);
  if (plan.status === "blocked" || plan.errors.length > 0) {
    throw new Error(`Migration blocked: ${plan.errors.join("; ")}`);
  }
  return {
    preview: planToJson(plan),
    commit: async (): Promise<JsonOutput> => executeMigration(root, state) as JsonValue,
  };
};

const migrateCommand: BuiltinCommand = command(
  "migrate",
  "Migrate the legacy .agents/domains layout to .agents/plans and domain skills",
  migrateOptions,
  {
    kind: "conditional",
    mode: (options: MigrateOptions): "mutation" | "query" =>
      options.apply === true || options.rollback === true ? "mutation" : "query",
    run: async (options: MigrateOptions, context: InvocationContext): Promise<JsonOutput> =>
      runPreview(options, context),
    prepare: async (
      options: MigrateOptions,
      context: InvocationContext,
    ): Promise<PreparedMutation> => prepareMutation(options, context),
  },
);

export default migrateCommand;
