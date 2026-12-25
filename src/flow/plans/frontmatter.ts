import { parse as parseYaml } from "yaml";

export interface FrontmatterDocument {
  readonly data: Record<string, unknown>;
  readonly body: string;
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

const stripBom = (content: string): string =>
  content.startsWith("\uFEFF") ? content.slice(1) : content;

export const parseFrontmatter = (content: string): FrontmatterDocument | undefined => {
  const raw = stripBom(content);
  const match = FM_RE.exec(raw);
  if (match === null) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1] ?? "");
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return { data: parsed as Record<string, unknown>, body: raw.slice(match[0].length) };
};

export const trimString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

export const collapseToSingleLine = (value: string): string =>
  value.replaceAll(/\s+/gu, " ").trim();

// 只有 yaml 解析后仍是同一字符串时才可不加引号，覆盖 True/NULL/0x10/.inf 等隐式类型。
const needsQuote = (value: string): boolean => {
  if (!value || value !== value.trim()) return true;
  try {
    return parseYaml(value) !== value;
  } catch {
    return true;
  }
};
const quoteScalar = (value: string): string =>
  needsQuote(value) ? `'${value.replaceAll("'", "''")}'` : value;

const editFrontmatterKey = (
  content: string,
  key: string,
  edit: (lines: string[], start: number, end: number) => void,
): string => {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const raw = bom === "" ? content : content.slice(1);
  const match = FM_RE.exec(raw);
  if (match === null) return content;
  const lines = (match[1] ?? "").split(/\r?\n/u);
  const pattern = new RegExp(`^${key}:[ \\t]*(.*)$`, "u");
  const start = lines.findIndex((line: string): boolean => pattern.test(line));
  let end = start + 1;
  const isContinuation = (line: string): boolean => line.trim() === "" || /^[ \t]/u.test(line);
  while (start !== -1 && end < lines.length && isContinuation(lines[end] ?? "")) end += 1;
  edit(lines, start, end);
  return `${bom}---\n${lines.join("\n")}\n---\n${raw.slice(match[0].length)}`;
};

export const setFrontmatterScalar = (content: string, key: string, value: string): string => {
  if (/[\r\n\p{Cc}]/u.test(value))
    throw new Error(`Frontmatter value must be a single line without control characters: ${key}`);
  return editFrontmatterKey(content, key, (lines: string[], start: number, end: number): void => {
    const replacement = `${key}: ${quoteScalar(value)}`;
    if (start === -1) lines.push(replacement);
    else lines.splice(start, end - start, replacement);
  });
};

export const removeFrontmatterKey = (content: string, key: string): string =>
  editFrontmatterKey(content, key, (lines: string[], start: number, end: number): void => {
    if (start !== -1) lines.splice(start, end - start);
  });
