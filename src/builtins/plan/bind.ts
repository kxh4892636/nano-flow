import { command, option } from "../../cli/definition";
import type { JsonValue, LeafCommand, ValuesFromOptions } from "../../cli/types";
import { bindSession, previewBind, queryBound } from "../../flow/sessions";
import { resolveWorkspace } from "../../flow/workspace";

const bindOptions = [
  option.string("plan", "Plan stable id or directory name", { required: true }),
  option.string("agent", "Current agent name", { required: true }),
  option.string("session", "Native session id", { required: true }),
  option.string("log-path", "Native session log file path", { required: true }),
  option.string("workspace", "Workspace root", {}),
] as const;

type BindOptions = ValuesFromOptions<typeof bindOptions>;

const boundOptions = [
  option.string("agent", "Current agent name", { required: true }),
  option.string("session", "Native session id", { required: true }),
  option.string("workspace", "Workspace root", {}),
] as const;

type BoundOptions = ValuesFromOptions<typeof boundOptions>;

const bindInput = (
  options: BindOptions,
  cwd: string,
): { agent: string; session: string; logPath: string; cwd: string } => ({
  agent: options.agent,
  session: options.session,
  logPath: options["log-path"],
  cwd,
});

export const bindCommand: LeafCommand = command(
  "bind",
  "Bind an agent session to a plan and index its native log",
  bindOptions,
  {
    kind: "mutation",
    prepare: async (options: BindOptions, context) => {
      const root = resolveWorkspace(context.cwd, options.workspace);
      const input = bindInput(options, context.cwd);
      const preview = previewBind(root, options.plan, input);
      return {
        preview: preview as unknown as JsonValue,
        commit: async (): Promise<JsonValue> =>
          bindSession(root, options.plan, input) as unknown as JsonValue,
      };
    },
  },
);

export const boundCommand: LeafCommand = command(
  "bound",
  "Show the plan currently bound to an agent session",
  boundOptions,
  {
    kind: "query",
    run: async (options: BoundOptions, context) => {
      const root = resolveWorkspace(context.cwd, options.workspace);
      return queryBound(root, options.agent, options.session) as unknown as JsonValue;
    },
  },
);
