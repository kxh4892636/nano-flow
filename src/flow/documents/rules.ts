import fs from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";

export const AGENTS_DIR = ".agents";
export const PLANS_REL = ".agents/plans";
export const SKILLS_REL = ".agents/skills";
export const CONTEXT_MAP_NAME = "CONTEXT-MAP.md";
export const GUIDE_NAME = "GUIDE.md";
export const DOMAIN_PREFIX = "domain-";
export const PLAN_LIFECYCLES = ["active", "reference", "backup"] as const;
export type PlanLifecycle = (typeof PLAN_LIFECYCLES)[number];

const DOC_KINDS = ["context", "question", "adr", "workflow", "spec", "note", "skill"] as const;
export type DocKind = (typeof DOC_KINDS)[number];
const NOTE_STATUSES = ["pending", "in_progress", "blocked", "completed"] as const;
export const SPEC_STATUSES = ["pending", "in_progress", "completed"] as const;
const ADR_STATUSES = ["proposed", "accepted", "deprecated", "superseded"] as const;
const NAME_MAX_CHARS = 89;
const REASON_MAX_CHARS = 233;
const NEXT_STEP_MAX_CHARS = 233;
export const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PLAN_NAME = /^(\d{4}-\d{2}-\d{2})-(.+)$/u;
export const NUMBERED_NAME = /^(\d{3})-(.+)$/u;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HAN = /\p{Script=Han}/u;
const B = ["name", "description", "metadata"] as const;
const HEADER_KEYS: Readonly<Record<DocKind, readonly string[]>> = {
  skill: [...B],
  context: [...B, "relations"],
  question: B,
  adr: [...B, "status"],
  workflow: B,
  spec: ["id", ...B, "status"],
  note: [...B, "status", "reason", "related_noted", "next_step"],
};

export interface CheckLimits {
  specMaxBytes: number;
  noteMaxBytes: number;
  noteDescriptionMaxChars: number;
  planMaxNotes: number;
  contextMaxBytes: number;
  questionMaxBytes: number;
  adrMaxBytes: number;
  workflowMaxBytes: number;
  guideMaxBytes: number;
}
export const DEFAULT_CHECK_LIMITS: CheckLimits = {
  specMaxBytes: 34 * 1024,
  noteMaxBytes: 13 * 1024,
  noteDescriptionMaxChars: 144,
  planMaxNotes: 89,
  contextMaxBytes: 89 * 1024,
  questionMaxBytes: 13 * 1024,
  adrMaxBytes: 8 * 1024,
  workflowMaxBytes: 34 * 1024,
  guideMaxBytes: 21 * 1024,
};
export const normalizeLimits = (raw: unknown): CheckLimits => {
  const out: Record<string, number> = { ...DEFAULT_CHECK_LIMITS };
  if (isRecord(raw))
    for (const k of Object.keys(DEFAULT_CHECK_LIMITS))
      if (typeof raw[k] === "number" && Number.isFinite(raw[k]) && raw[k] > 0) out[k] = raw[k];
  return out as unknown as CheckLimits;
};
export const SIZE_LIMIT_KEY: Partial<Record<DocKind, keyof CheckLimits>> = {
  context: "contextMaxBytes",
  question: "questionMaxBytes",
  adr: "adrMaxBytes",
  workflow: "workflowMaxBytes",
  spec: "specMaxBytes",
  note: "noteMaxBytes",
};
export const SIZE_ADVICE: Partial<Record<DocKind, string>> = {
  note: "；单条 note 放不下时拆成多个独立 note（各自新的 NNN 编号）",
  question: "；单个 question 放不下时拆成多个独立 question 文件（各自新的 NNN 编号）",
  adr: "；单个 ADR 放不下时拆成多个独立 ADR 文件（各自新的 NNN 编号）",
  spec: "；请把细节下沉到 note 或领域文档，并在 spec.md 留指针",
  context: "；CONTEXT 上限足够大，请压缩，不拆分",
  workflow:
    "；workflow 放不下时按领域功能垂直划分子目录，把细节下沉到对应功能目录（不按 reference/scripts 水平分层），入口只留步骤",
};

export type Rec = Record<string, unknown>;
export type Fail = (rule: string, message: string) => void;
export type Issue = { path: string; rule: string; message: string };
export type ParsedDoc =
  | { kind: "missing" }
  | { kind: "invalid"; detail: string }
  | { kind: "ok"; data: Rec; body: string };
export type WriteOutcome = "written" | "unchanged" | "rejected";
export interface WorkspaceWriter {
  write(file: string, content: string): WriteOutcome;
  mkdir(dir: string): "created" | "exists" | "rejected";
}
export type PlannedFix = { rule: string; message: string };
type OkDoc = Extract<ParsedDoc, { kind: "ok" }>;
type PF = readonly PlannedFix[];
export type FixPlan = Omit<OkDoc, "kind"> & {
  content: string;
  renamedFrom: string;
  fixes: PF;
};

export const isRecord = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const describeError = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const relativePath = (r: string, t: string): string => relative(r, t).replaceAll("\\", "/");
export const isSingleLine = (v: string): boolean => !/[\r\n]/u.test(v);
export const collapseToSingleLine = (v: unknown): string =>
  String(v).replaceAll(/\s+/gu, " ").trim();
const ESC: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\t": "\\t" };
export const yamlEscape = (v: string): string =>
  v.replace(/\r?\n|[\r\\"\t]/g, (c) => ESC[c] ?? " ");
export const isValidDate = (v: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return !!m && new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)).toISOString().slice(0, 10) === v;
};
export const nameProblem = (kind: "domain" | "plan" | "numbered", v: string): string | null => {
  if (kind === "domain") return KEBAB.test(v) ? null : "domain 必须是 kebab-case";
  if (/[\\/]/u.test(v)) return "名称不能包含路径分隔符";
  if (kind === "plan") {
    const m = PLAN_NAME.exec(v);
    if (m && isValidDate(m[1]!) && HAN.test(m[2]!)) return null;
    return "Plan 目录名必须是 YYYY-MM-DD-中文工作名";
  }
  if (!v.trim()) return "缺少 name";
  if (!isSingleLine(v)) return "name 必须是单行";
  if (v.length > NAME_MAX_CHARS) return `name 共 ${v.length} 字，超过 ${NAME_MAX_CHARS}`;
  if (!NUMBERED_NAME.test(v)) return "name 必须是三位数字前缀，例如 001-标题";
  return HAN.test(v) ? null : "名称必须包含中文标题";
};
export const sortByName = (l: { readonly name: string }, r: { readonly name: string }): number => {
  const [lp, rp] = [Number(l.name.slice(0, 3)), Number(r.name.slice(0, 3))];
  if (Number.isFinite(lp) && Number.isFinite(rp) && lp !== rp) return lp - rp;
  return l.name < r.name ? -1 : l.name > r.name ? 1 : 0;
};

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const NUM_RE =
  /^[+-]?(?:0[xXoO][0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+|\.(?:inf|nan))$/i;
const UNSAFE_PLAIN = /^[|>[\]{}&*!%@`?,'"]|^[-:](?: |$)| #|: |:$/u;
const scalarFast = (s: string): unknown => {
  if (s === "true" || s === "false") return s === "true";
  if (s === "null" || s === "~") return null;
  if (/^(?:true|false|null)$/i.test(s)) return undefined;
  if (/^'[^']*'$/.test(s) || /^"[^"\\]*"$/.test(s)) return s.slice(1, -1);
  return UNSAFE_PLAIN.test(s) || NUM_RE.test(s) ? undefined : s;
};
// 扁平标量与单层数组快速路径；遇到嵌套、块标量或复杂语法回落 yaml.parse。
const parseYamlFast = (block: string): Rec | undefined => {
  const [out, lines]: [Rec, string[]] = [{}, block.split(/\r?\n/)];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim() || line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*)|())$/.exec(line);
    if (!m || Object.hasOwn(out, m[1]!)) return undefined;
    const [key, raw] = [m[1]!, (m[2] ?? "").trim()];
    let val: unknown = null;
    if (raw.startsWith("[")) {
      const inner = raw.endsWith("]") ? raw.slice(1, -1).trim() : null;
      if (inner === null || /[[\]{}\\]/.test(inner)) return undefined;
      val = inner ? inner.split(",").map((p) => (p.trim() ? scalarFast(p.trim()) : undefined)) : [];
      if ((val as unknown[]).includes(undefined)) return undefined;
    } else if (raw) val = scalarFast(raw);
    else if (/^[ \t]/.test(lines[i + 1] ?? "")) {
      const items: unknown[] = [];
      while (/^[ \t]/.test(lines[i + 1] ?? "")) {
        const im = /^[ \t]+-[ \t]+(.*)$/.exec(lines[++i] ?? "");
        const item = im ? scalarFast(im[1]!.trim()) : undefined;
        if (item === undefined) return undefined;
        items.push(item);
      }
      val = items;
    }
    if (val === undefined) return undefined;
    out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
};
export const parseFrontmatter = (content: string): ParsedDoc => {
  const m = content.startsWith("---") ? FM_RE.exec(content) : null;
  if (!m) return { kind: "missing" };
  const [block, body] = [m[1] ?? "", content.slice(m[0].length)];
  const fast = parseYamlFast(block);
  if (fast) return { kind: "ok", data: fast, body };
  try {
    const d: unknown = parseYaml(block);
    return isRecord(d)
      ? { kind: "ok", data: d, body }
      : { kind: "invalid", detail: "YAML 头必须是对象" };
  } catch (e) {
    return { kind: "invalid", detail: describeError(e) };
  }
};

const isPlainString = (v: string): boolean => {
  if (v === "") return false;
  try {
    const parsed: unknown = parseYaml(v);
    return typeof parsed === "string" && parsed === v;
  } catch {
    return false;
  }
};
const quoteVal = (v: string, q: string): string => {
  const eff = !q && !isPlainString(v) ? "'" : q;
  if (!eff) return v;
  return `${eff}${eff === "'" ? v.replaceAll("'", "''") : v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}${eff}`;
};
type FmFn = (lines: string[], i: number, end: number, rest: string) => boolean;
const isCont = (s: string): boolean => !s.trim() || /^[ \t]/u.test(s);
const editFmKey = (txt: string, key: string, fn: FmFn): string | null => {
  const m = txt.startsWith("---") ? FM_RE.exec(txt) : null;
  if (!m) return null;
  const [lines, re] = [(m[1] ?? "").split(/\r?\n/u), new RegExp(`^${key}:[ \\t]*(.*)$`, "u")];
  const i = lines.findIndex((l) => re.test(l));
  let end = i + 1;
  while (i !== -1 && end < lines.length && isCont(lines[end] ?? "")) end += 1;
  const rest = i === -1 ? "" : (re.exec(lines[i] ?? "")?.[1] ?? "").trim();
  return fn(lines, i, end, rest) ? `---\n${lines.join("\n")}\n---\n${txt.slice(m[0].length)}` : txt;
};
export const setFrontmatterScalar = (txt: string, key: string, val: string): string | null =>
  editFmKey(txt, key, (lines, i, end, rest) => {
    const q = rest[0] === "'" || rest[0] === '"' ? rest[0] : "";
    if (i === -1) lines.push(`${key}: ${quoteVal(val, "'")}`);
    else lines.splice(i, end - i, `${key}: ${quoteVal(val, q)}`);
    return true;
  });
export const removeFrontmatterKey = (txt: string, key: string): string | null =>
  editFmKey(txt, key, (lines, i, end) => (i === -1 ? false : (lines.splice(i, end - i), true)));

const FLOW_TOK = /'(?:''|[^'])*'|"(?:\\.|[^"\\])*"|[^,\r\n\s][^,\r\n]*/gu;
export const legacySpecId = (d: Rec): string | undefined => {
  const meta = d["metadata"];
  if (!isRecord(meta)) return undefined;
  const nanoFlow = meta["nanoFlow"];
  if (!isRecord(nanoFlow)) return undefined;
  const id = nanoFlow["id"];
  return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
};
const replaceItem = (raw: string, renames: ReadonlyMap<string, string>): string => {
  const m = /^(['"])([\s\S]*)\1$/u.exec(raw);
  if (m) {
    const [q, body] = [m[1]!, m[2]!];
    const unesc = q === "'" ? body.replaceAll("''", "'") : body.replaceAll(/\\(["\\])/gu, "$1");
    const to = renames.get(unesc);
    return to === undefined ? raw : quoteVal(to, q);
  }
  const to = renames.get(raw);
  return to === undefined ? raw : quoteVal(to, "");
};
// 仅替换 frontmatter 内 related_noted 区域的引用，不误改正文及其他头字段。
export const propagateRenames = (
  txt: string,
  renames: ReadonlyMap<string, string>,
): { content: string; changed: boolean } => {
  if (!renames.size) return { content: txt, changed: false };
  const next = editFmKey(txt, "related_noted", (lines, i, end) => {
    if (i === -1) return false;
    const seg = lines.slice(i, end).join("\n");
    const flow = /^(related_noted:[ \t\r\n]*\[)([\s\S]*)(\][ \t]*(?:#[^\r\n]*)?)$/u.exec(seg);
    const out = flow
      ? `${flow[1]}${flow[2]!.replace(FLOW_TOK, (tok) => {
          const m = /^(.*?)([ \t]*)$/u.exec(tok)!;
          return `${replaceItem(m[1]!, renames)}${m[2]!}`;
        })}${flow[3]}`
      : seg.replace(
          /^([ \t]*-[ \t]+)(.+?)([ \t]*)$/gmu,
          (_w, pre: string, item: string, post: string) =>
            `${pre}${replaceItem(item, renames)}${post}`,
        );
    return out === seg ? false : (lines.splice(i, end - i, ...out.split("\n")), true);
  });
  return next && next !== txt ? { content: next, changed: true } : { content: txt, changed: false };
};

const NUMBERED = new Set<DocKind>(["adr", "question", "note", "workflow"]);
const STAT: Partial<Record<DocKind, readonly string[]>> = {
  adr: ADR_STATUSES,
  spec: SPEC_STATUSES,
  note: NOTE_STATUSES,
};
// 批量规划确定性字段修复并只重解析一次。
export const planFieldFixes = (kind: DocKind, content: string, p: OkDoc, exp?: string): FixPlan => {
  const fixes: PlannedFix[] = [];
  let [next, renamedFrom] = [content, ""];
  const d = p.data;
  const apply = (rw: string | null, rule: string, message: string): boolean =>
    rw !== null && rw !== next ? ((next = rw), fixes.push({ rule, message }), true) : false;
  const set = (k: string, v: string, r: string, m: string): boolean =>
    apply(setFrontmatterScalar(next, k, v), r, m);
  const flds =
    kind === "note" ? ["name", "description", "reason", "next_step"] : ["name", "description"];
  for (const f of flds)
    if (typeof d[f] === "string" && !isSingleLine(d[f]))
      set(f, collapseToSingleLine(d[f]), "header", `${f} 多行合并为单行`);
  const { status, reason, name } = d;
  if (kind === "note" && status !== "blocked" && typeof reason === "string" && reason.trim())
    apply(removeFrontmatterKey(next, "reason"), "header", "非 blocked 的 note 去掉 reason");
  if (exp !== undefined && typeof name === "string") {
    const cur = isSingleLine(name) ? name : collapseToSingleLine(name);
    if (cur !== exp && set("name", exp, "name", `name 对齐文件名为 ${exp}（原 ${cur}）`))
      renamedFrom = cur;
  }
  const rep = fixes.length ? parseFrontmatter(next) : null;
  return rep?.kind === "ok"
    ? { content: next, data: rep.data, body: rep.body, renamedFrom, fixes }
    : { content, data: p.data, body: p.body, renamedFrom: "", fixes: [] };
};

const headerLine = (
  d: Rec,
  key: string,
  max: number,
  req: boolean,
  hdr: (m: string) => void,
): void => {
  const v = d[key];
  if (v === undefined || v === null || v === "") return req ? hdr(`缺少 ${key}`) : undefined;
  if (typeof v !== "string") hdr(`${key} 必须是字符串`);
  else if (!isSingleLine(v)) hdr(`${key} 必须是单行`);
  else if (v.length > max) hdr(`${key} 共 ${v.length} 字，超过 ${max}`);
};
const validateNoteHeaders = (d: Rec, hdr: (m: string) => void): void => {
  const { status, reason, related_noted: rel } = d;
  if (status === "blocked") headerLine(d, "reason", REASON_MAX_CHARS, true, hdr);
  else if (reason !== undefined && reason !== null && reason !== "")
    hdr("只有 blocked 的 note 才写 reason");
  headerLine(d, "next_step", NEXT_STEP_MAX_CHARS, status !== "completed", hdr);
  if (
    rel !== undefined &&
    rel !== null &&
    (!Array.isArray(rel) || rel.some((i) => typeof i !== "string"))
  )
    hdr("related_noted 必须是 name 字符串数组");
};
const validateSpecId = (d: Rec, fail: Fail): void => {
  const { id } = d;
  const bad = (m: string): void => fail("id", m);
  if (id === undefined || id === null || id === "") return bad("缺少 id（Plan 稳定标识 UUID）");
  if (typeof id !== "string") return bad("id 必须是字符串");
  if (!isSingleLine(id)) return bad("id 必须是单行");
  if (!UUID_RE.test(id)) bad("id 必须是 UUID");
  const legacy = legacySpecId(d);
  if (legacy !== undefined && legacy.toLowerCase() !== id.toLowerCase())
    bad(`metadata.nanoFlow.id 与顶层 id 不一致（顶层 ${id}，旧 ${legacy}）`);
};
// 校验 YAML 头全部字段；返回 false 表示 name 严重缺失/非单行应跳过后续校验。
export const validateDocHeaders = (k: DocKind, d: Rec, lim: CheckLimits, fail: Fail): boolean => {
  const has = (v: unknown): boolean => v !== undefined && v !== null;
  const hdr = (m: string): void => fail("header", m);
  for (const key of Object.keys(d))
    if (!HEADER_KEYS[k].includes(key)) hdr(`未知头字段 ${key}；自由扩展请放进 metadata`);
  const { name, description: desc, metadata: meta, status } = d;
  if (typeof name !== "string" || !name.trim()) return (hdr("缺少 name"), false);
  if (!isSingleLine(name)) return (hdr("name 必须是单行"), false);
  const numProb = NUMBERED.has(k) ? nameProblem("numbered", name) : null;
  if (numProb) fail(numProb === "名称必须包含中文标题" ? "name" : "header", numProb);
  else if (!NUMBERED.has(k) && name.length > NAME_MAX_CHARS)
    hdr(`name 共 ${name.length} 字，超过 ${NAME_MAX_CHARS}`);
  if (typeof desc !== "string" || !desc.trim()) hdr("缺少 description");
  else headerLine(d, "description", lim.noteDescriptionMaxChars, true, hdr);
  if (has(meta) && !isRecord(meta)) hdr("metadata 必须是对象");
  const valid = STAT[k];
  if (
    valid &&
    (k !== "adr" || has(status)) &&
    (typeof status !== "string" || !valid.includes(status))
  )
    hdr(`${k === "adr" ? "ADR" : k} status 必须是 ${valid.join(" | ")}`);
  if (k === "spec") validateSpecId(d, fail);
  if (k === "note") validateNoteHeaders(d, hdr);
  return true;
};

const ensureInside = (rootReal: () => string, target: string): string => {
  const [r, rp] = [rootReal(), fs.realpathSync(target)];
  return rp === r || rp.startsWith(`${r}${sep}`) ? "" : "目标解析到工作区外，拒绝写入";
};
// 带 rootReal 与目录校验缓存的工作区原子写器，防越界与半截写。
export const createWorkspaceWriter = (rootDir: string, onErr: Fail): WorkspaceWriter => {
  const [root, verified] = [resolve(rootDir), new Set<string>()];
  let rootReal: string | null = null;
  const real = (): string => (rootReal ??= fs.realpathSync(root));
  const reject = (file: string, m: string): "rejected" => (onErr(file, m), "rejected");
  const ensureDir = (dir: string): string => {
    if (verified.has(dir)) return "";
    let anc = dir;
    while (!fs.lstatSync(anc, { throwIfNoEntry: false })) {
      const parent = dirname(anc);
      if (parent === anc) break;
      anc = parent;
    }
    const outside = ensureInside(real, anc);
    if (outside) return outside;
    fs.mkdirSync(dir, { recursive: true });
    const after = ensureInside(real, dir);
    if (after) return after;
    verified.add(dir);
    return "";
  };
  return {
    mkdir: (dir: string): "created" | "exists" | "rejected" => {
      const full = resolve(dir);
      if (!full.startsWith(`${root}${sep}`)) return reject(dir, "目标不在工作区内，拒绝写入");
      try {
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat) return stat.isDirectory() ? "exists" : reject(dir, "目标已存在且不是目录");
        const outside = ensureDir(full);
        return outside ? reject(dir, outside) : "created";
      } catch (e) {
        return reject(dir, `写入失败: ${describeError(e)}`);
      }
    },
    write: (file: string, content: string): WriteOutcome => {
      const full = resolve(file);
      if (!full.startsWith(`${root}${sep}`)) return reject(file, "目标不在工作区内，拒绝写入");
      let tmp = "";
      try {
        const dir = dirname(full);
        const outside = ensureDir(dir);
        if (outside) return reject(file, outside);
        if (fs.existsSync(full)) {
          const fileOutside = ensureInside(real, full);
          if (fileOutside) return reject(file, "目标文件解析到工作区外，拒绝写入");
          if (fs.readFileSync(full, "utf8") === content) return "unchanged";
        }
        tmp = `${full}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, content, "utf8");
        fs.renameSync(tmp, full);
        return "written";
      } catch (e) {
        if (tmp) fs.rmSync(tmp, { force: true });
        return reject(file, `写入失败: ${describeError(e)}`);
      }
    },
  };
};
