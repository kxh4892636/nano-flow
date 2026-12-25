import { command, group, option } from "../../cli/definition";
import { CliUsageError } from "../../cli/errors";
import type {
  BuiltinCommand,
  InvocationContext,
  JsonOutput,
  PreparedMutation,
  ValuesFromOptions,
} from "../../cli/types";
import { readNoteDetail, readNoteSummaries, relativePosix } from "../../flow/plans/notes";
import {
  createNote,
  noteSummaryJson,
  planJson,
  previewNoteCreate,
  previewNoteUpdate,
  updateNote,
  type NoteUpdateInput,
} from "../../flow/plans/operations";
import { resolvePlan, resolveWorkspace } from "../../flow/workspace";

const workspaceOption = option.string("workspace", "Workspace root directory", {
  placeholder: "dir",
});
const planOption = option.string("plan", "Plan stable id or directory name", {
  required: true,
  placeholder: "ref",
});
const noteOption = option.string("note", "Note name (NNN-中文标题)", {
  required: true,
  placeholder: "name",
});

const listOptions = [workspaceOption, planOption] as const;
const createOptions = [
  workspaceOption,
  planOption,
  option.string("title", "Chinese note title for auto-numbering", { placeholder: "title" }),
  option.string("name", "Note name (NNN-中文标题)", { placeholder: "name" }),
  option.string("description", "Note description", {}),
] as const;
const showOptions = [workspaceOption, planOption, noteOption] as const;
const updateOptions = [
  workspaceOption,
  planOption,
  noteOption,
  option.string("status", "Note status: pending | in_progress | blocked | completed", {
    placeholder: "status",
  }),
  option.string("reason", "Reason (required when blocked)", {}),
  option.string("description", "Note description", {}),
  option.string("next-step", "Next step", {}),
] as const;

type ListOptions = ValuesFromOptions<typeof listOptions>;
type CreateOptions = ValuesFromOptions<typeof createOptions>;
type ShowOptions = ValuesFromOptions<typeof showOptions>;
type UpdateOptions = ValuesFromOptions<typeof updateOptions>;

const rootOf = (workspace: string | undefined, context: InvocationContext): string =>
  resolveWorkspace(context.cwd, workspace);

const updateInput = (options: UpdateOptions): NoteUpdateInput => ({
  ...(options.status === undefined ? {} : { status: options.status }),
  ...(options.reason === undefined ? {} : { reason: options.reason }),
  ...(options.description === undefined ? {} : { description: options.description }),
  ...(options["next-step"] === undefined ? {} : { nextStep: options["next-step"] }),
});

const listCommand = command("list", "List notes in a plan", listOptions, {
  kind: "query",
  run: async (options: ListOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    const plan = resolvePlan(root, options.plan);
    return {
      workspace: root,
      plan: planJson(root, plan),
      notes: readNoteSummaries(root, plan.dir).map(noteSummaryJson),
    };
  },
});

const createCommand = command("create", "Create a note in a plan", createOptions, {
  kind: "mutation",
  prepare: async (
    options: CreateOptions,
    context: InvocationContext,
  ): Promise<PreparedMutation> => {
    const root = rootOf(options.workspace, context);
    if (options.name === undefined && options.title === undefined)
      throw new CliUsageError("Provide --title or --name");
    const preview = previewNoteCreate(root, options.plan, {
      ...(options.name === undefined ? {} : { name: options.name }),
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.description === undefined ? {} : { description: options.description }),
    });
    return {
      preview: {
        command: "note create",
        action: "note.create",
        workspace: root,
        plan: planJson(root, preview.plan),
        note: {
          name: preview.name,
          description: preview.description,
          file: relativePosix(root, preview.file),
        },
      },
      commit: async (): Promise<JsonOutput> => {
        const result = createNote(root, preview);
        return {
          success: true,
          command: "note create",
          action: "note.create",
          workspace: root,
          plan: planJson(root, result.plan),
          note: noteSummaryJson(result.note),
          committed: true,
          check: { ...result.check },
        };
      },
    };
  },
});

const showCommand = command("show", "Show a note", showOptions, {
  kind: "query",
  run: async (options: ShowOptions, context: InvocationContext): Promise<JsonOutput> => {
    const root = rootOf(options.workspace, context);
    const plan = resolvePlan(root, options.plan);
    const note = readNoteDetail(root, plan.dir, options.note);
    return {
      workspace: root,
      plan: planJson(root, plan),
      note: { ...noteSummaryJson(note), content: note.content },
    };
  },
});

const updateCommand = command("update", "Update a note", updateOptions, {
  kind: "mutation",
  prepare: async (
    options: UpdateOptions,
    context: InvocationContext,
  ): Promise<PreparedMutation> => {
    const root = rootOf(options.workspace, context);
    const input = updateInput(options);
    if (Object.keys(input).length === 0)
      throw new CliUsageError(
        "Specify at least one of --status, --reason, --description, --next-step",
      );
    const preview = previewNoteUpdate(root, options.plan, options.note, input);
    return {
      preview: {
        command: "note update",
        action: "note.update",
        workspace: root,
        plan: planJson(root, preview.plan),
        note: noteSummaryJson(preview.note),
        changed: [...preview.changed],
      },
      commit: async (): Promise<JsonOutput> => {
        const result = updateNote(root, options.plan, options.note, input);
        return {
          success: true,
          command: "note update",
          action: "note.update",
          workspace: root,
          plan: planJson(root, result.plan),
          note: noteSummaryJson(result.note),
          changed: [...result.changed],
          committed: true,
          check: { ...result.check },
        };
      },
    };
  },
});

const noteCommand: BuiltinCommand = group("note", "Manage notes inside plans", [
  listCommand,
  createCommand,
  showCommand,
  updateCommand,
]);

export default noteCommand;
