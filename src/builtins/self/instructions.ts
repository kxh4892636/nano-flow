import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { CliUsageError } from "../../cli/errors";
import type { InvocationContext, JsonValue } from "../../cli/types";

export const instructionBlockStart = "<!-- nano-flow:instructions:start -->";
export const instructionBlockEnd = "<!-- nano-flow:instructions:end -->";

export const instructionAgents = ["dsh", "codex", "claude-code"] as const;
export type InstructionAgent = (typeof instructionAgents)[number];

export type InstructionStatus = "current" | "invalid" | "not_installed" | "outdated";
export type InstructionChangeKind = "install" | "uninstall" | "update";

export interface InstructionSelection {
  readonly agent?: string | undefined;
  readonly file?: string | undefined;
}

export interface InstructionState {
  readonly agent: InstructionAgent | null;
  readonly reason?: string;
  readonly status: InstructionStatus;
  readonly target: string;
}

export interface InstructionChangeRequest {
  readonly kind: InstructionChangeKind;
  readonly selection: InstructionSelection;
  readonly source: string;
}

export interface InstructionChangePlan {
  readonly preview: JsonValue;
  commit(): Promise<JsonValue>;
}

type Context = Pick<InvocationContext, "cwd" | "env">;

type BlockFinding =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly end: number; readonly kind: "present"; readonly start: number };

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const isInstructionAgent = (value: string): value is InstructionAgent =>
  (instructionAgents as readonly string[]).includes(value);

const homeDirectory = (env: Context["env"]): string =>
  env["HOME"] ?? env["USERPROFILE"] ?? homedir();

const configuredDirectory = (value: string | undefined, fallback: string): string =>
  value === undefined || value === "" ? fallback : value;

const agentTarget = (agent: InstructionAgent, env: Context["env"]): string => {
  const home = homeDirectory(env);
  switch (agent) {
    case "dsh":
      return path.join(
        configuredDirectory(env["DSH_AGENTS_HOME"], path.join(home, ".agents")),
        "AGENTS.md",
      );
    case "codex":
      return path.join(
        configuredDirectory(env["CODEX_HOME"], path.join(home, ".codex")),
        "AGENTS.md",
      );
    case "claude-code":
      return path.join(
        configuredDirectory(env["CLAUDE_CONFIG_DIR"], path.join(home, ".claude")),
        "CLAUDE.md",
      );
  }
};

export const resolveInstructionTarget = (
  selection: InstructionSelection,
  context: Context,
): { readonly agent: InstructionAgent | null; readonly target: string } => {
  const { agent, file } = selection;
  if ((agent === undefined) === (file === undefined))
    throw new CliUsageError("Provide exactly one of --agent or --file");
  if (file !== undefined) return { agent: null, target: path.resolve(context.cwd, file) };
  if (agent === undefined || !isInstructionAgent(agent))
    throw new CliUsageError(
      `Unknown agent: ${agent ?? ""}; expected one of ${instructionAgents.join(", ")}`,
    );
  return { agent, target: agentTarget(agent, context.env) };
};

const occurrences = (content: string, marker: string): readonly number[] => {
  const found: number[] = [];
  let index = content.indexOf(marker);
  while (index !== -1) {
    found.push(index);
    index = content.indexOf(marker, index + marker.length);
  }
  return found;
};

const findInstructionBlock = (content: string): BlockFinding => {
  const starts = occurrences(content, instructionBlockStart);
  const ends = occurrences(content, instructionBlockEnd);
  if (starts.length === 0 && ends.length === 0) return { kind: "absent" };
  if (starts.length !== 1 || ends.length !== 1)
    return {
      kind: "invalid",
      reason: `expected exactly one marker pair, found ${starts.length} start and ${ends.length} end markers`,
    };
  const [start] = starts;
  const [endStart] = ends;
  if (start === undefined || endStart === undefined || endStart < start)
    return { kind: "invalid", reason: "end marker appears before start marker" };
  return { kind: "present", start, end: endStart + instructionBlockEnd.length };
};

const renderInstructionBlock = (source: string): string => {
  const body = source.endsWith("\n") ? source : `${source}\n`;
  return `${instructionBlockStart}\n${body}${instructionBlockEnd}`;
};

const appendBlock = (content: string, block: string): string => {
  if (content === "") return `${block}\n`;
  const separator = content.endsWith("\n") ? "" : "\n";
  return `${content}${separator}${block}\n`;
};

const replaceBlock = (
  content: string,
  finding: { start: number; end: number },
  block: string,
): string => `${content.slice(0, finding.start)}${block}${content.slice(finding.end)}`;

const removeBlock = (content: string, finding: { start: number; end: number }): string => {
  const before = content.slice(0, finding.start);
  let after = content.slice(finding.end);
  if (after.startsWith("\r\n")) after = after.slice(2);
  else if (after.startsWith("\n")) after = after.slice(1);
  return `${before}${after}`;
};

const readInstructionsFile = async (target: string): Promise<string | null> => {
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`Unable to read instructions file at ${target}`, { cause: error });
  }
};

const inspectTargetStat = async (
  target: string,
): Promise<Awaited<ReturnType<typeof lstat>> | null> => {
  try {
    return await lstat(target);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`Unable to inspect instructions file at ${target}`, { cause: error });
  }
};

const refuseSymbolicLink = (target: string): void => {
  throw new Error(`Refusing to modify symbolic link: ${target}`);
};

const writeAtomically = async (target: string, content: string): Promise<void> => {
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true });
  const targetStat = await inspectTargetStat(target);
  if (targetStat?.isSymbolicLink() === true) refuseSymbolicLink(target);
  const mode = targetStat?.mode;
  const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, "utf8");
    if (mode !== undefined) await chmod(temporary, mode);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw new Error(`Unable to write instructions file at ${target}`, { cause: error });
  }
};

const blockStatus = (content: string, finding: BlockFinding, block: string): InstructionStatus => {
  if (finding.kind === "absent") return "not_installed";
  if (finding.kind === "invalid") return "invalid";
  return content.slice(finding.start, finding.end) === block ? "current" : "outdated";
};

export const inspectInstructions = async (input: {
  readonly agent: InstructionAgent | null;
  readonly source: string;
  readonly target: string;
}): Promise<InstructionState> => {
  const content = await readInstructionsFile(input.target);
  if (content === null)
    return { agent: input.agent, status: "not_installed", target: input.target };
  const finding = findInstructionBlock(content);
  if (finding.kind === "invalid")
    return {
      agent: input.agent,
      reason: finding.reason,
      status: "invalid",
      target: input.target,
    };
  const status = blockStatus(content, finding, renderInstructionBlock(input.source));
  return { agent: input.agent, status, target: input.target };
};

export const prepareInstructionChange = async (
  request: InstructionChangeRequest,
  context: Context,
): Promise<InstructionChangePlan> => {
  const { agent, target } = resolveInstructionTarget(request.selection, context);
  if ((await inspectTargetStat(target))?.isSymbolicLink() === true) refuseSymbolicLink(target);
  const existing = await readInstructionsFile(target);
  const content = existing ?? "";
  const finding = findInstructionBlock(content);
  if (finding.kind === "invalid")
    throw new Error(`Refusing to modify ${target}: ${finding.reason}`);
  const block = renderInstructionBlock(request.source);
  const from = blockStatus(content, finding, block);
  let action: "install" | "uninstall" | "update";
  let next: string;
  let to: InstructionStatus;
  if (request.kind === "uninstall") {
    action = "uninstall";
    to = "not_installed";
    next = finding.kind === "present" ? removeBlock(content, finding) : content;
  } else {
    action = finding.kind === "present" ? "update" : "install";
    to = "current";
    next =
      finding.kind === "present"
        ? replaceBlock(content, finding, block)
        : appendBlock(content, block);
  }
  const changed = existing === null ? request.kind !== "uninstall" : next !== existing;
  const change: JsonValue = { target, agent, action, from, to, changed };
  const output: JsonValue = { success: true, changes: [change] };
  return {
    preview: output,
    commit: async (): Promise<JsonValue> => {
      if (changed) await writeAtomically(target, next);
      return output;
    },
  };
};
