import { command, group, option } from "../../cli/definition";
import { CliUsageError } from "../../cli/errors";
import type {
  BuiltinCommand,
  CommandNode,
  InvocationContext,
  JsonOutput,
  PreparedMutation,
  ValuesFromOptions,
} from "../../cli/types";
import { loadBundledInstructions } from "./instructions-source";
import {
  inspectInstructions,
  prepareInstructionChange,
  resolveInstructionTarget,
  type InstructionChangeKind,
} from "./instructions";
import type { ManagedSkill, SkillState } from "./skill-catalog";
import { resolveSkillTargetRoot } from "./skill-target";
import {
  prepareSkillChange,
  type SkillChangeKind,
  type SkillStoreDependencies,
} from "./skill-store";
import { inspectSkill } from "./skill-state";
import { prepareSelfUpdate, type PackageManagerPort } from "./self-updater";

export interface SelfCommandDependencies extends SkillStoreDependencies {
  readonly instructionsSource?: string;
  readonly packageManager?: PackageManagerPort;
  readonly currentVersion?: string;
}

const listOptions = [
  option.string("target", "Managed skill root", {}),
  option.string("agent", "Agent global skill root", {}),
] as const;
type ListOptions = ValuesFromOptions<typeof listOptions>;
const checkOptions = [
  option.string("name", "Managed skill name", { required: true }),
  option.string("target", "Managed skill root", {}),
  option.string("agent", "Agent global skill root", {}),
] as const;
type CheckOptions = ValuesFromOptions<typeof checkOptions>;
const batchOptions = [
  option.string("name", "Managed skill name", { conflicts: ["all"] }),
  option.boolean("all", "Select every packaged skill", { conflicts: ["name"] }),
  option.string("target", "Managed skill root", {}),
  option.string("agent", "Agent global skill root", {}),
  option.boolean("force", "Replace locally modified managed skills", {}),
] as const;
type BatchOptions = ValuesFromOptions<typeof batchOptions>;
const updateOptions = [
  option.string("name", "Managed skill name", { required: true }),
  option.string("target", "Managed skill root", {}),
  option.string("agent", "Agent global skill root", {}),
  option.boolean("force", "Replace a locally modified managed skill", {}),
] as const;
type UpdateOptions = ValuesFromOptions<typeof updateOptions>;
const selfUpdateOptions = [
  option.string("version", "npm semver or tag", {}),
  option.string("target", "Managed skill root", {}),
  option.string("agent", "Agent global skill root", {}),
] as const;
type SelfUpdateOptions = ValuesFromOptions<typeof selfUpdateOptions>;
const instructionOptions = [
  option.string("agent", "Target agent global instructions", {}),
  option.string("file", "Target instructions file", {}),
] as const;
type InstructionOptions = ValuesFromOptions<typeof instructionOptions>;

interface SkillTargetSelection {
  readonly agent?: string | undefined;
  readonly target?: string | undefined;
}

const targetRoot = (selection: SkillTargetSelection, context: InvocationContext): string =>
  resolveSkillTargetRoot(
    {
      ...(selection.agent === undefined ? {} : { agent: selection.agent }),
      ...(selection.target === undefined ? {} : { target: selection.target }),
    },
    context,
  );

const selectBatch = (
  options: BatchOptions,
  catalog: readonly ManagedSkill[],
): readonly string[] => {
  const hasName = options.name !== undefined;
  const hasAll = options.all === true;
  if (hasName === hasAll) throw new CliUsageError("Provide exactly one of --name or --all");
  return hasAll ? catalog.map((skill: ManagedSkill): string => skill.name) : [options.name ?? ""];
};

interface PreparedChangeInput {
  readonly kind: SkillChangeKind;
  readonly names: readonly string[];
  readonly target: string | undefined;
  readonly agent: string | undefined;
  readonly force: boolean | undefined;
  readonly context: InvocationContext;
}

const prepareChange = async (
  input: PreparedChangeInput,
  catalog: readonly ManagedSkill[],
  dependencies: SkillStoreDependencies,
): Promise<PreparedMutation> => {
  const { context, force, kind, names, target } = input;
  return prepareSkillChange(
    catalog,
    {
      kind,
      names,
      targetRoot: targetRoot({ target, agent: input.agent }, context),
      force: force === true,
    },
    dependencies,
  );
};

// 只读的自管理命令: 列出与检查受管 skill。
const skillReadCommands = (catalog: readonly ManagedSkill[]): readonly CommandNode[] => [
  command("list", "List packaged skills", listOptions, {
    kind: "query",
    run: async (options: ListOptions, context: InvocationContext): Promise<JsonOutput> => {
      const root = targetRoot(options, context);
      const skills = await Promise.all(
        catalog.map((skill: ManagedSkill): Promise<SkillState> => inspectSkill(skill, root)),
      );
      return { skills };
    },
  }),
  command("check", "Check a managed skill", checkOptions, {
    kind: "query",
    run: async (options: CheckOptions, context: InvocationContext): Promise<JsonOutput> => {
      const skill = catalog.find(
        (candidate: ManagedSkill): boolean => candidate.name === options.name,
      );
      if (skill === undefined) throw new CliUsageError(`Unknown managed skill: ${options.name}`);
      return inspectSkill(skill, targetRoot(options, context));
    },
  }),
];

// 变更受管 skill 的三个命令: 安装/更新/卸载共用批次选择与 prepareSkillChange。
const skillChangeCommands = (
  catalog: readonly ManagedSkill[],
  dependencies: SkillStoreDependencies,
): readonly CommandNode[] => [
  command("install", "Install managed skills", batchOptions, {
    kind: "mutation",
    prepare: async (options: BatchOptions, context: InvocationContext): Promise<PreparedMutation> =>
      prepareChange(
        {
          kind: "install",
          names: selectBatch(options, catalog),
          target: options.target,
          agent: options.agent,
          force: options.force,
          context,
        },
        catalog,
        dependencies,
      ),
  }),
  command("update", "Update a managed skill", updateOptions, {
    kind: "mutation",
    prepare: async (
      options: UpdateOptions,
      context: InvocationContext,
    ): Promise<PreparedMutation> =>
      prepareChange(
        {
          kind: "update",
          names: [options.name],
          target: options.target,
          agent: options.agent,
          force: options.force,
          context,
        },
        catalog,
        dependencies,
      ),
  }),
  command("uninstall", "Uninstall managed skills", batchOptions, {
    kind: "mutation",
    prepare: async (options: BatchOptions, context: InvocationContext): Promise<PreparedMutation> =>
      prepareChange(
        {
          kind: "uninstall",
          names: selectBatch(options, catalog),
          target: options.target,
          agent: options.agent,
          force: options.force,
          context,
        },
        catalog,
        dependencies,
      ),
  }),
];

// 自更新需要本包版本与包管理器, 二者缺一时只能给出配置错误。
const selfUpdateCommand = (
  catalog: readonly ManagedSkill[],
  dependencies: SelfCommandDependencies,
): CommandNode =>
  command("update", "Update Nano Flow from npm", selfUpdateOptions, {
    kind: "mutation",
    prepare: async (
      options: SelfUpdateOptions,
      context: InvocationContext,
    ): Promise<PreparedMutation> => {
      if (dependencies.packageManager === undefined || dependencies.currentVersion === undefined) {
        throw new Error("Nano Flow package manager is not configured");
      }
      return prepareSelfUpdate(
        dependencies.currentVersion,
        catalog,
        dependencies.packageManager,
        {
          selector: options.version ?? "latest",
          targetRoot: targetRoot(options, context),
        },
        dependencies,
      );
    },
  });

const instructionCommands = (dependencies: SelfCommandDependencies): readonly CommandNode[] => {
  const loadSource = async (): Promise<string> =>
    dependencies.instructionsSource ?? (await loadBundledInstructions());
  const changeCommand = (kind: InstructionChangeKind): CommandNode =>
    command(kind, `${kind} global instructions`, instructionOptions, {
      kind: "mutation",
      prepare: async (
        options: InstructionOptions,
        context: InvocationContext,
      ): Promise<PreparedMutation> =>
        prepareInstructionChange(
          {
            kind,
            selection: { agent: options.agent, file: options.file },
            source: await loadSource(),
          },
          context,
        ),
    });
  return [
    command("check", "Check global instructions", instructionOptions, {
      kind: "query",
      run: async (options: InstructionOptions, context: InvocationContext): Promise<JsonOutput> => {
        const selection = { agent: options.agent, file: options.file };
        const target = resolveInstructionTarget(selection, context);
        const state = await inspectInstructions({
          agent: target.agent,
          source: await loadSource(),
          target: target.target,
        });
        return state.reason === undefined
          ? { agent: state.agent, status: state.status, target: state.target }
          : {
              agent: state.agent,
              reason: state.reason,
              status: state.status,
              target: state.target,
            };
      },
    }),
    changeCommand("install"),
    changeCommand("update"),
    changeCommand("uninstall"),
  ];
};

export const createSelfCommand = (
  catalog: readonly ManagedSkill[],
  dependencies: SelfCommandDependencies = {},
): BuiltinCommand =>
  group("self", "Manage Nano Flow itself", [
    group("skill", "Manage Nano Flow skills", [
      ...skillReadCommands(catalog),
      ...skillChangeCommands(catalog, dependencies),
    ]),
    group("instructions", "Manage global instructions", instructionCommands(dependencies)),
    selfUpdateCommand(catalog, dependencies),
  ]);
