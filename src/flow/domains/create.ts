import { mkdirSync, readdirSync, readFileSync, realpathSync, type Dirent } from "node:fs";
import path from "node:path";
import { atomicWrite, isMissingError, lstatOrUndefined, withLock } from "../files";
import { domainSkillDir, domainSkillRelativeDir, domainSkillSlug } from "./paths";
import { readContextMeta } from "./read";
import { renderContext, renderDomainDoc, renderDomainSkill, type DomainDocType } from "./templates";

export interface PlannedWrite {
  readonly path: string;
  readonly content: string;
}

export interface DomainScaffoldOptions {
  readonly name?: string;
  readonly description?: string;
}

export interface DomainScaffoldPlan {
  readonly slug: string;
  readonly dir: string;
  readonly relativeDir: string;
  readonly writes: readonly PlannedWrite[];
  readonly directories: readonly string[];
  readonly existing: readonly string[];
  readonly conflict?: string;
}

export interface DomainDocOptions {
  readonly type: DomainDocType;
  readonly title: string;
  readonly description?: string;
}

export interface DomainDocPlan {
  readonly slug: string;
  readonly dir: string;
  readonly relativeDir: string;
  readonly type: DomainDocType;
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
  readonly writes: readonly PlannedWrite[];
  readonly directories: readonly string[];
  readonly existing: readonly string[];
}

const relativePath = (root: string, target: string): string =>
  path.relative(root, target).split(path.sep).join("/");

// 目标必须落在工作区内，且最近已存在祖先（含软链接解析后）也在工作区内。
// 工作区根尚不存在时（首次 --workspace 指向新目录）只做词法校验：根下尚无任何可被软链接替换的路径。
const assertInsideWorkspace = (root: string, target: string): string => {
  const resolvedRoot = path.resolve(root);
  const full = path.resolve(target);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`目标不在工作区内，拒绝写入: ${target}`);
  }
  if (lstatOrUndefined(resolvedRoot) === undefined) return full;
  const rootReal = realpathSync(resolvedRoot);
  let ancestor = full;
  while (lstatOrUndefined(ancestor) === undefined) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  let ancestorReal: string;
  try {
    ancestorReal = realpathSync(ancestor);
  } catch {
    throw new Error(`无法解析目标路径，拒绝写入: ${target}`);
  }
  if (ancestorReal !== rootReal && !ancestorReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error(`目标解析到工作区外，拒绝写入: ${target}`);
  }
  return full;
};

const singleLine = (value: string): string => value.replace(/\s+/gu, " ").trim();

const numberedProblem = (name: string): string | null => {
  if (!name.trim()) return "缺少名称";
  if (/[\r\n]/u.test(name)) return "名称必须是单行";
  if (name.length > 89) return `名称共 ${name.length} 字，超过 89`;
  if (!/^\d{3}-.+/u.test(name)) return "名称必须是三位数字前缀";
  if (!/\p{Script=Han}/u.test(name)) return "名称必须包含中文标题";
  return null;
};

const titleProblem = (title: string): string | null => {
  if (title === "") return "缺少标题";
  if (/[\r\n]/u.test(title)) return "标题必须是单行";
  if (/[\\/]/u.test(title)) return "标题不能包含路径分隔符";
  if (!/\p{Script=Han}/u.test(title)) return "标题必须包含中文";
  return null;
};

const existingDirectories = (directory: string): Dirent[] => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) return [];
    throw error;
  }
};

const usedNumbers = (directory: string, type: DomainDocType): Set<number> => {
  const used = new Set<number>();
  for (const entry of existingDirectories(directory)) {
    const matches =
      type === "workflow"
        ? entry.isDirectory() && /^\d{3}-/u.test(entry.name)
        : entry.isFile() && entry.name !== "index.md" && /^\d{3}-.*\.md$/u.test(entry.name);
    if (!matches) continue;
    const digits = /^(\d{3})-/u.exec(entry.name)?.[1];
    if (digits !== undefined) used.add(Number(digits));
  }
  return used;
};

const nextNumber = (used: ReadonlySet<number>): number => {
  let number = 1;
  while (used.has(number)) number += 1;
  if (number > 999) throw new Error("编号超过 999，无法自动分配");
  return number;
};

const isFile = (target: string): boolean => {
  const stat = lstatOrUndefined(target);
  return stat !== undefined && stat.isFile();
};

const planWrite = (
  root: string,
  file: string,
  content: string,
  writes: PlannedWrite[],
  existing: string[],
): void => {
  const stat = lstatOrUndefined(file);
  if (stat !== undefined && !stat.isFile()) {
    throw new Error(`目标已存在且不是文件: ${relativePath(root, file)}`);
  }
  if (stat !== undefined) {
    existing.push(relativePath(root, file));
    return;
  }
  writes.push({ path: file, content });
};

export const planDomainScaffold = (
  root: string,
  slugInput: string,
  options: DomainScaffoldOptions = {},
): DomainScaffoldPlan => {
  const slug = domainSkillSlug(slugInput);
  const dir = domainSkillDir(root, slug);
  const relativeDir = domainSkillRelativeDir(slug);
  assertInsideWorkspace(root, dir);
  const stat = lstatOrUndefined(dir);
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isDirectory())) {
    return {
      slug,
      dir,
      relativeDir,
      writes: [],
      directories: [],
      existing: [],
      conflict: `已存在同名 skill 路径且不是目录: ${relativeDir}`,
    };
  }
  if (stat !== undefined && !isFile(path.join(dir, "CONTEXT.md"))) {
    return {
      slug,
      dir,
      relativeDir,
      writes: [],
      directories: [],
      existing: [],
      conflict: `已存在同名 skill 目录且不是领域文档: ${relativeDir}`,
    };
  }
  let existingMeta: { name?: string; description?: string } = {};
  try {
    existingMeta = readContextMeta(readFileSync(path.join(dir, "CONTEXT.md"), "utf8"));
  } catch {
    existingMeta = {};
  }
  const name = singleLine(options.name ?? existingMeta.name ?? slug);
  const description = singleLine(
    options.description ?? existingMeta.description ?? `${name} 的职责与术语，待补。`,
  );
  const skillDescription = singleLine(
    options.description ??
      existingMeta.description ??
      `${name} 领域指引：处理 ${name} 相关问题或维护领域文档时使用。`,
  );
  const writes: PlannedWrite[] = [];
  const existing: string[] = [];
  planWrite(
    root,
    path.join(dir, "SKILL.md"),
    renderDomainSkill({ slug, name, description: skillDescription, hasDocs: true }),
    writes,
    existing,
  );
  planWrite(
    root,
    path.join(dir, "CONTEXT.md"),
    renderContext({ name, description }),
    writes,
    existing,
  );
  return {
    slug,
    dir,
    relativeDir,
    writes,
    directories: [path.join(dir, "adr"), path.join(dir, "questions"), path.join(dir, "workflows")],
    existing,
  };
};

export const planDomainDoc = (
  root: string,
  slugInput: string,
  options: DomainDocOptions,
): DomainDocPlan => {
  const slug = domainSkillSlug(slugInput);
  const dir = domainSkillDir(root, slug);
  const relativeDir = domainSkillRelativeDir(slug);
  assertInsideWorkspace(root, dir);
  const contextStat = lstatOrUndefined(path.join(dir, "CONTEXT.md"));
  if (contextStat === undefined || !contextStat.isFile()) {
    throw new Error(`Domain not found: ${slug}（先运行 nnf domain create --domain ${slug}）`);
  }
  const title = singleLine(options.title.replace(/\.md$/u, ""));
  const titleIssue = titleProblem(title);
  if (titleIssue !== null) throw new Error(`标题不合法: ${titleIssue}`);
  const sectionName =
    options.type === "adr" ? "adr" : options.type === "question" ? "questions" : "workflows";
  const sectionDir = path.join(dir, sectionName);
  const number = nextNumber(usedNumbers(sectionDir, options.type));
  const name = `${String(number).padStart(3, "0")}-${title}`;
  const nameIssue = numberedProblem(name);
  if (nameIssue !== null) throw new Error(`文档名不合法: ${nameIssue}`);
  const file =
    options.type === "workflow"
      ? path.join(sectionDir, name, `${name}.md`)
      : path.join(sectionDir, `${name}.md`);
  const description = singleLine(options.description ?? "待补。");
  const writes: PlannedWrite[] = [];
  const existing: string[] = [];
  planWrite(root, file, renderDomainDoc(options.type, name, description), writes, existing);
  return {
    slug,
    dir,
    relativeDir,
    type: options.type,
    name,
    path: file,
    relativePath: relativePath(root, file),
    writes,
    directories: [],
    existing,
  };
};

export const applyDomainPlan = (
  root: string,
  plan: { readonly writes: readonly PlannedWrite[]; readonly directories: readonly string[] },
): string[] => {
  if (plan.writes.length === 0 && plan.directories.length === 0) return [];
  return withLock(root, (): string[] => {
    // 先校验全部目标再落盘，避免软链接越界或中途失败留下部分副作用。
    for (const directory of plan.directories) {
      const full = assertInsideWorkspace(root, directory);
      const stat = lstatOrUndefined(full);
      if (stat !== undefined && !stat.isDirectory()) {
        throw new Error(`目标已存在且不是目录: ${relativePath(root, full)}`);
      }
    }
    for (const write of plan.writes) {
      const full = assertInsideWorkspace(root, write.path);
      const stat = lstatOrUndefined(full);
      if (stat !== undefined && !stat.isFile()) {
        throw new Error(`目标已存在且不是文件: ${relativePath(root, full)}`);
      }
    }
    for (const directory of plan.directories) mkdirSync(directory, { recursive: true });
    const created: string[] = [];
    for (const write of plan.writes) {
      const full = assertInsideWorkspace(root, write.path);
      if (lstatOrUndefined(full) !== undefined) continue;
      atomicWrite(full, write.content);
      created.push(relativePath(root, full));
    }
    return created;
  });
};

export interface DomainCommitResult {
  readonly created: readonly string[];
}

// 编号分配与写入都在同一把锁内完成，避免并发拿到同一编号或覆盖首个写入。
export const commitDomainScaffold = (
  root: string,
  slugInput: string,
  options: DomainScaffoldOptions = {},
): DomainScaffoldPlan & DomainCommitResult => {
  const slug = domainSkillSlug(slugInput);
  return withLock(root, (): DomainScaffoldPlan & DomainCommitResult => {
    const plan = planDomainScaffold(root, slug, options);
    if (plan.conflict !== undefined) throw new Error(plan.conflict);
    return { ...plan, created: applyDomainPlan(root, plan) };
  });
};

export const commitDomainDoc = (
  root: string,
  slugInput: string,
  options: DomainDocOptions,
): DomainDocPlan & DomainCommitResult => {
  const slug = domainSkillSlug(slugInput);
  return withLock(root, (): DomainDocPlan & DomainCommitResult => {
    const plan = planDomainDoc(root, slug, options);
    return { ...plan, created: applyDomainPlan(root, plan) };
  });
};
