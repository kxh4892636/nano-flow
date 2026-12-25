import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { validateMarkdownLinks } from "../links";
import {
  GENERATED_MARKER,
  checkRelatedSection,
  findTrackedRange,
  linkTarget,
  normalizeCell,
  renderAdrIndex,
  renderNotesIndex,
  renderQuestionsIndex,
  renderTracked,
  renderWorkflowsIndex,
  syncTrackedSection,
  validateRelations,
  type ContextDocInput,
  type NoteRowInput,
} from "./render";
import {
  DEFAULT_CHECK_LIMITS,
  collapseToSingleLine,
  createWorkspaceWriter,
  describeError,
  isSingleLine,
  isValidDate,
  nameProblem,
  normalizeLimits,
  parseFrontmatter,
  planFieldFixes,
  propagateRenames,
  relativePath,
  removeFrontmatterKey,
  setFrontmatterScalar,
  sortByName,
  validateDocHeaders,
  yamlEscape,
  type Issue,
} from "./rules";
import { checkWorkspace, clearDocCache, previewCheckWorkspace, runCheck } from "./index";

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ID3 = "33333333-3333-4333-8333-333333333333";
const tempDirs: string[] = [];

const makeTempDir = (prefix = "nf-docs-"): string => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
const writeFile = (root: string, rel: string, text: string): string => {
  const full = join(root, rel);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  return full;
};
const makeSkill = (name: string, desc: string, body = "领域指引。"): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`;
const makeContext = (name: string, desc: string, extra = "", body = "领域说明。"): string =>
  `---\nname: ${name}\ndescription: ${desc}${extra ? `\n${extra}` : ""}\n---\n\n${body}\n`;
const makeSpec = (
  name: string,
  desc: string,
  status: string,
  id = ID1,
  body = "# 目标\n\n说明。",
): string =>
  `---\nid: ${id}\nname: ${name}\ndescription: ${desc}\nstatus: ${status}\n---\n\n${body}\n`;
const makeNote = (
  opts: {
    name: string;
    description: string;
    status: string;
    reason?: string;
    nextStep?: string;
    related?: readonly string[];
    extra?: string;
  },
  body = "交付细节。",
): string => {
  const lines = [
    `name: ${opts.name}`,
    `description: ${opts.description}`,
    `status: ${opts.status}`,
  ];
  if (opts.reason !== undefined) lines.push(`reason: ${opts.reason}`);
  if (opts.nextStep !== undefined) lines.push(`next_step: ${opts.nextStep}`);
  if (opts.related !== undefined) lines.push(`related_noted: [${opts.related.join(", ")}]`);
  if (opts.extra) lines.push(opts.extra);
  return `---\n${lines.join("\n")}\n---\n\n${body}\n`;
};
const setupDomain = (root: string, slug = "dsh", display = "DSH"): string => {
  const dir = `.agents/skills/domain-${slug}`;
  writeFile(root, `${dir}/SKILL.md`, makeSkill(`domain-${slug}`, "领域技能"));
  writeFile(root, `${dir}/CONTEXT.md`, makeContext(display, "领域说明"));
  return dir;
};
const git = (cwd: string, args: readonly string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });

afterEach(() => {
  clearDocCache();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("rules", () => {
  it("normalizeLimits 与基础字符串工具", () => {
    expect(normalizeLimits(null)).toEqual(DEFAULT_CHECK_LIMITS);
    const custom = normalizeLimits({
      noteMaxBytes: 2048,
      planMaxNotes: 5,
      specMaxBytes: 0,
      unknown: 1,
    });
    expect(custom.noteMaxBytes).toBe(2048);
    expect(custom.planMaxNotes).toBe(5);
    expect(custom.specMaxBytes).toBe(DEFAULT_CHECK_LIMITS.specMaxBytes);
    expect("unknown" in custom).toBe(false);
    expect(relativePath("/a/b", "/a/b/c/d.md")).toBe("c/d.md");
    expect(isSingleLine("单行")).toBe(true);
    expect(isSingleLine("一\n二")).toBe(false);
    expect(collapseToSingleLine("  第一行\n\t 第二行  ")).toBe("第一行 第二行");
    expect(yamlEscape('a\\b"c\td\r\ne')).toBe('a\\\\b\\"c\\td e');
    const items = [
      { name: "010-十" },
      { name: "002-乙" },
      { name: "002-甲" },
      { name: "abc" },
      { name: "def" },
    ];
    items.sort(sortByName);
    expect(items.map((x) => x.name)).toEqual(["002-乙", "002-甲", "010-十", "abc", "def"]);
  });

  it("日期与命名校验", () => {
    expect(isValidDate("2024-02-29")).toBe(true);
    expect(isValidDate("2026-02-29")).toBe(false);
    expect(isValidDate("2026-1-9")).toBe(false);
    expect(nameProblem("domain", "nano-flow")).toBeNull();
    expect(nameProblem("domain", "Bad_Case")).toContain("kebab-case");
    expect(nameProblem("plan", "2026-11-09-文档校验")).toBeNull();
    expect(nameProblem("plan", "bad-plan")).toContain("YYYY-MM-DD");
    expect(nameProblem("numbered", "001-中文标题")).toBeNull();
    expect(nameProblem("numbered", "01-两位")).toContain("三位数字");
    expect(nameProblem("numbered", "001-english")).toBe("名称必须包含中文标题");
    expect(nameProblem("numbered", `001-${"中".repeat(90)}`)).toContain("超过 89");
  });

  it("parseFrontmatter 快速路径、yaml 回落与错误", () => {
    expect(parseFrontmatter("没有头")).toEqual({ kind: "missing" });
    const fast = parseFrontmatter(
      "---\n# c\nname: 001-甲\ndescription: '说明'\nflag: true\nempty: null\narr: [001-乙, \"002-丙\"]\nblock:\n  - 003-丁\n---\n正文",
    );
    expect(fast.kind).toBe("ok");
    if (fast.kind === "ok") {
      expect(fast.data["arr"]).toEqual(["001-乙", "002-丙"]);
      expect(fast.data["block"]).toEqual(["003-丁"]);
      expect(fast.body).toBe("正文");
    }
    const fallback = parseFrontmatter(
      "---\nname: 甲\ncount: 42\ndescription: |\n  第一行\n  第二行\nmetadata:\n  nested: true\n---\nbody",
    );
    expect(fallback.kind).toBe("ok");
    if (fallback.kind === "ok") {
      expect(fallback.data["count"]).toBe(42);
      expect(fallback.data["metadata"]).toEqual({ nested: true });
    }
    expect(parseFrontmatter("---\n- a\n---\n")).toEqual({
      kind: "invalid",
      detail: "YAML 头必须是对象",
    });
    expect(parseFrontmatter("---\nname: [unclosed\n---\n").kind).toBe("invalid");
  });

  it("frontmatter 标量编辑与 related_noted 改名传播", () => {
    expect(setFrontmatterScalar("无头", "status", "completed")).toBeNull();
    expect(removeFrontmatterKey("无头", "reason")).toBeNull();
    const base = "---\nname: 001-标题\ndescription: '原说明'\nmulti: |\n  一\n  二\n---\n正文";
    expect(setFrontmatterScalar(base, "description", "含'引号")).toContain(
      "description: '含''引号'",
    );
    expect(setFrontmatterScalar(base, "name", "001-标题: 冒号")).toContain(
      "name: '001-标题: 冒号'",
    );
    expect(setFrontmatterScalar(base, "multi", "单行")).toContain("multi: 单行\n---");
    expect(removeFrontmatterKey(base, "multi")).not.toContain("一");
    expect(propagateRenames("---\nname: 甲\n---\n", new Map())).toEqual({
      content: "---\nname: 甲\n---\n",
      changed: false,
    });
    const block =
      "---\ndescription: 提到 001-旧\nrelated_noted:\n  - 001-旧\n  - '003-旧'\n---\n正文 001-旧";
    const renames = new Map([
      ["001-旧", "001-新: 标题"],
      ["003-旧", "003-新"],
    ]);
    const res = propagateRenames(block, renames);
    expect(res.changed).toBe(true);
    expect(res.content).toContain("  - '001-新: 标题'");
    expect(res.content).toContain("description: 提到 001-旧");
    expect(res.content).toContain("正文 001-旧");
    const inline = propagateRenames(
      "---\nrelated_noted: [001-旧, 003-保留]\n---\n",
      new Map([["001-旧", "001-新"]]),
    );
    expect(inline.content).toContain("related_noted: [001-新, 003-保留]");
    expect(propagateRenames("---\nname: 甲\n---\n", new Map([["999-无", "999-新"]])).changed).toBe(
      false,
    );
  });

  it("planFieldFixes 与 validateDocHeaders 覆盖 note/spec/skill 头字段", () => {
    const raw =
      "---\nname: |\n  001-旧\n  标题\ndescription: |\n  一\n  二\nstatus: pending\nreason: 不该有\nnext_step: |\n  下一步\n---\n正文";
    const parsed = parseFrontmatter(raw);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok") {
      const plan = planFieldFixes("note", raw, parsed, "001-新");
      expect(plan.renamedFrom).toBe("001-旧 标题");
      expect(plan.data["name"]).toBe("001-新");
      expect(plan.data["reason"]).toBeUndefined();
    }
    const run = (kind: Parameters<typeof validateDocHeaders>[0], data: Record<string, unknown>) => {
      const issues: { rule: string; message: string }[] = [];
      const ok = validateDocHeaders(kind, data, DEFAULT_CHECK_LIMITS, (rule, message) =>
        issues.push({ rule, message }),
      );
      return { ok, issues };
    };
    expect(run("context", { description: "说明" }).ok).toBe(false);
    expect(run("context", { name: "a\nb", description: "说明" }).ok).toBe(false);
    const specMissing = run("spec", { name: "计划", description: "说明", status: "pending" });
    expect(specMissing.issues).toContainEqual({
      rule: "id",
      message: "缺少 id（Plan 稳定标识 UUID）",
    });
    expect(
      run("spec", { id: "bad", name: "计划", description: "说明", status: "pending" }).issues.some(
        (i) => i.message === "id 必须是 UUID",
      ),
    ).toBe(true);
    expect(
      run("spec", { id: ID1, name: "计划", description: "说明", status: "bad" }).issues.some((i) =>
        i.message.includes("spec status"),
      ),
    ).toBe(true);
    expect(run("skill", { name: "domain-x", description: "说明" }).issues).toEqual([]);
    expect(run("adr", { name: "001-english", description: "说明" }).issues).toContainEqual({
      rule: "name",
      message: "名称必须包含中文标题",
    });
    const noteBad = run("note", {
      name: "001-阻塞",
      description: "说明",
      status: "blocked",
      reason: 123,
      next_step: "下一步",
      related_noted: ["002-合法", 99],
    });
    expect(noteBad.issues.map((i) => i.message)).toEqual(
      expect.arrayContaining(["reason 必须是字符串", "related_noted 必须是 name 字符串数组"]),
    );
    expect(
      run("note", { name: "001-完成", description: "说明", status: "completed" }).issues,
    ).toEqual([]);
  });

  it("createWorkspaceWriter 原子写、越界、软链接与 mkdir", () => {
    const root = makeTempDir("nf-writer-");
    const outside = makeTempDir("nf-out-");
    const errs: string[] = [];
    const writer = createWorkspaceWriter(root, (file, msg) => errs.push(`${file}: ${msg}`));
    const f1 = join(root, "sub/a.txt");
    expect(writer.write(f1, "hello")).toBe("written");
    expect(writer.write(f1, "hello")).toBe("unchanged");
    expect(writer.write(join(outside, "x.txt"), "bad")).toBe("rejected");
    expect(errs.at(-1)).toContain("目标不在工作区内");
    const link = join(root, "link");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    expect(writer.write(join(link, "nested/x.txt"), "bad")).toBe("rejected");
    expect(errs.at(-1)).toContain("目标解析到工作区外");
    expect(fs.existsSync(join(outside, "nested"))).toBe(false);
    expect(writer.mkdir(join(root, "q"))).toBe("created");
    expect(writer.mkdir(join(root, "q"))).toBe("exists");
    const fileTarget = join(root, "file");
    fs.writeFileSync(fileTarget, "x");
    expect(writer.mkdir(fileTarget)).toBe("rejected");
    expect(writer.write(fileTarget, "y")).toBe("written");
    expect(writer.mkdir(join(outside, "outside-dir"))).toBe("rejected");
    expect(writer.mkdir(join(link, "linked-sub"))).toBe("rejected");
    const outFile = join(outside, "target.txt");
    fs.writeFileSync(outFile, "orig");
    const fileLink = join(root, "file-link.txt");
    fs.symlinkSync(outFile, fileLink, "file");
    expect(writer.write(fileLink, "bad")).toBe("rejected");
  });
});

describe("render", () => {
  it("表格渲染、转义与排序", () => {
    expect(linkTarget("001-中文 标题[1]%.md")).toBe("001-中文%20标题%5B1%5D%25.md");
    expect(normalizeCell("a | b\n  c")).toBe("a \\| b c");
    const notes: NoteRowInput[] = [
      {
        name: "004-已完成",
        description: "done",
        fileName: "004-已完成.md",
        status: "completed",
        related: [],
      },
      {
        name: "003-待办",
        description: "p|1",
        fileName: "003-待办.md",
        status: "pending",
        nextStep: "做A",
        related: ["001-阻塞"],
      },
      {
        name: "001-阻塞",
        description: "blk",
        fileName: "001-阻塞.md",
        status: "blocked",
        reason: "等",
        nextStep: "催",
        related: [],
      },
      {
        name: "002-进行中",
        description: "wip",
        fileName: "002-进行中.md",
        status: "in_progress",
        related: [],
      },
    ];
    const tracked = renderTracked(notes);
    expect(tracked).toContain(GENERATED_MARKER);
    expect(tracked).not.toContain("004-已完成");
    expect(tracked.indexOf("001-阻塞")).toBeLessThan(tracked.indexOf("002-进行中"));
    expect(tracked.indexOf("002-进行中")).toBeLessThan(tracked.indexOf("003-待办"));
    expect(renderNotesIndex(notes)).toContain("004-已完成");
    expect(
      renderQuestionsIndex([{ name: "001-问", description: "描述", fileName: "001-问.md" }]),
    ).toContain("# Questions");
    const adr = renderAdrIndex([
      { name: "001-决", description: "描述", fileName: "001-决.md", status: "accepted" },
      { name: "002-无态", description: "描述", fileName: "002-无态.md" },
    ]);
    expect(adr).toContain("| accepted |");
    expect(
      renderWorkflowsIndex([{ name: "001-流", description: "描述", fileName: "001-流/001-流.md" }]),
    ).toContain("# Workflows");
  });

  it("相关章节、追踪章节与关系渲染", () => {
    const root = makeTempDir("nf-render-");
    const doc = writeFile(root, "a/doc.md", "");
    writeFile(root, "a/目标.md", "# t");
    const ok: Issue[] = [];
    checkRelatedSection(
      root,
      doc,
      "## 相关\n- [目标](目标.md#sec) — 原因\n- [编码](%E7%9B%AE%E6%A0%87.md) — 编码\n",
      ok,
    );
    expect(ok).toEqual([]);
    const bad: Issue[] = [];
    checkRelatedSection(
      root,
      doc,
      "## 相关\n- 格式\n- [脚本](run.ts) — 非md\n- [不存在](missing.md) — 缺\n\n## 后续\n",
      bad,
    );
    expect(bad.map((e) => e.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("相关条目必须是"),
        expect.stringContaining("只允许 .md"),
        expect.stringContaining("目标不存在：missing.md"),
        "「## 相关」必须是最后一个章节",
      ]),
    );
    const notes: NoteRowInput[] = [
      {
        name: "001-甲",
        description: "描述",
        fileName: "001-甲.md",
        status: "pending",
        nextStep: "做",
        related: [],
      },
    ];
    const added = syncTrackedSection("# Spec\n", notes, "/ws", "/ws/spec.md", []);
    expect(added.changed).toBe(true);
    expect(syncTrackedSection(added.content, notes, "/ws", "/ws/spec.md", []).changed).toBe(false);
    const dupErr: Issue[] = [];
    expect(
      findTrackedRange("# S\n## 追踪 Note\n## 追踪 Note\n", "/ws", "/ws/spec.md", dupErr),
    ).toEqual({ kind: "invalid" });
    const ctxs: ContextDocInput[] = [
      {
        domain: "zeta",
        name: "Zeta",
        description: "Z",
        file: "/ws/.agents/skills/domain-zeta/CONTEXT.md",
        data: {
          relations: [
            { to: "common", description: "依赖" },
            { to: "ghost", description: "无" },
            { to: "common", description: "重复" },
          ],
        },
      },
      {
        domain: "common",
        name: "Common",
        description: "C",
        file: "/ws/.agents/skills/domain-common/CONTEXT.md",
        data: {},
      },
      {
        domain: "alpha",
        name: "Alpha",
        description: "A",
        file: "/ws/.agents/skills/domain-alpha/CONTEXT.md",
        data: {},
      },
    ];
    const errs: Issue[] = [];
    const rels = validateRelations("/ws", ctxs, ctxs, errs);
    expect(rels.map((r) => `${r.from}->${r.to}`)).toEqual(["Zeta->Common"]);
    expect(errs.map((e) => e.message)).toEqual(
      expect.arrayContaining(["relation.to 指向不存在的域 ghost", "关系 zeta->common 重复定义"]),
    );
    expect(validateRelations("/ws", [ctxs[0]!], ctxs, [])).toHaveLength(1);
  });
});

describe("validate workspace", () => {
  it("缺少 .agents 时报错且不写盘", () => {
    const root = makeTempDir();
    const res = checkWorkspace(root);
    expect(res.errors.some((e) => e.includes("缺少 .agents 目录"))).toBe(true);
    expect(res.changed).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("默认只读：报告预期变更但不写文件/不建目录", () => {
    const root = makeTempDir();
    const dom = setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-综合修复";
    writeFile(root, `${plan}/spec.md`, makeSpec("综合修复", "描述", "pending"));
    writeFile(
      root,
      `${plan}/001-新名称.md`,
      "---\nname: 001-旧名称\ndescription: |\n  多行\n  描述\nstatus: in_progress\nreason: 不该保留\nnext_step: 继续\n---\n正文。\n",
    );
    writeFile(
      root,
      `${plan}/002-关联方.md`,
      makeNote({
        name: "002-关联方",
        description: "引用 001-旧名称",
        status: "completed",
        related: ["001-旧名称"],
      }),
    );
    const res = checkWorkspace(root);
    expect(res.errors).toEqual([]);
    expect(res.warnings.some((w) => w.includes("name 对齐文件名为 001-新名称"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("spec 状态按 note 派生改为 in_progress"))).toBe(
      true,
    );
    expect(res.changed).toEqual(
      expect.arrayContaining([
        `${plan}/spec.md`,
        `${plan}/001-新名称.md`,
        `${plan}/002-关联方.md`,
        `${plan}/notes_index.md`,
        `${dom}/questions`,
        `${dom}/questions/index.md`,
      ]),
    );
    expect(fs.readFileSync(join(root, plan, "spec.md"), "utf8")).toContain("status: pending");
    expect(fs.readFileSync(join(root, plan, "001-新名称.md"), "utf8")).toContain(
      "name: 001-旧名称",
    );
    expect(fs.existsSync(join(root, dom, "questions"))).toBe(false);
    expect(fs.existsSync(join(root, plan, "notes_index.md"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
  });

  it("--fix --dry-run 只返回预览不改文件", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-预览";
    writeFile(root, `${plan}/spec.md`, makeSpec("预览", "描述", "pending"));
    writeFile(
      root,
      `${plan}/001-待办.md`,
      makeNote({ name: "001-待办", description: "说明", status: "in_progress", nextStep: "做" }),
    );
    const res = previewCheckWorkspace(root);
    expect(res.errors).toEqual([]);
    expect(res.changed).toEqual(
      expect.arrayContaining([`${plan}/spec.md`, `${plan}/notes_index.md`]),
    );
    expect(fs.readFileSync(join(root, plan, "spec.md"), "utf8")).toContain("status: pending");
    expect(fs.existsSync(join(root, plan, "notes_index.md"))).toBe(false);
  });

  it("--fix 应用全部确定性修复与生成物，二次运行收敛", () => {
    const root = makeTempDir();
    const dom = setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-综合修复";
    writeFile(root, `${plan}/spec.md`, makeSpec("综合修复", "描述", "pending"));
    writeFile(
      root,
      `${plan}/001-新名称.md`,
      "---\nname: 001-旧名称\ndescription: |\n  多行\n  描述\nstatus: in_progress\nreason: 不该保留\nnext_step: 继续\n---\n正文。\n",
    );
    writeFile(
      root,
      `${plan}/002-关联方.md`,
      makeNote(
        {
          name: "002-关联方",
          description: "引用 001-旧名称 说明",
          status: "completed",
          related: ["001-旧名称"],
        },
        "正文提到 001-旧名称 不应改动。",
      ),
    );
    const r1 = checkWorkspace(root, { fix: true });
    expect(r1.errors).toEqual([]);
    expect(r1.changed).toEqual(
      expect.arrayContaining([
        `${plan}/spec.md`,
        `${plan}/001-新名称.md`,
        `${plan}/002-关联方.md`,
        `${plan}/notes_index.md`,
        `${dom}/questions`,
        `${dom}/questions/index.md`,
      ]),
    );
    expect(fs.existsSync(join(root, dom, "questions"))).toBe(true);
    expect(fs.readFileSync(join(root, plan, "002-关联方.md"), "utf8")).toContain(
      "related_noted: [001-新名称]",
    );
    expect(fs.readFileSync(join(root, plan, "002-关联方.md"), "utf8")).toContain(
      "正文提到 001-旧名称 不应改动。",
    );
    const spec = fs.readFileSync(join(root, plan, "spec.md"), "utf8");
    expect(spec).toContain("status: in_progress");
    expect(spec).toContain("## 追踪 Note");
    expect(spec).toContain("001-新名称");
    expect(spec).not.toContain("002-关联方");
    expect(fs.readFileSync(join(root, plan, "notes_index.md"), "utf8")).toContain(GENERATED_MARKER);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    const r2 = checkWorkspace(root, { fix: true });
    expect(r2).toEqual({ errors: [], warnings: [], changed: [] });
  });

  it("spec 状态派生覆盖空 note、全 completed 与非法初始状态", () => {
    const root = makeTempDir();
    setupDomain(root);
    const pEmpty = ".agents/plans/active/2026-11-01-空计划";
    writeFile(root, `${pEmpty}/spec.md`, makeSpec("空计划", "描述", "in_progress", ID1));
    const pDone = ".agents/plans/reference/2026-11-02-已完成";
    writeFile(root, `${pDone}/spec.md`, makeSpec("已完成", "描述", "in_progress", ID2));
    writeFile(
      root,
      `${pDone}/001-完成项.md`,
      makeNote({ name: "001-完成项", description: "描述", status: "completed" }),
    );
    const pBad = ".agents/plans/active/2026-11-03-坏状态";
    writeFile(root, `${pBad}/spec.md`, makeSpec("坏状态", "描述", "invalid", ID3));
    const res = checkWorkspace(root, { fix: true });
    expect(fs.readFileSync(join(root, pEmpty, "spec.md"), "utf8")).toContain("status: pending");
    expect(fs.readFileSync(join(root, pDone, "spec.md"), "utf8")).toContain("status: completed");
    expect(res.errors.some((e) => e.includes("2026-11-03-坏状态") && e.includes("[status]"))).toBe(
      true,
    );
    expect(fs.readFileSync(join(root, pBad, "spec.md"), "utf8")).toContain("status: invalid");
  });

  it("Plan 布局、artifacts、log.md 跳过、上限、related 与篇幅", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-布局检查";
    writeFile(root, `${plan}/spec.md`, makeSpec("布局检查", "描述", "pending", ID1));
    writeFile(root, `${plan}/artifacts/raw.txt`, "允许");
    fs.mkdirSync(join(root, plan, "extra-dir"), { recursive: true });
    writeFile(root, `${plan}/story.md`, "遗留");
    writeFile(root, `${plan}/spec-part.md`, "拆分");
    writeFile(root, `${plan}/log.md`, "私有");
    writeFile(root, `${plan}/log.jsonl`, "{}");
    writeFile(root, `${plan}/bad-note.md`, "坏名");
    writeFile(
      root,
      `${plan}/001-自引用.md`,
      makeNote(
        {
          name: "001-自引用",
          description: "描述",
          status: "pending",
          nextStep: "做",
          related: ["001-自引用", "999-不存在"],
        },
        "x".repeat(300),
      ),
    );
    writeFile(
      root,
      `${plan}/002-第二条.md`,
      makeNote({ name: "002-第二条", description: "描述", status: "pending", nextStep: "做" }),
    );
    const refPlan = ".agents/plans/reference/2026-11-08-参考计划";
    writeFile(root, `${refPlan}/spec.md`, makeSpec("参考计划", "描述", "completed", ID2));
    writeFile(
      root,
      `${refPlan}/001-甲.md`,
      makeNote({ name: "001-甲", description: "描述", status: "completed" }),
    );
    writeFile(
      root,
      `${refPlan}/002-乙.md`,
      makeNote({ name: "002-乙", description: "描述", status: "completed" }),
    );
    const res = runCheck(root, { mode: "apply", limits: { planMaxNotes: 1, noteMaxBytes: 250 } });
    const msgs = res.errors.map((e) => e.message);
    expect(res.warnings.some((w) => w.rule === "legacy" && w.path.endsWith("story.md"))).toBe(true);
    expect(msgs).toEqual(
      expect.arrayContaining([
        "Plan 内只允许 artifacts 子目录",
        "note 文件名必须是 NNN-中文标题.md",
        "spec 不拆分；把细节移到 note 或领域文档，并在 spec.md 留下指针",
        "related_noted 不能引用自身",
        "related_noted 引用了不存在的 note 999-不存在",
      ]),
    );
    expect(res.errors.some((e) => e.rule === "notes" && e.path.includes("布局检查"))).toBe(true);
    expect(res.errors.some((e) => e.rule === "notes" && e.path.includes("参考计划"))).toBe(false);
    expect(res.errors.some((e) => e.path.includes("log.md"))).toBe(false);
    expect(res.errors.some((e) => e.rule === "size" && e.path.endsWith("001-自引用.md"))).toBe(
      true,
    );
  });

  it("稳定 id 校验：缺失、非 UUID、重复与按 id 过滤", () => {
    const root = makeTempDir();
    setupDomain(root);
    const pA = ".agents/plans/active/2026-11-09-甲计划";
    const pB = ".agents/plans/reference/2026-11-08-乙计划";
    const pC = ".agents/plans/active/2026-11-07-缺标识";
    const pD = ".agents/plans/active/2026-11-06-坏标识";
    const pE = ".agents/plans/backup/2026-11-05-备份计划";
    writeFile(root, `${pA}/spec.md`, makeSpec("甲计划", "描述", "pending", ID1));
    writeFile(root, `${pB}/spec.md`, makeSpec("乙计划", "描述", "pending", ID1));
    writeFile(root, `${pC}/spec.md`, makeSpec("缺标识", "描述", "pending", ""));
    writeFile(root, `${pD}/spec.md`, makeSpec("坏标识", "描述", "pending", "not-a-uuid"));
    writeFile(root, `${pE}/spec.md`, makeSpec("备份计划", "描述", "pending", ID2));
    const res = checkWorkspace(root);
    expect(res.errors.some((e) => e.includes("Plan 稳定 id 重复"))).toBe(true);
    expect(res.errors.some((e) => e.includes("[id]") && e.includes("缺少 id"))).toBe(true);
    expect(res.errors.some((e) => e.includes("[id]") && e.includes("id 必须是 UUID"))).toBe(true);
    const byId = checkWorkspace(root, { plan: ID2 });
    expect(byId.errors).toEqual([]);
    const byIdDup = checkWorkspace(root, { plan: ID1 });
    expect(byIdDup.errors.some((e) => e.includes("Plan 引用不唯一"))).toBe(true);
    const byName = checkWorkspace(root, { plan: "2026-11-09-甲计划" });
    expect(byName.errors.some((e) => e.includes("Plan 稳定 id 重复"))).toBe(true);
  });

  it("领域结构校验：SKILL/CONTEXT/questions/adr/workflows 与命名", () => {
    const root = makeTempDir();
    const d1 = setupDomain(root, "alpha", "同名域");
    writeFile(root, `.agents/skills/domain-beta/SKILL.md`, makeSkill("domain-beta", "说明"));
    writeFile(root, `.agents/skills/domain-beta/CONTEXT.md`, makeContext("同名域", "说明2"));
    writeFile(root, ".agents/skills/domain-Bad/CONTEXT.md", makeContext("坏域", "说明"));
    writeFile(root, ".agents/skills/domain-noskill/CONTEXT.md", makeContext("无技能", "说明"));
    writeFile(root, ".agents/skills/domain-noctx/SKILL.md", makeSkill("domain-noctx", "说明"));
    writeFile(
      root,
      ".agents/skills/domain-mismatch/SKILL.md",
      makeSkill("domain-other", "说明", ""),
    );
    writeFile(root, ".agents/skills/domain-mismatch/CONTEXT.md", makeContext("错名", "说明"));
    writeFile(root, ".agents/skills/domain-qfile/SKILL.md", makeSkill("domain-qfile", "说明"));
    writeFile(root, ".agents/skills/domain-qfile/CONTEXT.md", makeContext("文件问题", "说明"));
    writeFile(root, ".agents/skills/domain-qfile/questions", "不是目录");
    writeFile(root, `${d1}/questions/INDEX.md`, "");
    fs.mkdirSync(join(root, d1, "questions/sub"), { recursive: true });
    writeFile(root, `${d1}/questions/raw.txt`, "x");
    writeFile(
      root,
      `${d1}/questions/001-问题甲.md`,
      "---\nname: 001-问题甲\ndescription: 描述\n---\n内容\n\n## 相关\n- [缺](nope.md) — 原因\n",
    );
    writeFile(
      root,
      `${d1}/questions/003-问题丙.md`,
      "---\nname: 003-问题丙\ndescription: 描述\n---\n内容\n",
    );
    writeFile(root, `${d1}/workflows/plain.md`, "not a dir");
    writeFile(
      root,
      `${d1}/workflows/001-发布流程/001-发布流程.md`,
      "---\nname: 001-发布流程\ndescription: 步骤\n---\n步骤\n",
    );
    const res = runCheck(root, { mode: "read" });
    const msgs = res.errors.map((e) => e.message);
    expect(msgs).toEqual(
      expect.arrayContaining([
        "domain 必须是 kebab-case",
        "context name 重复 同名域",
        "索引文件名必须是小写 index.md",
        "这里只允许文件",
        "只允许 .md",
        "编号必须从 001 连续，期望 002",
        "workflow 必须是目录",
        "questions 必须是目录",
      ]),
    );
    expect(msgs.some((m) => m.includes("相关链接目标不存在：nope.md"))).toBe(true);
    expect(
      res.errors.some((e) => e.path.endsWith("domain-noskill/SKILL.md") && e.rule === "missing"),
    ).toBe(true);
    expect(
      res.errors.some((e) => e.path.endsWith("domain-noctx/CONTEXT.md") && e.rule === "missing"),
    ).toBe(true);
    expect(msgs).toEqual(
      expect.arrayContaining([
        "SKILL.md name 必须与目录名一致：期望 domain-mismatch",
        "SKILL.md 缺少领域指引正文",
      ]),
    );
    const over = runCheck(root, { mode: "read", limits: { workflowMaxBytes: 10 } });
    expect(
      over.errors.some(
        (e) =>
          e.rule === "size" &&
          e.path.endsWith("001-发布流程.md") &&
          e.message.includes("按领域功能垂直划分子目录"),
      ),
    ).toBe(true);
  });

  it("domain 过滤与 plan 过滤短路且不写总图", () => {
    const root = makeTempDir();
    setupDomain(root, "good", "正常域");
    writeFile(root, ".agents/skills/domain-broken/CONTEXT.md", "无 YAML 头");
    const pGood = ".agents/plans/active/2026-11-09-目标计划";
    writeFile(root, `${pGood}/spec.md`, makeSpec("目标计划", "描述", "pending", ID1));
    writeFile(root, ".agents/plans/active/2026-11-09-坏计划/spec.md", "无 YAML 头");
    const rDom = checkWorkspace(root, { domain: "good" });
    expect(rDom.errors).toEqual([]);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(
      checkWorkspace(root, { domain: "ghost" }).errors.some((e) => e.includes("domain 不存在")),
    ).toBe(true);
    expect(
      checkWorkspace(root, { domain: "../other" }).errors.some((e) => e.includes("kebab-case")),
    ).toBe(true);
    const rPlan = checkWorkspace(root, { plan: "2026-11-09-目标计划" });
    expect(rPlan.errors).toEqual([]);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(checkWorkspace(root, { domain: "good", plan: "2026-11-09-目标计划" }).errors).toEqual(
      [],
    );
    expect(
      checkWorkspace(root, { plan: "2026-11-09-不存在" }).errors.some((e) =>
        e.includes("Plan 不存在"),
      ),
    ).toBe(true);
  });

  it("不完整工作区不删除知识，只报缺失", () => {
    const root = makeTempDir();
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeSkill("domain-dsh", "说明"));
    const res = checkWorkspace(root, { fix: true });
    expect(res.errors.some((e) => e.includes("CONTEXT.md") && e.includes("[missing]"))).toBe(true);
    expect(fs.readFileSync(join(root, ".agents/skills/domain-dsh/SKILL.md"), "utf8")).toContain(
      "domain-dsh",
    );
  });

  it("文档缓存命中、失效与 clearDocCache", () => {
    const root = makeTempDir();
    setupDomain(root);
    writeFile(
      root,
      ".agents/plans/active/2026-11-09-缓存/spec.md",
      makeSpec("缓存", "描述", "pending", ID1),
    );
    expect(checkWorkspace(root, { fix: true }).errors).toEqual([]);
    clearDocCache();
    const ctxFile = join(root, ".agents/skills/domain-dsh/CONTEXT.md");
    const spy = vi.spyOn(fs, "readFileSync");
    expect(checkWorkspace(root).errors).toEqual([]);
    const first = spy.mock.calls.filter((c) => String(c[0]) === resolve(ctxFile)).length;
    expect(first).toBe(1);
    spy.mockClear();
    expect(checkWorkspace(root).errors).toEqual([]);
    expect(spy.mock.calls.filter((c) => String(c[0]) === resolve(ctxFile)).length).toBe(0);
    writeFile(root, ".agents/skills/domain-dsh/CONTEXT.md", makeContext("DSH", "更新后的更长说明"));
    spy.mockClear();
    expect(checkWorkspace(root).errors).toEqual([]);
    expect(spy.mock.calls.filter((c) => String(c[0]) === resolve(ctxFile)).length).toBe(1);
    clearDocCache();
    spy.mockClear();
    expect(checkWorkspace(root).errors).toEqual([]);
    expect(spy.mock.calls.filter((c) => String(c[0]) === resolve(ctxFile)).length).toBe(1);
  });

  it("git pacing 告警只针对 active Plan 的 pending 长正文改动", () => {
    const repo = makeTempDir("nf-pacing-");
    git(repo, ["init", "-q", "-b", "main"]);
    setupDomain(repo);
    const active = ".agents/plans/active/2026-11-09-节奏测试";
    const ref = ".agents/plans/reference/2026-11-08-历史计划";
    const longBody = "这是足够长的真实正文内容，用于超过一百二十字节的门槛检测。".repeat(3);
    writeFile(repo, `${active}/spec.md`, makeSpec("节奏测试", "描述", "pending", ID1));
    writeFile(
      repo,
      `${active}/001-真实待办.md`,
      makeNote(
        { name: "001-真实待办", description: "功能开发", status: "pending", nextStep: "开工" },
        longBody,
      ),
    );
    writeFile(
      repo,
      `${active}/002-占位待办.md`,
      makeNote(
        { name: "002-占位待办", description: "占位说明", status: "pending", nextStep: "开工" },
        longBody,
      ),
    );
    writeFile(repo, `${ref}/spec.md`, makeSpec("历史计划", "描述", "pending", ID2));
    writeFile(
      repo,
      `${ref}/001-历史待办.md`,
      makeNote(
        { name: "001-历史待办", description: "参考记录", status: "pending", nextStep: "无" },
        longBody,
      ),
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);
    expect(
      checkWorkspace(repo, { plan: "2026-11-09-节奏测试" }).warnings.filter((w) =>
        w.includes("[pacing]"),
      ),
    ).toEqual([]);
    writeFile(
      repo,
      `${active}/001-真实待办.md`,
      makeNote(
        { name: "001-真实待办", description: "功能开发", status: "pending", nextStep: "开工" },
        `${longBody}新增改动。`,
      ),
    );
    writeFile(
      repo,
      `${active}/002-占位待办.md`,
      makeNote(
        { name: "002-占位待办", description: "占位说明", status: "pending", nextStep: "开工" },
        `${longBody}新增。`,
      ),
    );
    writeFile(
      repo,
      `${ref}/001-历史待办.md`,
      makeNote(
        { name: "001-历史待办", description: "参考记录", status: "pending", nextStep: "无" },
        `${longBody}改。`,
      ),
    );
    const dirty = checkWorkspace(repo, { plan: "2026-11-09-节奏测试" });
    const pacing = dirty.warnings.filter((w) => w.includes("[pacing]"));
    expect(pacing).toHaveLength(1);
    expect(pacing[0]).toContain("001-真实待办.md");
    expect(
      checkWorkspace(repo, { plan: "2026-11-08-历史计划" }).warnings.filter((w) =>
        w.includes("[pacing]"),
      ),
    ).toEqual([]);
  });

  it("追踪节重复/非末节报错，GUIDE 超限报错", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-追踪";
    writeFile(
      root,
      `${plan}/spec.md`,
      makeSpec("追踪", "描述", "pending", ID1, "# 目标\n\n## 追踪 Note\n\n## 追踪 Note\n"),
    );
    writeFile(root, ".agents/GUIDE.md", "x".repeat(200));
    const res = runCheck(root, { mode: "read", limits: { guideMaxBytes: 100 } });
    expect(res.errors.some((e) => e.message.includes("只允许一个「## 追踪 Note」章节"))).toBe(true);
    expect(res.errors.some((e) => e.rule === "size" && e.path.endsWith("GUIDE.md"))).toBe(true);
    const plan2 = ".agents/plans/active/2026-11-08-非末节";
    writeFile(
      root,
      `${plan2}/spec.md`,
      makeSpec("非末节", "描述", "pending", ID2, "# 目标\n\n## 追踪 Note\n\n### 子\n"),
    );
    const res2 = runCheck(root, { plan: "2026-11-08-非末节", mode: "read" });
    expect(res2.errors.some((e) => e.message.includes("必须是最后一个章节"))).toBe(true);
  });

  it("非法生命周期、plans 布局与坏 spec 头", () => {
    const root = makeTempDir();
    setupDomain(root);
    writeFile(root, ".agents/plans/stray.txt", "x");
    fs.mkdirSync(join(root, ".agents/plans/draft"), { recursive: true });
    writeFile(root, ".agents/plans/active/stray.md", "x");
    writeFile(
      root,
      ".agents/plans/active/bad-plan/spec.md",
      makeSpec("坏", "描述", "pending", ID1),
    );
    writeFile(root, ".agents/plans/active/2026-11-09-坏头/spec.md", "---\n: [bad\n---\n");
    const res = runCheck(root, { mode: "read" });
    const msgs = res.errors.map((e) => e.message);
    expect(msgs).toEqual(
      expect.arrayContaining([
        "plans 下只允许生命周期目录",
        "生命周期下只允许 Plan 目录",
        "Plan 目录名必须是 YYYY-MM-DD-中文工作名",
      ]),
    );
    expect(msgs.some((m) => m.includes("生命周期必须是 active | reference | backup"))).toBe(true);
    expect(res.errors.some((e) => e.path.includes("坏头/spec.md") && e.rule === "header")).toBe(
      true,
    );
  });
});

describe("branch coverage", () => {
  it("validateDocHeaders 覆盖未知字段、超长名、坏 description 与 note 非 blocked reason", () => {
    const run = (kind: Parameters<typeof validateDocHeaders>[0], data: Record<string, unknown>) => {
      const issues: string[] = [];
      validateDocHeaders(kind, data, DEFAULT_CHECK_LIMITS, (_rule, message) =>
        issues.push(message),
      );
      return issues;
    };
    const ctx = run("context", {
      name: "a".repeat(95),
      description: 123,
      metadata: "bad",
      extra: "x",
    });
    expect(ctx).toEqual(
      expect.arrayContaining([
        expect.stringContaining("未知头字段 extra"),
        expect.stringContaining("超过 89"),
        "缺少 description",
        "metadata 必须是对象",
      ]),
    );
    expect(
      run("spec", { id: ID1, name: "计划", description: "a\nb", status: "pending" }),
    ).toContain("description 必须是单行");
    expect(run("adr", { name: "001-中文", description: "说明", status: "invalid" })).toContain(
      "ADR status 必须是 proposed | accepted | deprecated | superseded",
    );
    const note = run("note", {
      name: "001-待办",
      description: "说明",
      status: "pending",
      reason: "多写",
      related_noted: "bad",
    });
    expect(note).toEqual(
      expect.arrayContaining([
        "只有 blocked 的 note 才写 reason",
        "缺少 next_step",
        "related_noted 必须是 name 字符串数组",
      ]),
    );
    expect(
      run("spec", { id: 123, name: "计划", description: "说明", status: "pending" }),
    ).toContain("id 必须是字符串");
    expect(
      run("spec", { id: "a\nb", name: "计划", description: "说明", status: "pending" }),
    ).toContain("id 必须是单行");
  });

  it("validateRelations 覆盖非数组、非对象、坏域名与空描述", () => {
    const ctxs: ContextDocInput[] = [
      {
        domain: "alpha",
        name: "Alpha",
        description: "A",
        file: "/ws/.agents/skills/domain-alpha/CONTEXT.md",
        data: { relations: "bad" },
      },
      {
        domain: "beta",
        name: "Beta",
        description: "B",
        file: "/ws/.agents/skills/domain-beta/CONTEXT.md",
        data: {
          relations: [
            "x",
            { to: "Bad_Case", description: "坏" },
            { to: "alpha", description: "  " },
          ],
        },
      },
    ];
    const errs: Issue[] = [];
    validateRelations("/ws", ctxs, ctxs, errs);
    expect(errs.map((e) => e.message)).toEqual(
      expect.arrayContaining([
        "relations 必须是数组",
        "relation 必须是对象",
        "relation.to 必须是 kebab-case 域名",
        "relation.description 不能为空",
      ]),
    );
  });

  it("writer 写入目录目标与在文件下建目录时报错", () => {
    const root = makeTempDir("nf-writer-err-");
    const errs: string[] = [];
    const writer = createWorkspaceWriter(root, (file, msg) => errs.push(`${file}: ${msg}`));
    const dirTarget = join(root, "existing-dir");
    fs.mkdirSync(dirTarget);
    expect(writer.write(dirTarget, "x")).toBe("rejected");
    expect(errs.at(-1)).toContain("写入失败");
    const file = join(root, "plain-file");
    fs.writeFileSync(file, "x");
    expect(writer.mkdir(join(file, "sub"))).toBe("rejected");
    expect(errs.at(-1)).toContain("写入失败");
  });

  it("spec.md 为目录时读取失败并报错；adr 为文件时报布局错误", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-读错";
    fs.mkdirSync(join(root, plan, "spec.md"), { recursive: true });
    writeFile(root, ".agents/skills/domain-dsh/adr", "file");
    const res = checkWorkspace(root);
    expect(res.errors.some((e) => e.includes("读错/spec.md") && e.includes("读取失败"))).toBe(true);
    expect(res.errors.some((e) => e.includes("adr 必须是目录"))).toBe(true);
  });
});

describe("branch coverage 2", () => {
  it("render 边界：未知状态、非标量单元格、重复/空相关段", () => {
    expect(normalizeCell(null)).toBe("");
    expect(normalizeCell({})).toBe("");
    expect(normalizeCell("abc")).toBe("abc");
    const tracked = renderTracked([
      {
        name: "005-未知态",
        description: "u",
        fileName: "005-未知态.md",
        status: "custom",
        related: [],
      },
      { name: "001-甲", description: "a", fileName: "001-甲.md", status: "pending", related: [] },
    ]);
    expect(tracked.indexOf("001-甲")).toBeLessThan(tracked.indexOf("005-未知态"));
    const root = makeTempDir();
    const doc = writeFile(root, "doc.md", "");
    const errs: Issue[] = [];
    checkRelatedSection(root, doc, "## 相关\n- [a](doc.md) — 原因\n\n## 相关\n", errs);
    expect(errs.map((e) => e.message)).toEqual(
      expect.arrayContaining(["只允许一个「## 相关」段", "「## 相关」必须是最后一个章节"]),
    );
    const emptyErrs: Issue[] = [];
    checkRelatedSection(root, doc, "## 相关\n", emptyErrs);
    expect(emptyErrs.map((e) => e.message)).toContain("「## 相关」不能为空");
  });

  it("rules 边界：describeError、命名、排序与 frontmatter 引号/缺键", () => {
    expect(describeError("plain")).toBe("plain");
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(nameProblem("numbered", "001-中/文")).toBe("名称不能包含路径分隔符");
    expect(nameProblem("numbered", "   ")).toBe("缺少 name");
    expect(nameProblem("numbered", "001-第一行\n第二行")).toBe("name 必须是单行");
    expect(nameProblem("numbered", "01-中文")).toBe("name 必须是三位数字前缀，例如 001-标题");
    const items = [{ name: "001-甲" }, { name: "abc" }, { name: "001-甲" }];
    items.sort(sortByName);
    expect(items.map((x) => x.name)).toEqual(["001-甲", "001-甲", "abc"]);
    expect(sortByName({ name: "abc" }, { name: "def" })).toBe(-1);
    const base = '---\nname: 001-标题\ndescription: "双引号"\n---\n正文';
    expect(setFrontmatterScalar(base, "description", '含"引号')).toContain(
      'description: "含\\"引号"',
    );
    expect(setFrontmatterScalar(base, "status", "pending")).toContain("status: 'pending'");
    expect(removeFrontmatterKey(base, "absent")).toBe(base);
    const inlineDouble = propagateRenames(
      '---\nrelated_noted: ["001-旧"]\n---\n',
      new Map([["001-旧", "001-新"]]),
    );
    expect(inlineDouble.content).toContain('related_noted: ["001-新"]');
    const clean = makeNote({
      name: "001-阻塞",
      description: "说明",
      status: "blocked",
      reason: "等接口",
      nextStep: "跟进",
    });
    const parsed = parseFrontmatter(clean);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok")
      expect(planFieldFixes("note", clean, parsed, "001-阻塞").fixes).toEqual([]);
    const yamlEdges = parseFrontmatter(
      "---\nname: 甲\na: Null\nb: [x, [1]]\nc:\n  - d: e\nd: []\n---\n",
    );
    expect(yamlEdges.kind).toBe("ok");
    if (yamlEdges.kind === "ok") expect(yamlEdges.data["a"]).toBeNull();
    expect(parseFrontmatter("---\nname: 甲\nempty:\n---\n").kind).toBe("ok");
  });

  it("validate 边界：无头 note、.agents 为文件与 GUIDE 正常大小", () => {
    const root = makeTempDir();
    setupDomain(root);
    writeFile(root, ".agents/GUIDE.md", "ok");
    const plan = ".agents/plans/active/2026-11-09-无头";
    writeFile(root, `${plan}/spec.md`, makeSpec("无头", "描述", "pending", ID1));
    writeFile(root, `${plan}/001-无头.md`, "没有 YAML 头\n");
    const res = runCheck(root, { mode: "read" });
    expect(res.errors.some((e) => e.path.endsWith("001-无头.md") && e.rule === "header")).toBe(
      true,
    );
    const root2 = makeTempDir();
    writeFile(root2, ".agents", "not dir");
    expect(checkWorkspace(root2).errors.some((e) => e.includes("缺少 .agents 目录"))).toBe(true);
  });
});

describe("legacy layout guard", () => {
  it("旧 .agents/domains 布局只报错且不写新布局", () => {
    const root = makeTempDir();
    writeFile(root, ".agents/domains/dsh/CONTEXT.md", "---\nname: DSH\ndescription: 说明\n---\n");
    const res = checkWorkspace(root, { fix: true });
    expect(res.errors.some((e) => e.includes("[legacy]") && e.includes(".agents/domains"))).toBe(
      true,
    );
    expect(res.changed).toEqual([]);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/plans"))).toBe(false);
  });
});

describe("review fixes", () => {
  it("非法域名目录报错路径不重复 .agents", () => {
    const root = makeTempDir();
    setupDomain(root, "dsh", "DSH");
    writeFile(root, ".agents/skills/domain-Bad/CONTEXT.md", makeContext("坏域", "说明"));
    const res = runCheck(root, { mode: "read" });
    const bad = res.errors.find(
      (e) => e.rule === "name" && e.message === "domain 必须是 kebab-case",
    );
    expect(bad?.path).toBe(".agents/skills/domain-Bad");
    expect(res.errors.some((e) => e.path.includes(".agents/.agents"))).toBe(false);
  });

  it("无 CONTEXT 的人工 skill 目录 --fix 不创建 sections 与 CONTEXT-MAP", () => {
    const root = makeTempDir();
    writeFile(
      root,
      ".agents/skills/domain-manual/SKILL.md",
      makeSkill("domain-manual", "人工技能"),
    );
    const res = checkWorkspace(root, { fix: true });
    expect(
      res.errors.some((e) => e.includes("domain-manual/CONTEXT.md") && e.includes("[missing]")),
    ).toBe(true);
    expect(fs.existsSync(join(root, ".agents/skills/domain-manual/questions"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/skills/domain-manual/adr"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/CONTEXT-MAP.md"))).toBe(false);
  });

  it("--domain 过滤也校验 relations 形状，但跳过目标域存在性", () => {
    const root = makeTempDir();
    const dir = setupDomain(root, "dsh", "DSH");
    writeFile(root, `${dir}/CONTEXT.md`, makeContext("DSH", "说明", "relations: bad"));
    const badShape = checkWorkspace(root, { domain: "dsh" });
    expect(badShape.errors.some((e) => e.includes("relations 必须是数组"))).toBe(true);
    writeFile(
      root,
      `${dir}/CONTEXT.md`,
      "---\nname: DSH\ndescription: 说明\nrelations:\n  - to: ghost\n    description: x\n---\n\n正文\n",
    );
    expect(checkWorkspace(root, { domain: "dsh" }).errors).toEqual([]);
    expect(checkWorkspace(root).errors.some((e) => e.includes("指向不存在的域 ghost"))).toBe(true);
  });

  it("Plan 稳定 id 查询大小写不敏感", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-大小写";
    writeFile(root, `${plan}/spec.md`, makeSpec("大小写", "描述", "pending", ID1.toUpperCase()));
    expect(checkWorkspace(root, { plan: ID1.toLowerCase() }).errors).toEqual([]);
    expect(checkWorkspace(root, { plan: ID1.toUpperCase() }).errors).toEqual([]);
  });
});

describe("quoteVal YAML scalars", () => {
  it("新值会按 YAML 解析结果加引号，避免 True/NULL/0x10/.inf 等被改型", () => {
    const base = "---\nname: 001-甲\nflag: 原值\n---\n正文";
    for (const value of ["True", "false", "NULL", "~", "0x10", ".inf", "123", "1.5"]) {
      const out = setFrontmatterScalar(base, "flag", value);
      expect(out).toContain(`flag: '${value}'`);
      const parsed = parseFrontmatter(out ?? "");
      expect(parsed.kind).toBe("ok");
      if (parsed.kind === "ok") expect(parsed.data["flag"]).toBe(value);
    }
    expect(setFrontmatterScalar(base, "flag", "普通文本")).toContain("flag: 普通文本");
    expect(setFrontmatterScalar(base, "flag", "a # b")).toContain("flag: 'a # b'");
  });
});

describe("legacy metadata.nanoFlow.id", () => {
  const specWithMeta = (top: string, legacy: string): string =>
    [
      "---",
      ...(top === "" ? [] : [`id: ${top}`]),
      'name: "旧元数据"',
      'description: "描述"',
      "status: pending",
      "metadata:",
      "  nanoFlow:",
      `    id: ${legacy}`,
      "---",
      "",
      "# 旧元数据",
      "",
    ].join("\n");
  const writePlan = (root: string, content: string): string => {
    const plan = ".agents/plans/active/2026-11-09-旧元数据";
    writeFile(root, `${plan}/spec.md`, content);
    return `${plan}/spec.md`;
  };

  it("同 id 并存：告警但不自动删除旧 metadata", () => {
    const root = makeTempDir();
    setupDomain(root);
    const spec = writePlan(root, specWithMeta(ID1, ID1));
    const read = checkWorkspace(root);
    expect(read.errors).toEqual([]);
    expect(read.warnings.some((w) => w.includes("metadata.nanoFlow.id 与顶层 id 相同"))).toBe(true);
    expect(fs.readFileSync(join(root, spec), "utf8")).toContain("nanoFlow");
    const fixed = checkWorkspace(root, { fix: true });
    expect(fixed.errors).toEqual([]);
    const after = fs.readFileSync(join(root, spec), "utf8");
    expect(after).toContain(`id: ${ID1}`);
    expect(after).toContain("nanoFlow");
    const again = checkWorkspace(root, { fix: true });
    expect(again.errors).toEqual([]);
    expect(again.warnings.some((w) => w.includes("metadata.nanoFlow.id 与顶层 id 相同"))).toBe(
      true,
    );
    expect(again.changed).toEqual([]);
  });

  it("顶层缺失：报缺少 id，不自动搬移旧 metadata", () => {
    const root = makeTempDir();
    setupDomain(root);
    const spec = writePlan(root, specWithMeta("", ID2));
    const fixed = checkWorkspace(root, { fix: true });
    expect(fixed.errors.some((e) => e.includes("缺少 id"))).toBe(true);
    const after = fs.readFileSync(join(root, spec), "utf8");
    const parsed = parseFrontmatter(after);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok") expect(parsed.data["id"]).toBeUndefined();
    expect(after).toContain("nanoFlow");
  });

  it("新旧 id 不一致：报错且不自动改", () => {
    const root = makeTempDir();
    setupDomain(root);
    const spec = writePlan(root, specWithMeta(ID1, ID2));
    const fixed = checkWorkspace(root, { fix: true });
    expect(fixed.errors.some((e) => e.includes("metadata.nanoFlow.id 与顶层 id 不一致"))).toBe(
      true,
    );
    const after = fs.readFileSync(join(root, spec), "utf8");
    expect(after).toContain(`id: ${ID1}`);
    expect(after).toContain(`id: ${ID2}`);
  });
});

describe("lossless link compaction on oversize notes", () => {
  it("超限 spec 压缩后定义保留在追踪 Note 之前，两次 --fix 幂等且无断链", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-规格链接";
    const target =
      "../../../skills/domain-dsh/workflows/001-需求来源接入与基线确认/001-需求来源接入与基线确认.md";
    writeFile(
      root,
      `.agents/skills/domain-dsh/workflows/001-需求来源接入与基线确认/001-需求来源接入与基线确认.md`,
      "---\nname: 001-需求来源接入与基线确认\ndescription: 目标\n---\n\n步骤\n",
    );
    const spec = [
      "---",
      `id: ${ID1}`,
      'name: "规格链接"',
      'description: "描述"',
      "status: pending",
      "---",
      "",
      "# 目标",
      "",
      `- [a](${target})`,
      `- [b](${target})`,
      "",
      "## 追踪 Note",
      "",
      renderTracked([]),
      "",
    ].join("\n");
    const specPath = `${plan}/spec.md`;
    writeFile(root, specPath, spec);
    const limit = Buffer.byteLength(spec, "utf8") - 5;
    const first = runCheck(root, { mode: "apply", limits: { specMaxBytes: limit } });
    expect(first.errors).toEqual([]);
    const after = fs.readFileSync(join(root, specPath), "utf8");
    expect(after).toContain("[a][1]");
    expect(after).toContain("[b][1]");
    const defIndex = after.indexOf(`[1]: ${target}`);
    const headingIndex = after.indexOf("## 追踪 Note");
    expect(defIndex).toBeGreaterThan(-1);
    expect(defIndex).toBeLessThan(headingIndex);
    expect(Buffer.byteLength(after, "utf8")).toBeLessThanOrEqual(limit);
    expect(validateMarkdownLinks(root).broken).toEqual([]);
    const second = runCheck(root, { mode: "apply", limits: { specMaxBytes: limit } });
    expect(second.errors).toEqual([]);
    expect(second.changed).toEqual([]);
    expect(fs.readFileSync(join(root, specPath), "utf8")).toBe(after);
    expect(validateMarkdownLinks(root).broken).toEqual([]);
  });

  it("仅超限 note 压缩重复链接，保留代码块、锚点、已有定义与相关段", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-链接压缩";
    writeFile(root, `${plan}/spec.md`, makeSpec("链接压缩", "描述", "pending", ID1));
    const target = "workflows/001-需求来源接入与基线确认/001-需求来源接入与基线确认.md";
    const anchor = `${target}#小节`;
    writeFile(
      root,
      `${plan}/002-正常.md`,
      makeNote({ name: "002-正常", description: "正常", status: "completed" }),
    );
    const note = [
      "---",
      'name: "001-链接压缩"',
      'description: "重复链接"',
      "status: pending",
      'next_step: "继续"',
      "---",
      "",
      "## 上下文",
      `- [一](${anchor})`,
      `- 正文：[一](${anchor})`,
      `\`[代码](${anchor})\``,
      "",
      "[1]: other.md",
      "",
      "## 相关",
      "- [正常](002-正常.md) — 原因",
      "",
    ].join("\n");
    const notePath = `${plan}/001-链接压缩.md`;
    writeFile(root, notePath, note);
    const originalSize = Buffer.byteLength(note, "utf8");
    const limit = originalSize - 5;
    const read = runCheck(root, { mode: "read", limits: { noteMaxBytes: limit } });
    expect(read.errors).toEqual([]);
    expect(read.warnings.some((w) => w.message.includes("无损压缩重复链接"))).toBe(true);
    expect(read.changed).toContain(notePath);
    expect(fs.readFileSync(join(root, notePath), "utf8")).toBe(note);
    const fixed = runCheck(root, { mode: "apply", limits: { noteMaxBytes: limit } });
    expect(fixed.errors).toEqual([]);
    const after = fs.readFileSync(join(root, notePath), "utf8");
    expect(after).toContain("[一][2]");
    expect(after).toContain(`[2]: ${anchor}`);
    expect(after).toContain("[1]: other.md");
    expect(after).toContain(`\`[${"代码"}](${anchor})\``);
    expect(after).toContain("- [正常](002-正常.md) — 原因");
    expect(Buffer.byteLength(after, "utf8")).toBeLessThanOrEqual(limit);
  });

  it("正常未超限 note 有重复链接也不改写", () => {
    const root = makeTempDir();
    setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-正常链接";
    writeFile(root, `${plan}/spec.md`, makeSpec("正常链接", "描述", "pending", ID1));
    const note = [
      "---",
      'name: "001-正常"',
      'description: "正常"',
      "status: pending",
      'next_step: "继续"',
      "---",
      "",
      "[a](x.md)",
      "[b](x.md)",
      "",
    ].join("\n");
    const notePath = `${plan}/001-正常.md`;
    writeFile(root, notePath, note);
    const fixed = runCheck(root, { mode: "apply" });
    expect(fixed.errors).toEqual([]);
    expect(fs.readFileSync(join(root, notePath), "utf8")).toBe(note);
  });
});

describe("no CONTEXT-MAP generation", () => {
  it("全量/限域 check --fix 与连续运行不创建或要求总图，已有用户文件原样保留", () => {
    const root = makeTempDir();
    const dom = setupDomain(root);
    const plan = ".agents/plans/active/2026-11-09-无总图";
    writeFile(root, `${plan}/spec.md`, makeSpec("无总图", "描述", "pending", ID1));
    const map = join(root, ".agents/CONTEXT-MAP.md");
    const full = checkWorkspace(root, { fix: true });
    expect(full.errors).toEqual([]);
    expect(full.changed).not.toContain(".agents/CONTEXT-MAP.md");
    expect(fs.existsSync(map)).toBe(false);
    const again = checkWorkspace(root, { fix: true });
    expect(again).toEqual({ errors: [], warnings: [], changed: [] });
    expect(fs.existsSync(map)).toBe(false);
    const domain = checkWorkspace(root, { domain: "dsh", fix: true });
    expect(domain.errors).toEqual([]);
    expect(domain.changed).not.toContain(".agents/CONTEXT-MAP.md");
    expect(fs.existsSync(map)).toBe(false);
    const userMap = "# 用户自己的总图\n";
    writeFile(root, ".agents/CONTEXT-MAP.md", userMap);
    const preserved = checkWorkspace(root, { fix: true });
    expect(preserved.errors).toEqual([]);
    expect(preserved.changed).toEqual([]);
    expect(fs.readFileSync(map, "utf8")).toBe(userMap);
    expect(fs.existsSync(join(root, dom, "questions/index.md"))).toBe(true);
  });
});
