import { readdirSync, readFileSync, type Dirent } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { JsonValue } from "../../cli/types";
import { isMissingError, lstatOrUndefined } from "../files";
import {
  domainSkillDir,
  domainSkillName,
  domainSkillRelativeDir,
  domainsRoot,
  isDomainSlug,
} from "./paths";

export interface DomainSummary {
  readonly [key: string]: JsonValue;
  readonly slug: string;
  readonly skill: string;
  readonly name: string;
  readonly description: string;
  readonly dir: string;
  readonly docs: { readonly adr: number; readonly questions: number; readonly workflows: number };
}

export interface DomainEntry {
  readonly [key: string]: JsonValue;
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

export interface DomainRelation {
  readonly [key: string]: JsonValue;
  readonly to: string;
  readonly description: string;
}

export interface DomainDetail extends DomainSummary {
  readonly relations: readonly DomainRelation[];
  readonly metadata: Readonly<Record<string, JsonValue>> | null;
  readonly entries: {
    readonly adr: readonly DomainEntry[];
    readonly questions: readonly DomainEntry[];
    readonly workflows: readonly DomainEntry[];
  };
}

export interface DomainContextMeta {
  readonly name?: string;
  readonly description?: string;
  readonly relations?: readonly DomainRelation[];
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const relativePath = (root: string, target: string): string =>
  path.relative(root, target).split(path.sep).join("/");

const frontmatterOf = (content: string): Record<string, unknown> | undefined => {
  const body = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(body);
  if (match === null) return undefined;
  try {
    const parsed: unknown = parse(match[1] ?? "");
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const relationsOf = (raw: unknown): DomainRelation[] => {
  if (!Array.isArray(raw)) return [];
  const relations: DomainRelation[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { to, description } = item;
    if (typeof to === "string" && typeof description === "string") {
      relations.push({ to, description });
    }
  }
  return relations;
};

export const readContextMeta = (content: string): DomainContextMeta => {
  const data = frontmatterOf(content);
  if (data === undefined) return {};
  return {
    ...(typeof data["name"] === "string" ? { name: data["name"] } : {}),
    ...(typeof data["description"] === "string" ? { description: data["description"] } : {}),
    ...(Array.isArray(data["relations"]) ? { relations: relationsOf(data["relations"]) } : {}),
    ...(isRecord(data["metadata"])
      ? { metadata: data["metadata"] as Readonly<Record<string, JsonValue>> }
      : {}),
  };
};

const directoryEntries = (directory: string): Dirent[] => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) return [];
    throw error;
  }
};

const isNumbered = (name: string): boolean => /^\d{3}-/u.test(name);

const isFile = (directory: string, name: string): boolean => {
  const stat = lstatOrUndefined(path.join(directory, name));
  return stat !== undefined && stat.isFile();
};

const numberedFiles = (directory: string): string[] =>
  directoryEntries(directory)
    .filter(
      (entry: Dirent): boolean =>
        entry.isFile() &&
        entry.name !== "index.md" &&
        isNumbered(entry.name) &&
        entry.name.endsWith(".md"),
    )
    .map((entry: Dirent): string => entry.name)
    .sort();

const workflowDirs = (directory: string): string[] =>
  directoryEntries(directory)
    .filter((entry: Dirent): boolean => entry.isDirectory() && isNumbered(entry.name))
    .map((entry: Dirent): string => entry.name)
    .filter((name: string): boolean => isFile(path.join(directory, name), `${name}.md`))
    .sort();

const entryOf = (root: string, file: string, fallbackName: string): DomainEntry => {
  let meta: Record<string, unknown> | undefined;
  try {
    meta = frontmatterOf(readFileSync(file, "utf8"));
  } catch {
    meta = undefined;
  }
  const name =
    typeof meta?.["name"] === "string" && meta["name"].trim() !== "" ? meta["name"] : fallbackName;
  const description = typeof meta?.["description"] === "string" ? meta["description"] : "";
  return { name, description, path: relativePath(root, file) };
};

const sectionOf = (type: "adr" | "question" | "workflow"): string =>
  type === "adr" ? "adr" : type === "question" ? "questions" : "workflows";

const entriesOf = (
  root: string,
  dir: string,
  type: "adr" | "question" | "workflow",
): DomainEntry[] => {
  const sectionDir = path.join(dir, sectionOf(type));
  if (type === "workflow") {
    return workflowDirs(sectionDir).map((name: string): DomainEntry =>
      entryOf(root, path.join(sectionDir, name, `${name}.md`), name),
    );
  }
  return numberedFiles(sectionDir).map((file: string): DomainEntry =>
    entryOf(root, path.join(sectionDir, file), file.replace(/\.md$/u, "")),
  );
};

const contextPath = (dir: string): string => path.join(dir, "CONTEXT.md");

const summaryOf = (root: string, slug: string): DomainSummary => {
  const dir = domainSkillDir(root, slug);
  let meta: DomainContextMeta = {};
  try {
    meta = readContextMeta(readFileSync(contextPath(dir), "utf8"));
  } catch {
    meta = {};
  }
  return {
    slug,
    skill: domainSkillName(slug),
    name: meta.name?.trim() || slug,
    description: meta.description?.trim() || "",
    dir: domainSkillRelativeDir(slug),
    docs: {
      adr: numberedFiles(path.join(dir, "adr")).length,
      questions: numberedFiles(path.join(dir, "questions")).length,
      workflows: workflowDirs(path.join(dir, "workflows")).length,
    },
  };
};

export const listDomains = (root: string): DomainSummary[] => {
  const slugs = directoryEntries(domainsRoot(root))
    .filter((entry: Dirent): boolean => entry.isDirectory() && entry.name.startsWith("domain-"))
    .map((entry: Dirent): string => entry.name.slice("domain-".length))
    .filter(isDomainSlug)
    .filter((slug: string): boolean => {
      const stat = lstatOrUndefined(contextPath(domainSkillDir(root, slug)));
      return stat !== undefined && stat.isFile();
    })
    .sort((left: string, right: string): number => left.localeCompare(right));
  return slugs.map((slug: string): DomainSummary => summaryOf(root, slug));
};

export const readDomain = (root: string, slugInput: string): DomainDetail => {
  if (!isDomainSlug(slugInput)) throw new Error(`Domain slug must be kebab-case: ${slugInput}`);
  const dir = domainSkillDir(root, slugInput);
  const stat = lstatOrUndefined(contextPath(dir));
  if (stat === undefined || !stat.isFile()) throw new Error(`Domain not found: ${slugInput}`);
  const summary = summaryOf(root, slugInput);
  const meta = readContextMeta(readFileSync(contextPath(dir), "utf8"));
  const adr = entriesOf(root, dir, "adr");
  const questions = entriesOf(root, dir, "question");
  const workflows = entriesOf(root, dir, "workflow");
  return {
    ...summary,
    docs: { adr: adr.length, questions: questions.length, workflows: workflows.length },
    relations: meta.relations ?? [],
    metadata: meta.metadata ?? null,
    entries: { adr, questions, workflows },
  };
};
