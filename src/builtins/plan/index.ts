import { readFileSync } from "node:fs";
import path from "node:path";
import { command, group, option } from "../../cli/definition";
import { CliUsageError } from "../../cli/errors";
import type {
  BuiltinCommand,
  InvocationContext,
  JsonOutput,
  JsonValue,
  PreparedMutation,
  ValuesFromOptions,
} from "../../cli/types";
import { readNoteSummaries, readPlanSnapshot, relativePosix } from "../../flow/plans/notes";
import {
  createPlan,
  movePlan,
  noteSummaryJson,
  parseSpecSummary,
  planJson,
  previewPlanCreate,
  previewPlanMove,
} from "../../flow/plans/operations";
import {
  lifecycles,
  listPlans,
  resolvePlan,
  resolveWorkspace,
  type Lifecycle,
} from "../../flow/workspace";
import { bindPlanSession, validateLogPath } from "../../flow/sessions";
import { bindCommand, boundCommand } from "./bind";

const workspaceOption = option.string("workspace", "Workspace root directory", {
  placeholder: "dir",
});
const planOption = option.string("plan", "Plan stable id or directory name", {
  required: true,
  placeholder: "ref",
});

const listOptions = [
  workspaceOption,
  option.string("lifecycle", "Filter by lifecycle: active | reference | backup", {
    placeholder: "lifecycle",
  }),
] as const;
const createOptions = [
  workspaceOption,
  option.string("name", "Plan name (YYYY-MM-DD-中文工作名)", {
    required: true,
    placeholder: "name",
  }),
  option.string("description", "Plan description", {}),
  option.string("agent", "Agent name to bind on create (requires --session and --log-path)", {}),
  option.string("session", "Native session id to bind on create", {}),
  option.string("log-path", "Native session log file path to bind on create", {
    placeholder: "path",
  }),
] as const;
const showOptions = [workspaceOption, planOption] as const;
const statusOptions = [workspaceOption, planOption] as const;
const moveOptions = [
  workspaceOption,
  planOption,
  option.string("to", "Target lifecycle: active | reference | backup", {
    required: true,
    placeholder: "lifecycle",
  }),
  option.string("name", "New plan directory name", { placeholder: "name" }),
] as const;

type ListOptions = ValuesFromOptions<typeof listOptions>;
type CreateOptions = ValuesFromOptions<typeof createOptions>;
type ShowOptions = ValuesFromOptions<typeof showOptions>;
type StatusOptions = ValuesFromOptions<typeof statusOptions>;
type MoveOptions = ValuesFromOptions<typeof moveOptions>;

const rootOf = (workspace: string | undefined, context: InvocationContext): string =>
  resolveWorkspace(context.cwd, workspace);

const requireLifecycle = (value: string): Lifecycle => {
  if (!(lifecycles as readonly string[]).includes(value))
    throw new CliUsageError(`Lifecycle must be one of ${lifecycles.join(" | ")}: ${value}`);
  return value as Lifecycle;
};

interface CreateBindInput {
  readonly agent: string;
  readonly session: string;
  readonly logPath: string;
}

const createBindInput = (options: CreateOptions, cwd: string): CreateBindInput | undefined => {
  const { agent, session } = options;
  const logPath = options["log-path"];
  const given = [agent, session, logPath].filter((value): value is string => value !== undefined);
  if (given.length === 0) return undefined;
  if (agent === undefined || session === undefined || logPath === undefined)
    throw new CliUsageError(
      "Provide all of --agent, --session, --log-path to bind on create, or none",
    );
  const token = (label: string, value: string): string => {
    const trimmed = value.trim();
    if (trimmed === "" || /[\s\p{Cc}]/u.test(trimmed))
      throw new CliUsageError(`${label} must not be empty or contain whitespace`);
    return trimmed;
  };
  return {
    agent: token("Agent", agent),
    session: token("Session", session),
    logPath: validateLogPath(cwd, logPath),
  };
};

const linkSummary = (
  root: string,
  report: ReturnType<typeof previewPlanMove>["links"],
): JsonValue => ({
  checked: report.checked,
  changed: report.changes.map((change) => ({
    path: relativePosix(root, change.path),
    newFile: relativePosix(root, change.newFile),
    rewrites: change.rewrites.length,
  })),
  newBroken: report.newBroken.length,
});

const listCommand = command("list", "List plans", listOptions, {
  kind: "query",
  run: async (options: ListOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    const lifecycle =
      options.lifecycle === undefined ? undefined : requireLifecycle(options.lifecycle);
    const plans = listPlans(root).filter(
      (plan): boolean => lifecycle === undefined || plan.lifecycle === lifecycle,
    );
    return { workspace: root, plans: plans.map((plan) => planJson(root, plan)) };
  },
});

const createCommand = command("create", "Create a plan with a stable id", createOptions, {
  kind: "mutation",
  prepare: async (
    options: CreateOptions,
    context: InvocationContext,
  ): Promise<PreparedMutation> => {
    const root = rootOf(options.workspace, context);
    const preview = previewPlanCreate(root, options.name);
    const bindInput = createBindInput(options, context.cwd);
    return {
      preview: {
        command: "plan create",
        action: "plan.create",
        workspace: root,
        plan: planJson(root, preview.plan),
        files: [...preview.files],
        binding:
          bindInput === undefined
            ? null
            : { agent: bindInput.agent, session: bindInput.session, logPath: bindInput.logPath },
      },
      commit: async (): Promise<JsonOutput> => {
        const plan = createPlan(root, preview, options.description);
        const bound = bindInput === undefined ? null : bindPlanSession(root, plan, bindInput);
        return {
          success: true,
          command: "plan create",
          action: "plan.create",
          workspace: root,
          plan: planJson(root, plan),
          files: [...preview.files],
          committed: true,
          bound: bound !== null,
          binding:
            bound === null
              ? null
              : {
                  action: bound.action,
                  changed: bound.changed,
                  plan: { ...bound.plan },
                  session: { ...bound.session },
                  log: {
                    path: relativePosix(root, bound.log.path),
                    created: bound.log.created,
                  },
                  segment: { ...bound.binding },
                  warnings: [...bound.warnings],
                },
        };
      },
    };
  },
});

const showCommand = command("show", "Show a plan and its notes", showOptions, {
  kind: "query",
  run: async (options: ShowOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    const plan = resolvePlan(root, options.plan);
    const content = readFileSync(path.join(plan.dir, "spec.md"), "utf8");
    const spec = parseSpecSummary(content);
    return {
      workspace: root,
      plan: planJson(root, plan),
      spec: {
        id: plan.id,
        name: spec.name,
        description: spec.description,
        status: spec.status,
        content,
      },
      notes: readNoteSummaries(root, plan.dir).map(noteSummaryJson),
    };
  },
});

const statusCommand = command("status", "Show the active note snapshot of a plan", statusOptions, {
  kind: "query",
  run: async (options: StatusOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    const plan = resolvePlan(root, options.plan);
    return { ...readPlanSnapshot(root, plan) };
  },
});

const moveCommand = command("move", "Move a plan between lifecycles or rename it", moveOptions, {
  kind: "mutation",
  prepare: async (options: MoveOptions, context: InvocationContext): Promise<PreparedMutation> => {
    const root = rootOf(options.workspace, context);
    const preview = previewPlanMove(root, options.plan, options.to, options.name);
    const from = { name: preview.from.name, lifecycle: preview.from.lifecycle };
    return {
      preview: {
        command: "plan move",
        action: "plan.move",
        workspace: root,
        plan: planJson(root, preview.to),
        from,
        links: linkSummary(root, preview.links),
      },
      commit: async (): Promise<JsonOutput> => {
        const result = movePlan(root, preview);
        return {
          success: true,
          command: "plan move",
          action: "plan.move",
          workspace: root,
          plan: planJson(root, result.plan),
          from,
          committed: true,
          links: linkSummary(root, result.links),
          check: { ...result.check },
        };
      },
    };
  },
});

const planCommand: BuiltinCommand = group("plan", "Manage plans and session bindings", [
  listCommand,
  createCommand,
  showCommand,
  statusCommand,
  moveCommand,
  bindCommand,
  boundCommand,
]);

export default planCommand;
