import { spawnSync } from "node:child_process";
import fs, { type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import { compactDuplicateInlineLinks } from "../links";
import * as render from "./render";
import * as rules from "./rules";

export type CheckMode = "read" | "apply" | "dry";
export interface RunOptions {
  plan?: string;
  domain?: string;
  mode: CheckMode;
  limits?: Partial<rules.CheckLimits>;
  creating?: boolean;
}
export interface CheckReport {
  ok: boolean;
  errors: rules.Issue[];
  warnings: rules.Issue[];
  changed: string[];
}
type Kind = rules.DocKind;
type SSet = Set<string>;
type Issues = rules.Issue[];
type Cache = { mtimeMs: number; size: number; parsed: rules.ParsedDoc; raw: string };
type Loaded = ReturnType<typeof rules.planFieldFixes> & { orig: string };
type Note = render.NoteRowInput & { doc: Loaded; file: string; related: string[] };
interface Ctx {
  root: string;
  agentsDir: string;
  limits: rules.CheckLimits;
  mode: CheckMode;
  writer: rules.WorkspaceWriter;
  errors: Issues;
  warnings: Issues;
  changed: SSet;
  dirty: SSet | null | undefined;
  planIds: Map<string, string[]>;
}

const docCache = new Map<string, Cache>();
export const clearDocCache = (): void => {
  docCache.clear();
};
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const rel = (c: Ctx, f: string): string => rules.relativePath(c.root, f);
const add = (xs: Issues, root: string, f: string, rule: string, message: string): void =>
  void xs.push({ path: rules.relativePath(root, f), rule, message });
const err = (c: Ctx, f: string, r: string, m: string): void => add(c.errors, c.root, f, r, m);
const warn = (c: Ctx, f: string, r: string, m: string): void => add(c.warnings, c.root, f, r, m);
const markChanged = (c: Ctx, f: string): void => void c.changed.add(rel(c, f));
const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const applyContent = (
  c: Ctx,
  file: string,
  content: string,
  fixes: readonly rules.PlannedFix[],
): boolean => {
  const existing = readText(file);
  if (existing === content) return true;
  if (c.mode === "read") {
    if (!fixes.length) warn(c, file, "index", "内容需要更新（可用 --fix 更新）");
    else for (const fx of fixes) warn(c, file, fx.rule, `${fx.message}（可用 --fix 修复）`);
    markChanged(c, file);
    return true;
  }
  if (c.mode === "dry") {
    markChanged(c, file);
    return true;
  }
  const out = c.writer.write(file, content);
  if (out === "rejected") return false;
  if (out === "written") {
    docCache.delete(resolve(file));
    markChanged(c, file);
  }
  return true;
};
const readEntries = (dir: string, c: Ctx): Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return (err(c, dir, "read", `枚举失败: ${rules.describeError(e)}`), []);
  }
};
const readDoc = (c: Ctx, f: string, k: Kind, name?: string, defer = false): Loaded | null => {
  const fail = (r: string, m: string): void => err(c, f, r, m);
  if (!fs.existsSync(f)) return (fail("missing", "文件不存在"), null);
  const key = resolve(f);
  let cached: Cache;
  try {
    const { mtimeMs, size } = fs.statSync(key);
    const hit = docCache.get(key);
    if (hit?.mtimeMs === mtimeMs && hit.size === size) cached = hit;
    else {
      const raw = fs.readFileSync(key, "utf8");
      cached = { mtimeMs, size, parsed: rules.parseFrontmatter(raw), raw };
      if (docCache.size >= 4096) docCache.clear();
      docCache.set(key, cached);
    }
  } catch (e) {
    return (fail("read", `读取失败: ${rules.describeError(e)}`), null);
  }
  const p = cached.parsed;
  if (p.kind !== "ok") {
    const msg = p.kind === "missing" ? "缺少 YAML 头（--- ... ---）" : `YAML 头无效: ${p.detail}`;
    return (fail("header", msg), null);
  }
  const plan = rules.planFieldFixes(k, cached.raw, p, name);
  let doc: Loaded = {
    content: cached.raw,
    data: { ...p.data },
    body: p.body,
    renamedFrom: "",
    orig: cached.raw,
    fixes: [],
  };
  if (plan.fixes.length) {
    if (defer) doc = { ...plan, orig: cached.raw };
    else if (applyContent(c, f, plan.content, plan.fixes)) doc = { ...plan, orig: cached.raw };
  }
  if (!rules.validateDocHeaders(k, doc.data, c.limits, fail)) return null;
  if (k === "spec") {
    const legacy = rules.legacySpecId(doc.data);
    const top = strOf(doc.data["id"]);
    if (legacy !== undefined && top !== "" && legacy.toLowerCase() === top.toLowerCase())
      warn(c, f, "id", "metadata.nanoFlow.id 与顶层 id 相同，旧字段仍并存（可人工移除）");
  }
  if (k !== "spec" && k !== "note") render.checkRelatedSection(c.root, f, doc.body, c.errors);
  const limitKey = rules.SIZE_LIMIT_KEY[k];
  if (limitKey) {
    const limit = c.limits[limitKey];
    let size = Buffer.byteLength(doc.content, "utf8");
    if (size > limit) {
      const compact = compactDuplicateInlineLinks(doc.content);
      const compactSize = Buffer.byteLength(compact.content, "utf8");
      if (compact.changed && compactSize < size && compactSize <= limit) {
        const fixes = [
          { rule: "size", message: `无损压缩重复链接，${size} → ${compactSize} 字节` },
        ];
        if (applyContent(c, f, compact.content, fixes)) {
          doc.content = compact.content;
          size = compactSize;
        }
      }
    }
    if (size > limit) fail("size", `${size} 字节，超过 ${limit}${rules.SIZE_ADVICE[k] ?? ""}`);
  }
  return doc;
};
const readNamed = (c: Ctx, f: string, k: Kind, b: string, s: SSet, wf = false): Loaded | null => {
  const doc = readDoc(c, f, k, b);
  if (!doc) return null;
  const act = strOf(doc.data["name"]);
  if (act !== b)
    err(c, f, "name", `name 必须与${wf ? "目录/文件名" : "文件名"}一致：期望 ${b}，实际 ${act}`);
  if (s.has(act)) err(c, f, "name", `name 重复 ${act}`);
  return (s.add(act), doc);
};
const scanPlanNotes = (c: Ctx, dir: string): Note[] => {
  const [names, notes]: [SSet, Note[]] = [new Set(), []];
  for (const e of readEntries(dir, c)) {
    const f = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "artifacts") err(c, f, "layout", "Plan 内只允许 artifacts 子目录");
    } else if (e.name === "spec.md" || e.name === "notes_index.md" || e.name === "log.md") continue;
    else if (e.name === "story.md") warn(c, f, "legacy", "story.md 已并入 spec.md，可删除");
    else if (e.name.startsWith("spec-"))
      err(c, f, "name", "spec 不拆分；把细节移到 note 或领域文档，并在 spec.md 留下指针");
    else if (!e.name.endsWith(".md")) continue;
    else if (!/^\d{3}-.+\.md$/u.test(e.name))
      err(c, f, "name", "note 文件名必须是 NNN-中文标题.md");
    else {
      const doc = readNamed(c, f, "note", e.name.slice(0, -3), names);
      if (!doc) continue;
      const {
        name: rN,
        description: rD,
        status: rS,
        reason: rR,
        next_step: rX,
        related_noted: rL,
      } = doc.data;
      const related = Array.isArray(rL) ? rL.filter((i): i is string => typeof i === "string") : [];
      const [name, description, status] = [strOf(rN), strOf(rD), strOf(rS)];
      const [reason, nextStep, fileName] = [optStr(rR), optStr(rX), e.name];
      notes.push({
        name,
        description,
        status,
        reason,
        nextStep,
        related,
        fileName,
        file: f,
        doc,
      });
    }
  }
  return notes.sort(rules.sortByName);
};
const validateRelated = (c: Ctx, notes: readonly Note[]): void => {
  const renames = new Map<string, string>();
  for (const n of notes) if (n.doc.renamedFrom) renames.set(n.doc.renamedFrom, n.name);
  if (renames.size) {
    const sum = [...renames].map(([f, t]) => `${f} → ${t}`).join("、");
    for (const n of notes) {
      const mapped = n.related.map((i) => renames.get(i) ?? i);
      if (mapped.every((i, idx) => i === n.related[idx])) continue;
      const rep = rules.propagateRenames(n.doc.content, renames);
      if (!rep.changed) continue;
      const fixes = [{ rule: "related", message: `related_noted 随改名更新：${sum}` }];
      if (applyContent(c, n.file, rep.content, fixes)) {
        n.doc.content = rep.content;
        n.related = mapped;
        n.doc.data["related_noted"] = mapped;
      }
    }
  }
  const set = new Set(notes.map((n) => n.name));
  for (const n of notes)
    for (const r of n.related)
      if (r === n.name) err(c, n.file, "related", "related_noted 不能引用自身");
      else if (!set.has(r)) err(c, n.file, "related", `related_noted 引用了不存在的 note ${r}`);
};
// 合并 spec 字段修复、状态派生与 ## 追踪 Note 更新，最多写盘一次。
const syncSpec = (c: Ctx, spec: Loaded, f: string, notes: readonly Note[]): void => {
  const cur = spec.data["status"];
  const all = (s: string): boolean => notes.every((n) => n.status === s);
  const exp = all("pending") ? "pending" : all("completed") ? "completed" : "in_progress";
  const stErr = `spec 状态应为 ${exp}，实际为 ${typeof cur === "string" ? cur : (JSON.stringify(cur) ?? "undefined")}`;
  let [next, derived] = [spec.content, false];
  const fixes = [...spec.fixes];
  if (cur !== exp) {
    const ok = typeof cur === "string" && (rules.SPEC_STATUSES as readonly string[]).includes(cur);
    const rw = ok ? rules.setFrontmatterScalar(next, "status", exp) : null;
    if (rw !== null) {
      next = rw;
      derived = true;
      fixes.push({ rule: "status", message: `spec 状态按 note 派生改为 ${exp}` });
    } else err(c, f, "status", stErr);
  }
  const before = next;
  const tr = render.syncTrackedSection(next, notes, c.root, f, c.errors);
  next = tr.content;
  if (tr.changed && next !== before) fixes.push({ rule: "spec", message: "更新 ## 追踪 Note" });
  if (next === spec.orig) return;
  if (applyContent(c, f, next, fixes) && derived) spec.data["status"] = exp;
};
const isCand = (n: Note): boolean =>
  n.status === "pending" &&
  !n.description.startsWith("占位") &&
  Buffer.byteLength(n.doc.body.trim()) > 120;
const checkPacing = (c: Ctx, notes: readonly Note[], lc: rules.PlanLifecycle): void => {
  const cands = lc === "active" ? notes.filter(isCand) : [];
  if (!cands.length) return;
  c.dirty ??= collectDirtyPaths(c.root, rules.PLANS_REL);
  const pMsg = "note 仍是 pending，但工作区有未提交改动；第一次改正文前应置 in_progress";
  for (const n of cands) if (c.dirty?.has(rel(c, n.file))) warn(c, n.file, "pacing", pMsg);
};
const checkPlanIdDuplicate = (c: Ctx, spec: Loaded, f: string): void => {
  const id = spec.data["id"];
  if (typeof id !== "string" || !id.trim()) return;
  const list = c.planIds.get(id.trim().toLowerCase()) ?? [];
  const others = list.filter((p) => p !== rel(c, f));
  if (others.length) err(c, f, "id", `Plan 稳定 id 重复 ${id}（另见 ${others.join("、")}）`);
};
const scanPlan = (c: Ctx, dir: string, name: string, lc: rules.PlanLifecycle): void => {
  const prob = rules.nameProblem("plan", name);
  if (prob) return err(c, dir, "name", prob);
  const specFile = join(dir, "spec.md");
  const spec = readDoc(c, specFile, "spec", undefined, true);
  const notes = scanPlanNotes(c, dir);
  if (lc === "active" && notes.length > c.limits.planMaxNotes) {
    const m = `Plan 有 ${notes.length} 条 note，超过上限 ${c.limits.planMaxNotes}；调用 compress-notes 技能保鲜：合并同一交付单元的 note、删除已被证据覆盖的 note`;
    err(c, dir, "notes", m);
  }
  validateRelated(c, notes);
  checkPacing(c, notes, lc);
  if (spec) checkPlanIdDuplicate(c, spec, specFile);
  if (spec) syncSpec(c, spec, specFile, notes);
  applyContent(c, join(dir, "notes_index.md"), `${render.renderNotesIndex(notes)}\n`, [
    { rule: "index", message: "更新 notes_index.md" },
  ]);
};
type SecKind = "question" | "adr" | "workflow";
const scanSection = (c: Ctx, dir: string, kind: SecKind): render.NumberedDocInput[] => {
  if (!fs.existsSync(dir)) return [];
  const docs: (render.NumberedDocInput & { file: string })[] = [];
  const [names, isWf]: [SSet, boolean] = [new Set(), kind === "workflow"];
  for (const e of readEntries(dir, c)) {
    const tgt = join(dir, e.name);
    if (e.name === "index.md") continue;
    else if (e.name === "INDEX.md") err(c, dir, "index", "索引文件名必须是小写 index.md");
    else if (isWf && !e.isDirectory()) err(c, tgt, "layout", "workflow 必须是目录");
    else if (!isWf && (e.isDirectory() || !e.name.endsWith(".md")))
      err(c, tgt, "layout", e.isDirectory() ? "这里只允许文件" : "只允许 .md");
    else {
      const base = isWf ? e.name : e.name.slice(0, -3);
      const file = isWf ? join(tgt, `${base}.md`) : tgt;
      const doc = readNamed(c, file, kind, base, names, isWf);
      if (!doc) continue;
      const [name, description] = [strOf(doc.data["name"]), strOf(doc.data["description"])];
      const [fileName, status] = [isWf ? `${base}/${base}.md` : e.name, optStr(doc.data["status"])];
      docs.push({ name, description, fileName, status, file });
    }
  }
  docs.sort(rules.sortByName);
  docs.forEach((d, i) => {
    const exp = String(i + 1).padStart(3, "0");
    if (!d.name.startsWith(`${exp}-`)) err(c, d.file, "number", `编号必须从 001 连续，期望 ${exp}`);
  });
  return docs;
};
const SECS = [
  ["questions", "question", render.renderQuestionsIndex],
  ["adr", "adr", render.renderAdrIndex],
  ["workflows", "workflow", render.renderWorkflowsIndex],
] as const;
const ensureQuestionsDir = (c: Ctx, dir: string): void => {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isDirectory()) err(c, dir, "layout", "questions 必须是目录");
    return;
  }
  if (c.mode === "read") {
    warn(c, dir, "missing", "缺少 questions 目录（可用 --fix 创建）");
    markChanged(c, dir);
    return;
  }
  if (c.mode === "dry") {
    markChanged(c, dir);
    return;
  }
  const out = c.writer.mkdir(dir);
  if (out === "created") markChanged(c, dir);
};
const scanDomainSections = (c: Ctx, dp: string): void => {
  ensureQuestionsDir(c, join(dp, "questions"));
  for (const [sub, kind, fmt] of SECS) {
    const secDir = join(dp, sub);
    const stat = fs.lstatSync(secDir, { throwIfNoEntry: false });
    if (!stat) {
      if (kind !== "question") continue;
    } else if (!stat.isDirectory()) {
      if (kind !== "question") err(c, secDir, "layout", `${sub} 必须是目录`);
      continue;
    }
    const items = scanSection(c, secDir, kind);
    applyContent(c, join(secDir, "index.md"), `${fmt(items)}\n`, [
      { rule: "index", message: `更新 ${sub}/index.md` },
    ]);
  }
};
const scanDomain = (c: Ctx, dirName: string): render.ContextDocInput | null => {
  const slug = dirName.slice(rules.DOMAIN_PREFIX.length);
  const prob = rules.nameProblem("domain", slug);
  if (prob) return (err(c, join(c.agentsDir, "skills", dirName), "name", prob), null);
  const dp = join(c.agentsDir, "skills", dirName);
  const skill = readDoc(c, join(dp, "SKILL.md"), "skill");
  if (skill) {
    if (strOf(skill.data["name"]) !== dirName)
      err(c, join(dp, "SKILL.md"), "name", `SKILL.md name 必须与目录名一致：期望 ${dirName}`);
    if (!skill.body.trim()) err(c, join(dp, "SKILL.md"), "content", "SKILL.md 缺少领域指引正文");
  }
  const ctxFile = join(dp, "CONTEXT.md");
  const doc = readDoc(c, ctxFile, "context");
  if (!doc) return null;
  scanDomainSections(c, dp);
  const [name, description] = [strOf(doc.data["name"]), strOf(doc.data["description"])];
  return { domain: slug, file: ctxFile, name, description, data: doc.data };
};
const checkGuide = (c: Ctx): void => {
  const guide = join(c.agentsDir, rules.GUIDE_NAME);
  if (!fs.existsSync(guide)) return;
  try {
    const size = fs.statSync(guide).size;
    if (size > c.limits.guideMaxBytes) {
      const m = `GUIDE.md ${size} 字节，超过 ${c.limits.guideMaxBytes} 字节。由 dream 移除目录、热点和重复细节，优先保留跨领域判断所需的适用条件、选择依据和验证方法。`;
      err(c, guide, "size", m);
    }
  } catch (e) {
    err(c, guide, "read", `读取失败: ${rules.describeError(e)}`);
  }
};
const checkDomains = (c: Ctx, dom?: string): void => {
  const skillsRoot = join(c.agentsDir, "skills");
  if (dom !== undefined) {
    const prob = rules.nameProblem("domain", dom);
    if (prob) return err(c, skillsRoot, "domain", prob);
    const dirName = `${rules.DOMAIN_PREFIX}${dom}`;
    if (!fs.statSync(join(skillsRoot, dirName), { throwIfNoEntry: false })?.isDirectory())
      return err(c, skillsRoot, "domain", `domain 不存在: ${dom}`);
    const ctx = scanDomain(c, dirName);
    if (ctx) render.validateRelations(c.root, [ctx], [ctx], c.errors, false);
    return;
  }
  checkGuide(c);
  const ctxs: render.ContextDocInput[] = [];
  const seen = new Set<string>();
  const domainDirs = (fs.existsSync(skillsRoot) ? readEntries(skillsRoot, c) : []).filter(
    (e) => e.isDirectory() && e.name.startsWith(rules.DOMAIN_PREFIX),
  );
  for (const e of domainDirs) {
    const s = scanDomain(c, e.name);
    if (!s) continue;
    if (seen.has(s.name)) err(c, s.file, "name", `context name 重复 ${s.name}`);
    else seen.add(s.name);
    ctxs.push(s);
  }
  if (ctxs.length > 0 || domainDirs.length === 0) {
    const map = render.renderContextMap(c.root, c.agentsDir, ctxs, c.errors);
    applyContent(c, join(c.agentsDir, rules.CONTEXT_MAP_NAME), map, [
      { rule: "index", message: "更新 CONTEXT-MAP.md" },
    ]);
  }
};
const readSpecId = (specFile: string): string => {
  const raw = readText(specFile);
  if (raw === null) return "";
  const parsed = rules.parseFrontmatter(raw);
  return parsed.kind === "ok" ? strOf(parsed.data["id"]).trim() : "";
};
const collectPlanIds = (root: string): Map<string, string[]> => {
  const map = new Map<string, string[]>();
  const plansRoot = join(root, rules.PLANS_REL);
  for (const lc of rules.PLAN_LIFECYCLES) {
    const lp = join(plansRoot, lc);
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(lp, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const spec = join(lp, e.name, "spec.md");
      const id = readSpecId(spec);
      if (!id) continue;
      const key = id.toLowerCase();
      const list = map.get(key) ?? [];
      list.push(rules.relativePath(root, spec));
      map.set(key, list);
    }
  }
  return map;
};
const findPlanMatches = (
  plansRoot: string,
  ref: string,
): { dir: string; name: string; lc: rules.PlanLifecycle }[] => {
  const matches: { dir: string; name: string; lc: rules.PlanLifecycle }[] = [];
  for (const lc of rules.PLAN_LIFECYCLES) {
    const lp = join(plansRoot, lc);
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(lp, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = join(lp, e.name);
      const spec = join(dir, "spec.md");
      if (!fs.existsSync(spec)) continue;
      const id = readSpecId(spec);
      if (e.name === ref || (id !== "" && id.toLowerCase() === ref.trim().toLowerCase()))
        matches.push({ dir, name: e.name, lc });
    }
  }
  return matches;
};
const checkPlans = (c: Ctx, planRef?: string): void => {
  const plansRoot = join(c.agentsDir, "plans");
  if (!fs.existsSync(plansRoot)) {
    if (planRef !== undefined) err(c, plansRoot, "plan", `Plan 不存在: ${planRef}`);
    return;
  }
  c.planIds = collectPlanIds(c.root);
  if (planRef !== undefined) {
    const matches = findPlanMatches(plansRoot, planRef);
    if (matches.length === 0) err(c, plansRoot, "plan", `Plan 不存在: ${planRef}`);
    else if (matches.length > 1) err(c, plansRoot, "plan", `Plan 引用不唯一: ${planRef}`);
    else {
      const m = matches[0]!;
      scanPlan(c, m.dir, m.name, m.lc);
    }
    return;
  }
  for (const lcEntry of readEntries(plansRoot, c)) {
    const lp = join(plansRoot, lcEntry.name);
    if (!lcEntry.isDirectory()) err(c, lp, "layout", "plans 下只允许生命周期目录");
    else if (!(rules.PLAN_LIFECYCLES as readonly string[]).includes(lcEntry.name))
      err(c, lp, "lifecycle", `生命周期必须是 ${rules.PLAN_LIFECYCLES.join(" | ")}`);
    else
      for (const p of readEntries(lp, c))
        if (!p.isDirectory()) err(c, join(lp, p.name), "layout", "生命周期下只允许 Plan 目录");
        else scanPlan(c, join(lp, p.name), p.name, lcEntry.name as rules.PlanLifecycle);
  }
};
const collectDirtyPaths = (rootDir: string, plansRel: string): SSet | null => {
  const git = (args: readonly string[], maxBuffer = 8 * 1024 * 1024): string | null => {
    const opts = { encoding: "utf8" as const, timeout: 2000, maxBuffer };
    const r = spawnSync("git", ["-C", rootDir, ...args], opts);
    return !r.error && r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
  };
  const top = git(["rev-parse", "--show-toplevel"], 1024 * 1024)?.trim() ?? "";
  const out = top ? git(["status", "--porcelain", "-z", "-uno", "--", plansRel || "."]) : null;
  if (out === null) return null;
  const [dirty, toks] = [new Set<string>(), out.split("\0")];
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (!t || t.length < 4) continue;
    const st = t.slice(0, 2);
    if (/[RC]/u.test(st)) i += 1;
    if (st[0] !== "?" && st[0] !== "A" && /[MR]/.test(st))
      dirty.add(rules.relativePath(rootDir, resolve(top, t.slice(3))));
  }
  return dirty;
};
export const runCheck = (rootDir: string, opts: RunOptions): CheckReport => {
  const root = resolve(rootDir);
  const agentsDir = join(root, rules.AGENTS_DIR);
  const lists = {
    errors: [] as rules.Issue[],
    warnings: [] as rules.Issue[],
    changed: new Set<string>(),
  };
  const writer = rules.createWorkspaceWriter(root, (f, m) =>
    lists.errors.push({ path: rules.relativePath(root, resolve(f)), rule: "write", message: m }),
  );
  const c: Ctx = {
    root,
    agentsDir,
    limits: rules.normalizeLimits(opts.limits),
    mode: opts.mode,
    writer,
    errors: lists.errors,
    warnings: lists.warnings,
    changed: lists.changed,
    dirty: undefined,
    planIds: new Map(),
  };
  const stat = fs.statSync(agentsDir, { throwIfNoEntry: false });
  if (
    !stat?.isDirectory() &&
    !(opts.mode === "dry" && opts.creating === true && stat === undefined)
  ) {
    err(c, agentsDir, "missing", "缺少 .agents 目录；先初始化工作区");
    return { ok: false, errors: c.errors, warnings: [], changed: [] };
  }
  const hasPlans = fs.statSync(join(agentsDir, "plans"), { throwIfNoEntry: false })?.isDirectory();
  const hasLegacy = fs
    .statSync(join(agentsDir, "domains"), { throwIfNoEntry: false })
    ?.isDirectory();
  if (hasLegacy && !hasPlans) {
    err(
      c,
      agentsDir,
      "legacy",
      "检测到旧 .agents/domains 布局；先迁移到 .agents/plans 与 .agents/skills/domain-*",
    );
    return { ok: false, errors: c.errors, warnings: [], changed: [] };
  }
  if (opts.plan !== undefined || opts.domain === undefined) checkPlans(c, opts.plan);
  if (opts.domain !== undefined || opts.plan === undefined) checkDomains(c, opts.domain);
  return {
    ok: c.errors.length === 0,
    errors: c.errors,
    warnings: c.warnings,
    changed: [...c.changed].sort((l, r) => l.localeCompare(r)),
  };
};
