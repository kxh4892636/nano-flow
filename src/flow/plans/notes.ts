import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PlanRef } from "../workspace";
import { parseFrontmatter, trimString } from "./frontmatter";

export const NOTE_FILE_NAME = /^\d{3}-.+\.md$/u;
const NOTE_STATUSES = ["pending", "in_progress", "blocked", "completed"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];
const PANEL_STATUSES = ["pending", "in_progress", "blocked"] as const;
export type PanelStatus = (typeof PANEL_STATUSES)[number];
const FIX_HINT = "，请运行 nnf check --fix 修复";

export type PanelNote = {
  readonly name: string;
  readonly status: PanelStatus;
  readonly description: string;
  readonly reason?: string;
  readonly nextStep?: string;
};

export type PlanSnapshot = {
  readonly planId: string;
  readonly planName: string;
  readonly planTitle?: string;
  readonly planPath: string;
  readonly notes: readonly PanelNote[];
  readonly etag: string;
};

export type NoteSummary = {
  readonly name: string;
  readonly description: string;
  readonly status: string;
  readonly reason?: string;
  readonly nextStep?: string;
  readonly relatedNoted: readonly string[];
  readonly file: string;
};

export type NoteDetail = NoteSummary & {
  readonly content: string;
};

export const relativePosix = (root: string, target: string): string =>
  path.relative(path.resolve(root), path.resolve(target)).split(path.sep).join("/");

export const isNoteStatus = (value: string): value is NoteStatus =>
  (NOTE_STATUSES as readonly string[]).includes(value);

const sortNoteNames = (left: string, right: string): number => {
  const [lp, rp] = [Number(left.slice(0, 3)), Number(right.slice(0, 3))];
  if (Number.isFinite(lp) && Number.isFinite(rp) && lp !== rp) return lp - rp;
  return left < right ? -1 : left > right ? 1 : 0;
};

export const listNoteFiles = (planDir: string): string[] => {
  let names: string[];
  try {
    names = readdirSync(planDir);
  } catch {
    return [];
  }
  return names.filter((name: string): boolean => NOTE_FILE_NAME.test(name)).sort(sortNoteNames);
};

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const parsePanelNote = (fileName: string, content: string | undefined): PanelNote | null => {
  const baseName = fileName.replace(/\.md$/u, "");
  let name = baseName;
  const bad = (reason: string): PanelNote => ({ name, status: "blocked", description: "", reason });
  if (content === undefined) return bad("无法读取文件头");
  const normalized = content.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return bad(`缺少 frontmatter${FIX_HINT}`);
  if (normalized.indexOf("\n---", 4) < 0) return bad(`frontmatter 未闭合${FIX_HINT}`);
  const parsed = parseFrontmatter(content);
  if (parsed === undefined) return bad(`frontmatter YAML 解析失败或不是对象${FIX_HINT}`);
  const data = parsed.data;
  const resolvedName = trimString(data["name"]);
  if (resolvedName !== undefined) name = resolvedName;
  const description = typeof data["description"] === "string" ? data["description"] : "";
  const status = data["status"];
  if (status === "completed") return null;
  if (typeof status !== "string" || !(PANEL_STATUSES as readonly string[]).includes(status))
    return bad(`status 无效${FIX_HINT}`);
  const reason = trimString(data["reason"]);
  const nextStep = trimString(data["next_step"]);
  return {
    name,
    status: status as PanelStatus,
    description,
    ...(reason === undefined ? {} : { reason }),
    ...(nextStep === undefined ? {} : { nextStep }),
  };
};

export const readPlanSnapshot = (root: string, plan: PlanRef): PlanSnapshot => {
  const specText = readText(path.join(plan.dir, "spec.md")) ?? "";
  const spec = parseFrontmatter(specText);
  const planTitle = spec === undefined ? undefined : trimString(spec.data["name"]);
  const notes: PanelNote[] = [];
  for (const fileName of listNoteFiles(plan.dir)) {
    const note = parsePanelNote(fileName, readText(path.join(plan.dir, fileName)));
    if (note !== null) notes.push(note);
  }
  const planPath = relativePosix(root, plan.dir);
  const etag = `W/"${createHash("sha1")
    .update(JSON.stringify([planPath, planTitle ?? "", notes]))
    .digest("base64url")}"`;
  return {
    planId: plan.id,
    planName: plan.name,
    ...(planTitle === undefined ? {} : { planTitle }),
    planPath,
    notes,
    etag,
  };
};

const summaryOf = (root: string, file: string, content: string): NoteSummary => {
  const baseName = path.basename(file).replace(/\.md$/u, "");
  const parsed = parseFrontmatter(content);
  const data = parsed?.data ?? {};
  const name = trimString(data["name"]) ?? baseName;
  const description = typeof data["description"] === "string" ? data["description"] : "";
  const status = typeof data["status"] === "string" ? data["status"] : "";
  const reason = trimString(data["reason"]);
  const nextStep = trimString(data["next_step"]);
  const relatedRaw = data["related_noted"];
  const relatedNoted = Array.isArray(relatedRaw)
    ? relatedRaw.filter((item: unknown): item is string => typeof item === "string")
    : [];
  return {
    name,
    description,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(nextStep === undefined ? {} : { nextStep }),
    relatedNoted,
    file: relativePosix(root, file),
  };
};

export const readNoteSummaries = (root: string, planDir: string): NoteSummary[] =>
  listNoteFiles(planDir)
    .map((fileName: string): NoteSummary | undefined => {
      const file = path.join(planDir, fileName);
      const content = readText(file);
      return content === undefined ? undefined : summaryOf(root, file, content);
    })
    .filter((item: NoteSummary | undefined): item is NoteSummary => item !== undefined);

export const resolveNoteName = (ref: string): string => {
  const raw = ref.trim();
  const name = raw.endsWith(".md") ? raw.slice(0, -3) : raw;
  if (!/^\d{3}-.+/u.test(name) || name.includes("/") || name.includes("\\"))
    throw new Error(`Invalid note name: ${ref}`);
  return name;
};

export const readNoteDetail = (root: string, planDir: string, ref: string): NoteDetail => {
  const name = resolveNoteName(ref);
  const file = path.join(planDir, `${name}.md`);
  const stat = (() => {
    try {
      return lstatSync(file);
    } catch {
      return undefined;
    }
  })();
  if (stat === undefined || !stat.isFile()) throw new Error(`Note not found: ${ref}`);
  const content = readFileSync(file, "utf8");
  return { ...summaryOf(root, file, content), content };
};
