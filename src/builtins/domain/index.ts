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
import {
  commitDomainDoc,
  commitDomainScaffold,
  isDomainSlug,
  listDomains,
  planDomainDoc,
  planDomainScaffold,
  readDomain,
  type DomainDocType,
  type PlannedWrite,
} from "../../flow/domains";
import { ensureWorkspace, resolveWorkspace } from "../../flow/workspace";

const workspaceOption = option.string("workspace", "Workspace root directory", {
  placeholder: "dir",
});
const domainOption = option.string("domain", "Domain slug (kebab-case)", {
  required: true,
  placeholder: "slug",
});

const listOptions = [workspaceOption] as const;
const showOptions = [workspaceOption, domainOption] as const;
const createOptions = [
  workspaceOption,
  domainOption,
  option.string("name", "Domain display name", {}),
  option.string("description", "Domain description", {}),
] as const;
const createDocOptions = [
  workspaceOption,
  domainOption,
  option.string("type", "Document type: adr | question | workflow", {
    required: true,
    placeholder: "type",
  }),
  option.string("title", "Chinese document title", { required: true, placeholder: "title" }),
  option.string("description", "Document description", {}),
] as const;

type ListOptions = ValuesFromOptions<typeof listOptions>;
type ShowOptions = ValuesFromOptions<typeof showOptions>;
type CreateOptions = ValuesFromOptions<typeof createOptions>;
type CreateDocOptions = ValuesFromOptions<typeof createDocOptions>;

const docTypes: readonly DomainDocType[] = ["adr", "question", "workflow"];

const rootOf = (workspace: string | undefined, context: InvocationContext): string =>
  resolveWorkspace(context.cwd, workspace);

const requireSlug = (value: string): string => {
  if (!isDomainSlug(value)) throw new CliUsageError(`Domain slug must be kebab-case: ${value}`);
  return value;
};

const relativePath = (root: string, target: string): string =>
  path.relative(root, target).split(path.sep).join("/");

const previewWrites = (root: string, writes: readonly PlannedWrite[]): JsonValue[] =>
  writes.map((write: PlannedWrite): JsonValue => ({
    path: relativePath(root, write.path),
    content: write.content,
  }));

const requireDocType = (value: string): DomainDocType => {
  if (!(docTypes as readonly string[]).includes(value)) {
    throw new CliUsageError(`Document type must be one of ${docTypes.join(" | ")}: ${value}`);
  }
  return value as DomainDocType;
};

const listCommand = command("list", "List domain knowledge directories", listOptions, {
  kind: "query",
  run: async (options: ListOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    return { workspace: root, domains: listDomains(root) };
  },
});

const showCommand = command("show", "Show one domain and its documents", showOptions, {
  kind: "query",
  run: async (options: ShowOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    const slug = requireSlug(options.domain);
    return { workspace: root, domain: readDomain(root, slug) };
  },
});

const createCommand = command("create", "Create a domain knowledge directory", createOptions, {
  kind: "mutation",
  prepare: async (
    options: CreateOptions,
    context: InvocationContext,
  ): Promise<PreparedMutation> => {
    const root = rootOf(options.workspace, context);
    const slug = requireSlug(options.domain);
    const plan = planDomainScaffold(root, slug, {
      ...(options.name === undefined ? {} : { name: options.name }),
      ...(options.description === undefined ? {} : { description: options.description }),
    });
    if (plan.conflict !== undefined) throw new Error(plan.conflict);
    const preview = {
      command: "domain create",
      workspace: root,
      domain: plan.slug,
      dir: plan.relativeDir,
      create: previewWrites(root, plan.writes),
      existing: [...plan.existing],
    };
    return {
      preview,
      commit: async (): Promise<JsonOutput> => {
        ensureWorkspace(root);
        const result = commitDomainScaffold(root, slug, {
          ...(options.name === undefined ? {} : { name: options.name }),
          ...(options.description === undefined ? {} : { description: options.description }),
        });
        return {
          success: true,
          command: "domain create",
          workspace: root,
          domain: result.slug,
          dir: result.relativeDir,
          created: [...result.created],
          existing: [...result.existing],
        };
      },
    };
  },
});

const createDocCommand = command(
  "create-doc",
  "Create an adr, question, or workflow document in a domain",
  createDocOptions,
  {
    kind: "mutation",
    prepare: async (
      options: CreateDocOptions,
      context: InvocationContext,
    ): Promise<PreparedMutation> => {
      const root = rootOf(options.workspace, context);
      const slug = requireSlug(options.domain);
      const type = requireDocType(options.type);
      const plan = planDomainDoc(root, slug, {
        type,
        title: options.title,
        ...(options.description === undefined ? {} : { description: options.description }),
      });
      const preview = {
        command: "domain create-doc",
        workspace: root,
        domain: plan.slug,
        type: plan.type,
        name: plan.name,
        path: plan.relativePath,
        create: previewWrites(root, plan.writes),
        existing: [...plan.existing],
      };
      return {
        preview,
        commit: async (): Promise<JsonOutput> => {
          ensureWorkspace(root);
          const result = commitDomainDoc(root, slug, {
            type,
            title: options.title,
            ...(options.description === undefined ? {} : { description: options.description }),
          });
          return {
            success: true,
            command: "domain create-doc",
            workspace: root,
            domain: result.slug,
            type: result.type,
            name: result.name,
            path: result.relativePath,
            created: [...result.created],
            existing: [...result.existing],
          };
        },
      };
    },
  },
);

const domainCommand: BuiltinCommand = group("domain", "Manage domain knowledge", [
  listCommand,
  showCommand,
  createCommand,
  createDocCommand,
]);

export default domainCommand;
