import { homedir } from "node:os";
import path from "node:path";
import { CliUsageError } from "../../cli/errors";
import type { InvocationContext } from "../../cli/types";

export const skillAgents = ["dsh", "codex", "claude-code"] as const;

export type SkillAgent = (typeof skillAgents)[number];

export interface SkillTargetOptions {
  readonly target?: string;
  readonly agent?: string;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

const homeDirectory = (env: Readonly<Record<string, string | undefined>>): string =>
  nonEmpty(env["HOME"]) ?? nonEmpty(env["USERPROFILE"]) ?? homedir();

const agentRoot = (agent: string, context: InvocationContext): string => {
  switch (agent) {
    case "dsh": {
      // DSH_AGENTS_HOME overrides the DSH user-level .agents root; Codex must not read it.
      const root =
        nonEmpty(context.env["DSH_AGENTS_HOME"]) ??
        path.join(homeDirectory(context.env), ".agents");
      return path.join(root, "skills");
    }
    case "codex":
      return path.join(homeDirectory(context.env), ".agents", "skills");
    case "claude-code": {
      const root =
        nonEmpty(context.env["CLAUDE_CONFIG_DIR"]) ??
        path.join(homeDirectory(context.env), ".claude");
      return path.join(root, "skills");
    }
    default:
      throw new CliUsageError(
        `Unknown skill agent: ${agent}. Use one of: ${skillAgents.join(", ")}`,
      );
  }
};

export const resolveSkillTargetRoot = (
  options: SkillTargetOptions,
  context: InvocationContext,
): string => {
  const { agent, target } = options;
  if (target !== undefined && agent !== undefined) {
    throw new CliUsageError("Provide either --target or --agent, not both");
  }
  if (target !== undefined) return path.resolve(context.cwd, target);
  if (agent === undefined) return path.resolve(context.cwd, ".agents", "skills");
  return path.resolve(agentRoot(agent, context));
};
