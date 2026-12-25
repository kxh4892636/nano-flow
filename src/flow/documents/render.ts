import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isRecord, KEBAB, relativePath, sortByName, type Issue } from "./rules";

export const GENERATED_MARKER = "<!-- 由 nnf check 生成，请勿手改 -->";
type Named = { name: string; description: string };
export type NumberedDocInput = Named & { fileName: string; status?: string | undefined };
export type NoteRowInput = NumberedDocInput & {
  status: string;
  reason?: string | undefined;
  nextStep?: string | undefined;
  related: readonly string[];
};
export type ContextDocInput = Named & {
  domain: string;
  file: string;
  data: Record<string, unknown>;
};
export type DomainRelation = { from: string; to: string; description: string };
export type TrackedRange = { kind: "missing" | "invalid" } | { kind: "found"; start: number };
export type SyncOut = { content: string; changed: boolean };

const ORDER = ["blocked", "in_progress", "pending", "completed"];
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const prio = (s: string): number => ORDER.indexOf(s) + 1 || 99;
// 仅转义会破坏 Markdown 链接的 ASCII 字符，保留中文等非 ASCII 字符可读。
export const linkTarget = (file: string): string =>
  file.replace(/[^!-~]|["%<>[\]\\^`{|}]/g, (c) =>
    c.charCodeAt(0) > 0x7f ? c : `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
export const normalizeCell = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v).replaceAll("|", "\\|").replaceAll(/\s+/gu, " ").trim()
    : "";
const norm = normalizeCell;
const link = (n: string, f: string): string => `[${norm(n)}](${linkTarget(f)})`;
const table = (head: readonly string[], rows: readonly (readonly string[])[], title = ""): string =>
  `${title ? `${title}\n\n` : ""}${GENERATED_MARKER}\n\n| ${head.join(" | ")} |\n| ${head.map(() => "---").join(" | ")} |${rows.map((r) => `\n| ${r.join(" | ")} |`).join("")}`;
const noteRow = (n: NoteRowInput, full: boolean): string[] => {
  const rel = n.related.length ? n.related.map(norm).join(", ") : "—";
  const ex = full ? [n.status, n.reason ? norm(n.reason) : "—", norm(n.nextStep ?? "—")] : [];
  return [link(n.name, n.fileName), norm(n.description), ...ex, rel];
};
export const renderTracked = (notes: readonly NoteRowInput[]): string => {
  const xs = notes
    .filter((n) => n.status !== "completed")
    .sort((l, r) => prio(l.status) - prio(r.status) || sortByName(l, r));
  return table(
    ["Name", "Description", "Status", "Reason", "Next Step", "Related Note"],
    xs.map((n) => noteRow(n, true)),
  );
};
export const renderNotesIndex = (notes: readonly NoteRowInput[]): string => {
  const rows = [...notes].sort(sortByName).map((n) => noteRow(n, false));
  return table(["Name", "Description", "Related Note"], rows, "# Notes Index");
};
export const checkRelatedSection = (root: string, f: string, body: string, err: Issue[]): void => {
  const fail = (message: string): void =>
    void err.push({ path: relativePath(root, f), rule: "related", message });
  const hits = [...body.matchAll(/^## 相关\s*$/gmu)];
  if (!hits[0]) return;
  if (hits.length > 1) fail("只允许一个「## 相关」段");
  const after = body.slice(hits[0].index! + hits[0][0].length);
  if (/^#{2,6} /mu.test(after)) fail("「## 相关」必须是最后一个章节");
  const lines = after
    .split(/^## /mu)[0]!
    .split(/\r?\n/u)
    .flatMap((l) => (l.trim() ? [l.trim()] : []));
  if (!lines.length) return fail("「## 相关」不能为空");
  const base = dirname(f);
  for (const line of lines) {
    const m = /^-\s*\[([^\]]+)\]\(([^)\s]+)\)\s+—\s+(.+)$/u.exec(line);
    if (!m) fail(`相关条目必须是「- [标题](相对.md) — 原因」：${line}`);
    else {
      const [target, reason, raw] = [m[2]!, m[3]!, m[2]!.split("#")[0]!];
      if (!raw.endsWith(".md")) fail(`相关链接只允许 .md：${target}`);
      let dec = raw;
      try {
        dec = decodeURI(raw);
      } catch {
        /* 非法 % 序列按原文交存在性校验报错 */
      }
      if (!existsSync(resolve(base, dec))) fail(`相关链接目标不存在：${target}`);
      if (!reason.trim()) fail(`相关链接缺少原因：${target}`);
    }
  }
};
export const findTrackedRange = (txt: string, r: string, f: string, e: Issue[]): TrackedRange => {
  const bad = (m: string): TrackedRange => (
    e.push({ path: relativePath(r, f), rule: "spec", message: m }),
    { kind: "invalid" }
  );
  const hits = [...txt.matchAll(/^## 追踪 Note\s*$/gm)];
  if (hits.length > 1) return bad("只允许一个「## 追踪 Note」章节");
  if (!hits[0]) return { kind: "missing" };
  const start = hits[0].index!;
  return /^#{2,6} /m.test(txt.slice(start + hits[0][0].length))
    ? bad("「## 追踪 Note」必须是最后一个章节")
    : { kind: "found", start };
};
export const syncTrackedSection = (
  t: string,
  ns: readonly NoteRowInput[],
  r: string,
  f: string,
  e: Issue[],
): SyncOut => {
  const range = findTrackedRange(t, r, f, e);
  if (range.kind === "invalid") return { content: t, changed: false };
  const body = `## 追踪 Note\n\n${renderTracked(ns)}\n`;
  const next =
    range.kind === "found"
      ? `${t.slice(0, range.start)}${body}`
      : `${t.replace(/\s+$/u, "")}\n\n${body}`;
  return { content: next, changed: next !== t };
};
export const validateRelations = (
  r: string,
  s: readonly ContextDocInput[],
  c: readonly ContextDocInput[],
  e: Issue[],
  checkTargets = true,
): DomainRelation[] => {
  const byDom = new Map(c.map((x) => [x.domain, x]));
  const [rels, seen]: [DomainRelation[], Set<string>] = [[], new Set()];
  for (const ctx of s) {
    const dec = ctx.data["relations"];
    if (dec === undefined || dec === null) continue;
    const bad = (rule: string, message: string): void =>
      void e.push({ path: relativePath(r, ctx.file), rule, message });
    if (!Array.isArray(dec)) bad("header", "relations 必须是数组");
    else
      for (const rel of dec) {
        if (!isRecord(rel)) bad("relation", "relation 必须是对象");
        else {
          const { to, description: d } = rel;
          if (typeof to !== "string" || !KEBAB.test(to))
            bad("relation", "relation.to 必须是 kebab-case 域名");
          else if (typeof d !== "string" || !d.trim())
            bad("relation", "relation.description 不能为空");
          else if (checkTargets && !byDom.has(to))
            bad("relation", `relation.to 指向不存在的域 ${to}`);
          else if (seen.has(`${ctx.domain}->${to}`))
            bad("relation", `关系 ${ctx.domain}->${to} 重复定义`);
          else {
            seen.add(`${ctx.domain}->${to}`);
            rels.push({
              from: ctx.name,
              to: checkTargets ? byDom.get(to)!.name : to,
              description: d,
            });
          }
        }
      }
  }
  return rels.sort((l, x) => cmp(l.from, x.from) || cmp(l.to, x.to));
};
export const renderContextMap = (
  r: string,
  agentsDir: string,
  c: readonly ContextDocInput[],
  e: Issue[],
): string => {
  const key = (domain: string): string => (domain === "common" ? "" : domain);
  const sorted = [...c].sort((l, x) => cmp(key(l.domain), key(x.domain)));
  const fmtC = (x: ContextDocInput): string =>
    `- [${norm(x.name)}](./${relativePath(agentsDir, x.file)}) - ${norm(x.description)}`;
  const fmtR = (x: DomainRelation): string =>
    `- **${norm(x.from)} → ${norm(x.to)}**：${norm(x.description)}`;
  const cTxt = sorted.length ? sorted.map(fmtC).join("\n") : "（暂无业务域）";
  const rels = validateRelations(r, sorted, c, e);
  const rTxt = rels.length ? rels.map(fmtR).join("\n") : "（暂无关系）";
  return `---\nname: Context Map\ndescription: 领域索引与关系。\n---\n\n# Context Map\n\n${GENERATED_MARKER}\n\n## Contexts\n\n${cTxt}\n\n## Relationships\n\n${rTxt}\n`;
};
const linkIndex = (title: string, xs: readonly NumberedDocInput[], st = false): string => {
  const row = (i: NumberedDocInput): string[] => [
    link(i.name, i.fileName),
    norm(i.description),
    ...(st ? [i.status ?? "—"] : []),
  ];
  return table(
    st ? ["Name", "Description", "Status"] : ["Name", "Description"],
    xs.map(row),
    title,
  );
};
export const renderQuestionsIndex = (xs: readonly NumberedDocInput[]): string =>
  linkIndex("# Questions", xs);
export const renderAdrIndex = (xs: readonly NumberedDocInput[]): string =>
  linkIndex("# ADR", xs, true);
export const renderWorkflowsIndex = (xs: readonly NumberedDocInput[]): string =>
  linkIndex("# Workflows", xs);
