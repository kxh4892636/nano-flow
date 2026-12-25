import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { checkWorkspace } from "../documents";
import { atomicWrite, withLock } from "../files";
import { rewriteWorkspaceLinks, type LinkChange, type RewriteReport } from "../links";
import {
  ensureWorkspace,
  lifecycles,
  resolvePlan,
  type Lifecycle,
  type PlanRef,
} from "../workspace";
import {
  collapseToSingleLine,
  parseFrontmatter,
  removeFrontmatterKey,
  setFrontmatterScalar,
} from "./frontmatter";
import {
  isNoteStatus,
  listNoteFiles,
  readNoteDetail,
  relativePosix,
  resolveNoteName,
  type NoteDetail,
  type NoteSummary,
} from "./notes";
import { findDuplicatePlanIds } from "./plan-id";
import {
  defaultNoteDescription,
  defaultPlanDescription,
  planTitleOf,
  renderNote,
  renderNotesIndex,
  renderPlanSpec,
  validateNoteName,
  validatePlanName,
} from "./templates";

export interface PlanCreatePreview {
  readonly plan: PlanRef;
  readonly files: readonly string[];
}

export interface NoteCreateInput {
  readonly name?: string;
  readonly title?: string;
  readonly description?: string;
}

export interface NoteCreatePreview {
  readonly plan: PlanRef;
  readonly name: string;
  readonly description: string;
  readonly file: string;
  readonly autoNumbered: boolean;
  readonly title?: string;
}

export interface NoteUpdateInput {
  readonly status?: string;
  readonly reason?: string;
  readonly description?: string;
  readonly nextStep?: string;
}

export interface NoteUpdatePreview {
  readonly plan: PlanRef;
  readonly note: NoteDetail;
  readonly content: string;
  readonly changed: readonly string[];
}

export interface PlanMovePreview {
  readonly from: PlanRef;
  readonly to: PlanRef;
  readonly links: RewriteReport;
}

export type CheckSummary = {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly changed: readonly string[];
};

const planSelector = (plan: PlanRef): string => (plan.id !== "" ? plan.id : plan.name);

const runPlanCheck = (root: string, plan: PlanRef): CheckSummary => {
  const report = checkWorkspace(root, { plan: planSelector(plan), fix: true });
  return { errors: report.errors, warnings: report.warnings, changed: report.changed };
};

export const requireLifecycle = (value: string): Lifecycle => {
  if (!(lifecycles as readonly string[]).includes(value))
    throw new Error(`Lifecycle must be one of ${lifecycles.join(" | ")}: ${value}`);
  return value as Lifecycle;
};

export const previewPlanCreate = (root: string, name: string): PlanCreatePreview => {
  validatePlanName(name);
  const dir = path.join(root, ".agents", "plans", "active", name);
  if (existsSync(dir)) throw new Error(`Plan already exists: ${relativePosix(root, dir)}`);
  const plan: PlanRef = { id: randomUUID(), name, lifecycle: "active", dir };
  return {
    plan,
    files: [
      relativePosix(root, path.join(dir, "spec.md")),
      relativePosix(root, path.join(dir, "notes_index.md")),
    ],
  };
};

export const createPlan = (
  root: string,
  preview: PlanCreatePreview,
  description?: string,
): PlanRef =>
  withLock(root, (): PlanRef => {
    ensureWorkspace(root);
    const { plan } = preview;
    if (existsSync(plan.dir))
      throw new Error(`Plan already exists: ${relativePosix(root, plan.dir)}`);
    if (findDuplicatePlanIds(root).some((item): boolean => item.id === plan.id))
      throw new Error(`Duplicate plan id: ${plan.id}`);
    const title = planTitleOf(plan.name);
    const desc =
      description === undefined || description.trim() === ""
        ? defaultPlanDescription(title)
        : collapseToSingleLine(description);
    mkdirSync(plan.dir, { recursive: true });
    atomicWrite(
      path.join(plan.dir, "spec.md"),
      renderPlanSpec({ id: plan.id, title, description: desc }),
    );
    atomicWrite(path.join(plan.dir, "notes_index.md"), renderNotesIndex());
    return plan;
  });

const allocateNoteName = (planDir: string, title: string): string => {
  const used = new Set<number>();
  for (const file of listNoteFiles(planDir)) used.add(Number(file.slice(0, 3)));
  let index = 1;
  while (used.has(index)) index += 1;
  return `${String(index).padStart(3, "0")}-${title}`;
};

export const previewNoteCreate = (
  root: string,
  planRef: string,
  input: NoteCreateInput,
): NoteCreatePreview => {
  const plan = resolvePlan(root, planRef);
  const explicitName = input.name?.replace(/\.md$/u, "").trim();
  const autoNumbered = explicitName === undefined || explicitName === "";
  let title: string | undefined;
  if (autoNumbered) {
    title = input.title?.replace(/\.md$/u, "").trim();
    if (title === undefined || title === "") throw new Error("name or title is required");
  }
  const name =
    autoNumbered && title !== undefined ? allocateNoteName(plan.dir, title) : explicitName!;
  validateNoteName(name);
  const file = path.join(plan.dir, `${name}.md`);
  if (!autoNumbered && existsSync(file))
    throw new Error(`Note already exists: ${relativePosix(root, file)}`);
  const description =
    input.description === undefined || input.description.trim() === ""
      ? defaultNoteDescription()
      : collapseToSingleLine(input.description);
  return {
    plan,
    name,
    description,
    file,
    autoNumbered,
    ...(title === undefined ? {} : { title }),
  };
};

export const createNote = (
  root: string,
  preview: NoteCreatePreview,
): { readonly plan: PlanRef; readonly note: NoteDetail; readonly check: CheckSummary } =>
  withLock(root, () => {
    ensureWorkspace(root);
    const plan = resolvePlan(root, planSelector(preview.plan));
    let name = preview.name;
    if (preview.autoNumbered) {
      if (preview.title === undefined) throw new Error("Auto-numbered note is missing its title");
      name = allocateNoteName(plan.dir, preview.title);
    }
    const file = path.join(plan.dir, `${name}.md`);
    if (existsSync(file)) throw new Error(`Note already exists: ${relativePosix(root, file)}`);
    atomicWrite(file, renderNote({ name, description: preview.description }));
    const check = runPlanCheck(root, plan);
    return { plan, note: readNoteDetail(root, plan.dir, name), check };
  });

const applyNoteChanges = (
  content: string,
  input: NoteUpdateInput,
): { readonly content: string; readonly changed: readonly string[] } => {
  const parsed = parseFrontmatter(content);
  if (parsed === undefined) throw new Error("Note frontmatter is missing or invalid");
  const data = parsed.data;
  const currentStatus = typeof data["status"] === "string" ? data["status"] : "";
  const status = input.status ?? currentStatus;
  if (!isNoteStatus(status)) throw new Error(`Invalid note status: ${status}`);
  const changed: string[] = [];
  let next = content;
  const setField = (field: string, key: string, value: string): void => {
    next = setFrontmatterScalar(next, key, value);
    changed.push(field);
  };
  if (input.status !== undefined && input.status !== currentStatus)
    setField("status", "status", status);
  if (input.description !== undefined) {
    const description = collapseToSingleLine(input.description);
    if (description === "") throw new Error("description must not be empty");
    if (description !== (typeof data["description"] === "string" ? data["description"] : ""))
      setField("description", "description", description);
  }
  if (input.nextStep !== undefined) {
    const nextStep = collapseToSingleLine(input.nextStep);
    if (nextStep === "") {
      if (status !== "completed")
        throw new Error("next_step must not be empty unless status is completed");
      if (data["next_step"] !== undefined && data["next_step"] !== null) {
        next = removeFrontmatterKey(next, "next_step");
        changed.push("next_step");
      }
    } else if (nextStep !== (typeof data["next_step"] === "string" ? data["next_step"] : "")) {
      setField("next_step", "next_step", nextStep);
    }
  }
  const existingReason = typeof data["reason"] === "string" ? data["reason"].trim() : "";
  if (status === "blocked") {
    const reason = input.reason === undefined ? existingReason : collapseToSingleLine(input.reason);
    if (reason === "") throw new Error("Blocked note requires a non-empty --reason");
    if (reason !== existingReason || input.reason !== undefined)
      setField("reason", "reason", reason);
  } else {
    if (input.reason !== undefined && input.reason.trim() !== "")
      throw new Error("--reason is only allowed when status is blocked");
    if (existingReason !== "") {
      next = removeFrontmatterKey(next, "reason");
      changed.push("reason");
    }
  }
  return { content: next, changed };
};

export const previewNoteUpdate = (
  root: string,
  planRef: string,
  noteRef: string,
  input: NoteUpdateInput,
): NoteUpdatePreview => {
  const plan = resolvePlan(root, planRef);
  const note = readNoteDetail(root, plan.dir, noteRef);
  const computed = applyNoteChanges(note.content, input);
  return { plan, note, content: computed.content, changed: computed.changed };
};

export const updateNote = (
  root: string,
  planRef: string,
  noteRef: string,
  input: NoteUpdateInput,
): {
  readonly plan: PlanRef;
  readonly note: NoteDetail;
  readonly changed: readonly string[];
  readonly check: CheckSummary;
} =>
  withLock(root, () => {
    ensureWorkspace(root);
    const plan = resolvePlan(root, planRef);
    const note = readNoteDetail(root, plan.dir, noteRef);
    const computed = applyNoteChanges(note.content, input);
    const file = path.join(plan.dir, `${resolveNoteName(noteRef)}.md`);
    if (computed.changed.length > 0) atomicWrite(file, computed.content);
    const check = runPlanCheck(root, plan);
    return {
      plan,
      note: readNoteDetail(root, plan.dir, noteRef),
      changed: computed.changed,
      check,
    };
  });

export const previewPlanMove = (
  root: string,
  planRef: string,
  toLifecycle: string,
  newName?: string,
): PlanMovePreview => {
  const from = resolvePlan(root, planRef);
  const lifecycle = requireLifecycle(toLifecycle);
  const name = newName === undefined || newName.trim() === "" ? from.name : newName.trim();
  validatePlanName(name);
  const dir = path.join(root, ".agents", "plans", lifecycle, name);
  if (path.resolve(dir) === path.resolve(from.dir))
    throw new Error(`Plan is already at ${from.lifecycle}/${from.name}`);
  if (existsSync(dir)) throw new Error(`Destination already exists: ${relativePosix(root, dir)}`);
  const to: PlanRef = { id: from.id, name, lifecycle, dir };
  const links = rewriteWorkspaceLinks(root, [{ from: from.dir, to: dir }], { applied: false });
  assertNoNewBroken(root, links);
  return { from, to, links };
};

const assertNoNewBroken = (root: string, report: RewriteReport): void => {
  if (report.newBroken.length === 0) return;
  const detail = report.newBroken
    .map(
      (link): string =>
        `${relativePosix(root, link.file)}:${link.line} ${link.target} (${link.reason})`,
    )
    .join("; ");
  throw new Error(`Plan move would break links: ${detail}`);
};

const restoreMovedPlan = (preview: PlanMovePreview, written: readonly LinkChange[]): string[] => {
  const errors: string[] = [];
  try {
    renameSync(preview.to.dir, preview.from.dir);
  } catch (error) {
    errors.push(`rename back failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const change of [...written].reverse()) {
    try {
      atomicWrite(change.path, change.before);
    } catch (error) {
      errors.push(
        `restore ${change.path} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return errors;
};

export const movePlan = (
  root: string,
  preview: PlanMovePreview,
): {
  readonly plan: PlanRef;
  readonly links: RewriteReport;
  readonly check: CheckSummary;
} =>
  withLock(root, () => {
    ensureWorkspace(root);
    const current = resolvePlan(root, planSelector(preview.from));
    if (
      current.id !== preview.from.id ||
      path.resolve(current.dir) !== path.resolve(preview.from.dir)
    )
      throw new Error("Plan changed since preview; rerun nnf plan move");
    const toDir = path.join(root, ".agents", "plans", preview.to.lifecycle, preview.to.name);
    const to: PlanRef = {
      id: current.id,
      name: preview.to.name,
      lifecycle: preview.to.lifecycle,
      dir: toDir,
    };
    if (path.resolve(toDir) === path.resolve(current.dir))
      throw new Error(`Plan is already at ${to.lifecycle}/${to.name}`);
    if (existsSync(toDir))
      throw new Error(`Destination already exists: ${relativePosix(root, toDir)}`);
    const report = rewriteWorkspaceLinks(root, [{ from: current.dir, to: toDir }], {
      applied: false,
    });
    assertNoNewBroken(root, report);
    const effective: PlanMovePreview = { from: current, to, links: report };
    mkdirSync(path.dirname(toDir), { recursive: true });
    renameSync(current.dir, toDir);
    const written: LinkChange[] = [];
    try {
      for (const change of report.changes) {
        atomicWrite(change.newFile, change.after);
        written.push(change);
      }
      if (current.name !== to.name) {
        const specFile = path.join(toDir, "spec.md");
        const content = readFileSync(specFile, "utf8");
        atomicWrite(specFile, setFrontmatterScalar(content, "name", planTitleOf(to.name)));
      }
    } catch (error) {
      const rollbackErrors = restoreMovedPlan(effective, written);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        rollbackErrors.length === 0
          ? `Plan move failed and was rolled back: ${message}`
          : `Plan move failed; rollback incomplete (${rollbackErrors.join("; ")}): ${message}`,
        { cause: error },
      );
    }
    const check = runPlanCheck(root, to);
    return { plan: to, links: report, check };
  });

export type PlanJson = {
  readonly id: string;
  readonly name: string;
  readonly lifecycle: Lifecycle;
  readonly dir: string;
  readonly path: string;
};

export const planJson = (root: string, plan: PlanRef): PlanJson => ({
  id: plan.id,
  name: plan.name,
  lifecycle: plan.lifecycle,
  dir: plan.dir,
  path: relativePosix(root, plan.dir),
});

export type NoteSummaryJson = {
  readonly name: string;
  readonly description: string;
  readonly status: string;
  readonly reason?: string;
  readonly nextStep?: string;
  readonly relatedNoted: readonly string[];
  readonly file: string;
};

export const noteSummaryJson = (note: NoteSummary | NoteDetail): NoteSummaryJson => ({
  name: note.name,
  description: note.description,
  status: note.status,
  ...(note.reason === undefined ? {} : { reason: note.reason }),
  ...(note.nextStep === undefined ? {} : { nextStep: note.nextStep }),
  relatedNoted: note.relatedNoted,
  file: note.file,
});

export const parseSpecSummary = (
  content: string,
): { readonly name: string; readonly description: string; readonly status: string } => {
  const parsed = parseFrontmatter(content);
  const data = parsed?.data ?? {};
  return {
    name: typeof data["name"] === "string" ? data["name"] : "",
    description: typeof data["description"] === "string" ? data["description"] : "",
    status: typeof data["status"] === "string" ? data["status"] : "",
  };
};
