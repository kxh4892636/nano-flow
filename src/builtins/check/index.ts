import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { command, option } from "../../cli/definition";
import type {
  BuiltinCommand,
  InvocationContext,
  JsonOutput,
  JsonValue,
  PreparedMutation,
  ValuesFromOptions,
} from "../../cli/types";
import { checkWorkspace, previewCheckWorkspace, type CheckOptions } from "../../flow/documents";
import { ensureWorkspace, resolveWorkspace } from "../../flow/workspace";

const checkOptions = [
  option.string("workspace", "Workspace root directory", {}),
  option.string("plan", "Validate one plan by directory name or stable id", {}),
  option.string("domain", "Validate one domain by slug", {}),
  option.boolean("fix", "Apply deterministic fixes and regenerate indexes", {}),
] as const;
type CheckCommandOptions = ValuesFromOptions<typeof checkOptions>;

const toOutput = (result: {
  errors: string[];
  warnings: string[];
  changed: string[];
}): JsonValue => ({
  ok: result.errors.length === 0,
  errors: result.errors,
  warnings: result.warnings,
  changed: result.changed,
});
const filters = (options: CheckCommandOptions): Pick<CheckOptions, "plan" | "domain"> => ({
  ...(options.plan === undefined ? {} : { plan: options.plan }),
  ...(options.domain === undefined ? {} : { domain: options.domain }),
});
const ignorePatterns = [
  "/.agents/.local/",
  "/.agents/plans/**/log.md",
  "/.agents/plans/**/log.jsonl",
] as const;
const normalizeIgnore = (line: string): string =>
  line.trim().replace(/^\/+/, "").replace(/\/+$/, "");
const previewSideEffects = (root: string): string[] => {
  const changed: string[] = [];
  if (!existsSync(join(root, ".agents", "nano-flow.json"))) changed.push(".agents/nano-flow.json");
  let ignore = "";
  try {
    ignore = readFileSync(join(root, ".gitignore"), "utf8");
  } catch {
    ignore = "";
  }
  const present = new Set(
    ignore
      .split(/\r?\n/u)
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
      .map(normalizeIgnore),
  );
  if (ignorePatterns.some((pattern) => !present.has(normalizeIgnore(pattern))))
    changed.push(".gitignore");
  return changed;
};

const checkCommand: BuiltinCommand = command(
  "check",
  "Validate and repair Nano Flow plans and domain documents",
  checkOptions,
  {
    kind: "conditional",
    mode: (options: CheckCommandOptions): "mutation" | "query" =>
      options.fix === true ? "mutation" : "query",
    run: async (options: CheckCommandOptions, context: InvocationContext): Promise<JsonOutput> => {
      const root = resolveWorkspace(context.cwd, options.workspace);
      return toOutput(checkWorkspace(root, { ...filters(options), fix: false }));
    },
    prepare: async (
      options: CheckCommandOptions,
      context: InvocationContext,
    ): Promise<PreparedMutation> => {
      const root = resolveWorkspace(context.cwd, options.workspace);
      const result = previewCheckWorkspace(root, filters(options));
      const blocked = result.errors.some(
        (error) => error.includes("[legacy]") || error.includes("缺少 .agents 目录"),
      );
      const sideEffects = blocked ? [] : previewSideEffects(root);
      const changed = [...new Set([...result.changed, ...sideEffects])].sort((l, r) =>
        l.localeCompare(r),
      );
      const preview = toOutput({ ...result, changed });
      return {
        preview,
        commit: async (): Promise<JsonOutput> => {
          ensureWorkspace(root);
          return toOutput(checkWorkspace(root, { ...filters(options), fix: true }));
        },
      };
    },
  },
);

export default checkCommand;
