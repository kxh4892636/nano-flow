import { command, group, option } from "../../cli/definition";
import { CliUsageError } from "../../cli/errors";
import type { BuiltinCommand, ValuesFromOptions } from "../../cli/types";
import { commitDreamMark, prepareDreamMark } from "../../flow/dream/mark";
import { scanDream } from "../../flow/dream/scan";
import type { DreamMarkRequest } from "../../flow/dream/types";
import { resolveWorkspace } from "../../flow/workspace";

const scanOptions = [
  option.string("workspace", "Workspace root", {}),
  option.string("plan", "Plan stable id or directory name", {}),
  option.string(
    "read-session",
    "Explicitly authorize reading one bound session's native log (requires --plan and --agent)",
    {},
  ),
  option.string("agent", "Agent of the explicitly selected session (with --read-session)", {}),
] as const;

type ScanOptions = ValuesFromOptions<typeof scanOptions>;

const markOptions = [
  option.string("workspace", "Workspace root", {}),
  option.string("plan", "Plan stable id or directory name", { required: true }),
  option.string("document", "Document evidence token from nnf dream scan", {}),
  option.string("agent", "Binding agent name", {}),
  option.string("session", "Native session id", {}),
  option.string("segment", "Binding segment id", {}),
  option.string("boundary", "Source boundary token from nnf dream scan", {}),
  option.string(
    "read-session",
    "Explicitly authorize reading this bound session's native log (required for dsh)",
    {},
  ),
] as const;

type MarkOptions = ValuesFromOptions<typeof markOptions>;

const hasText = (value: string | undefined): boolean => value !== undefined && value.trim() !== "";

const markRequest = (options: MarkOptions): DreamMarkRequest => {
  const document = hasText(options.document) ? options.document : undefined;
  const session =
    hasText(options.agent) ||
    hasText(options.session) ||
    hasText(options.segment) ||
    hasText(options.boundary) ||
    hasText(options["read-session"]);
  if (document !== undefined && session) {
    throw new CliUsageError(
      "Use either --document or --agent/--session/--segment/--boundary, not both",
    );
  }
  if (document === undefined && !session) {
    throw new CliUsageError("Provide --document or --agent/--session/--segment/--boundary");
  }
  if (document === undefined) {
    const missing = [
      ["--agent", options.agent],
      ["--session", options.session],
      ["--segment", options.segment],
      ["--boundary", options.boundary],
    ]
      .filter(([, value]): boolean => !hasText(value))
      .map(([name]): string => name ?? "");
    if (missing.length > 0)
      throw new CliUsageError(`Missing required options: ${missing.join(", ")}`);
  }
  return {
    plan: options.plan,
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    ...(document === undefined ? {} : { document }),
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.session === undefined ? {} : { session: options.session }),
    ...(options.segment === undefined ? {} : { segment: options.segment }),
    ...(options.boundary === undefined ? {} : { boundary: options.boundary }),
    ...(options["read-session"] === undefined ? {} : { readSession: options["read-session"] }),
  };
};

const dreamCommand: BuiltinCommand = group(
  "dream",
  "Incremental dream evidence scanning and progress",
  [
    command(
      "scan",
      "Discover native sources, document evidence, and verifiable boundaries",
      scanOptions,
      {
        kind: "query",
        run: async (options: ScanOptions, context) => {
          const root = resolveWorkspace(context.cwd, options.workspace);
          const readSession = options["read-session"];
          if (readSession !== undefined && readSession.trim() !== "") {
            if (options.plan === undefined || options.plan.trim() === "")
              throw new CliUsageError("--read-session requires explicit --plan");
            if (options.agent === undefined || options.agent.trim() === "")
              throw new CliUsageError("--read-session requires explicit --agent");
          }
          return scanDream(root, {
            ...(options.plan === undefined ? {} : { plan: options.plan }),
            ...(readSession === undefined ? {} : { readSession }),
            ...(options.agent === undefined ? {} : { agent: options.agent }),
          });
        },
      },
    ),
    command(
      "mark",
      "Advance document or session progress after successful processing",
      markOptions,
      {
        kind: "mutation",
        prepare: async (options: MarkOptions, context) => {
          const root = resolveWorkspace(context.cwd, options.workspace);
          const request = markRequest(options);
          const preview = prepareDreamMark(root, request);
          return {
            preview: { action: "dream.mark", ...preview },
            commit: async () => commitDreamMark(root, request),
          };
        },
      },
    ),
  ],
);

export default dreamCommand;
