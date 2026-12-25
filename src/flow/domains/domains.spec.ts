import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import {
  applyDomainPlan,
  commitDomainDoc,
  commitDomainScaffold,
  domainSkillDir,
  domainSkillSlug,
  isDomainSlug,
  listDomains,
  planDomainDoc,
  planDomainScaffold,
  readDomain,
} from "./index";

let root = "";
let outside = "";

beforeEach((): void => {
  root = mkdtempSync(path.join(tmpdir(), "nnf-domain-"));
  outside = mkdtempSync(path.join(tmpdir(), "nnf-domain-outside-"));
});

afterEach((): void => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("domain paths", (): void => {
  test("normalizes slugs and rejects non-kebab input", (): void => {
    expect(domainSkillSlug("Nano Flow")).toBe("nano-flow");
    expect(domainSkillSlug("nano-flow")).toBe("nano-flow");
    expect(isDomainSlug("nano-flow")).toBe(true);
    expect(isDomainSlug("Bad Slug")).toBe(false);
    expect((): string => domainSkillSlug("---")).toThrow();
  });
});

describe("domain scaffold", (): void => {
  test("creates SKILL.md, CONTEXT.md and section directories", (): void => {
    const plan = planDomainScaffold(root, "dsh", { name: "DSH", description: "DSH 领域" });
    expect(plan.conflict).toBeUndefined();
    expect(plan.writes.map((write) => path.basename(write.path))).toEqual([
      "SKILL.md",
      "CONTEXT.md",
    ]);
    expect(plan.directories).toHaveLength(3);
    expect(applyDomainPlan(root, plan)).toEqual([
      ".agents/skills/domain-dsh/SKILL.md",
      ".agents/skills/domain-dsh/CONTEXT.md",
    ]);
    const dir = domainSkillDir(root, "dsh");
    const skill = readFileSync(path.join(dir, "SKILL.md"), "utf8");
    expect(skill).toContain('name: "domain-dsh"');
    expect(skill).toContain("## 触发");
    expect(skill).toContain("## 判断");
    expect(skill).toContain("## 导航");
    expect(skill).toContain("[adr/](adr/)");
    const context = readFileSync(path.join(dir, "CONTEXT.md"), "utf8");
    expect(context).toContain('name: "DSH"');
    expect(context).toContain("relations: []");
    for (const section of ["adr", "questions", "workflows"]) {
      expect(existsSync(path.join(dir, section))).toBe(true);
    }
  });

  test("is idempotent and never overwrites existing files", (): void => {
    const first = planDomainScaffold(root, "dsh");
    applyDomainPlan(root, first);
    const contextPath = path.join(domainSkillDir(root, "dsh"), "CONTEXT.md");
    writeFileSync(contextPath, `${readFileSync(contextPath, "utf8")}\n人工补充\n`, "utf8");
    const second = planDomainScaffold(root, "dsh");
    expect(second.writes).toEqual([]);
    expect(second.existing).toHaveLength(2);
    expect(applyDomainPlan(root, second)).toEqual([]);
    expect(readFileSync(contextPath, "utf8")).toContain("人工补充");
  });

  test("protects an existing manual skill with the same name", (): void => {
    const manual = domainSkillDir(root, "manual");
    mkdirSync(manual, { recursive: true });
    writeFileSync(path.join(manual, "SKILL.md"), "---\nname: domain-manual\n---\n人工\n", "utf8");
    const plan = planDomainScaffold(root, "manual");
    expect(plan.conflict).toContain("不是领域文档");
    expect(plan.writes).toEqual([]);
    expect(applyDomainPlan(root, plan)).toEqual([]);
  });
});

describe("domain documents", (): void => {
  test("numbers adr, question and workflow documents and reads them back", (): void => {
    applyDomainPlan(root, planDomainScaffold(root, "dsh", { name: "DSH" }));
    const adr1 = planDomainDoc(root, "dsh", { type: "adr", title: "第一个决策" });
    expect(adr1.name).toBe("001-第一个决策");
    expect(adr1.relativePath).toBe(".agents/skills/domain-dsh/adr/001-第一个决策.md");
    applyDomainPlan(root, adr1);
    const adr2 = planDomainDoc(root, "dsh", { type: "adr", title: "第二个决策" });
    expect(adr2.name).toBe("002-第二个决策");
    applyDomainPlan(root, adr2);
    const workflow = planDomainDoc(root, "dsh", { type: "workflow", title: "发布流程" });
    expect(workflow.relativePath).toBe(
      ".agents/skills/domain-dsh/workflows/001-发布流程/001-发布流程.md",
    );
    applyDomainPlan(root, workflow);
    const question = planDomainDoc(root, "dsh", {
      type: "question",
      title: "为什么失败",
      description: "排查结论。",
    });
    expect(question.relativePath).toBe(".agents/skills/domain-dsh/questions/001-为什么失败.md");
    applyDomainPlan(root, question);
    const detail = readDomain(root, "dsh");
    expect(detail.entries.adr.map((entry) => entry.name)).toEqual([
      "001-第一个决策",
      "002-第二个决策",
    ]);
    expect(detail.entries.questions[0]?.description).toBe("排查结论。");
    expect(detail.entries.workflows[0]?.name).toBe("001-发布流程");
    expect(detail.docs).toEqual({ adr: 2, questions: 1, workflows: 1 });
  });

  test("rejects invalid titles and missing domains", (): void => {
    applyDomainPlan(root, planDomainScaffold(root, "dsh"));
    expect((): unknown => planDomainDoc(root, "dsh", { type: "adr", title: "no chinese" })).toThrow(
      "标题必须包含中文",
    );
    expect((): unknown => planDomainDoc(root, "dsh", { type: "adr", title: "a/b" })).toThrow();
    expect((): unknown => planDomainDoc(root, "missing", { type: "adr", title: "中文" })).toThrow(
      "Domain not found",
    );
  });
});

describe("domain listing", (): void => {
  test("lists only domain directories with CONTEXT.md", (): void => {
    applyDomainPlan(root, planDomainScaffold(root, "zeta"));
    applyDomainPlan(root, planDomainScaffold(root, "alpha", { name: "Alpha" }));
    const manual = domainSkillDir(root, "manual");
    mkdirSync(manual, { recursive: true });
    writeFileSync(path.join(manual, "SKILL.md"), "---\nname: domain-manual\n---\n", "utf8");
    const domains = listDomains(root);
    expect(domains.map((domain) => domain.slug)).toEqual(["alpha", "zeta"]);
    expect(domains[0]?.name).toBe("Alpha");
    expect(domains[0]?.dir).toBe(".agents/skills/domain-alpha");
    expect(domains[0]?.docs).toEqual({ adr: 0, questions: 0, workflows: 0 });
  });
});
describe("domain write safety", (): void => {
  test("plans a new workspace root that does not exist yet", (): void => {
    const fresh = path.join(root, "fresh-ws");
    const plan = planDomainScaffold(fresh, "dsh");
    expect(plan.conflict).toBeUndefined();
    expect(plan.writes.map((write) => path.basename(write.path))).toEqual([
      "SKILL.md",
      "CONTEXT.md",
    ]);
    expect(existsSync(fresh)).toBe(false);
  });

  test("refuses to follow a symlinked skills directory outside the workspace", (): void => {
    mkdirSync(path.join(root, ".agents"), { recursive: true });
    symlinkSync(outside, path.join(root, ".agents", "skills"));
    expect((): unknown => planDomainScaffold(root, "dsh")).toThrow("目标解析到工作区外");
    const plan = {
      writes: [
        { path: path.join(root, ".agents", "skills", "domain-dsh", "SKILL.md"), content: "x" },
      ],
      directories: [path.join(root, ".agents", "skills", "domain-dsh", "adr")],
    };
    expect((): unknown => applyDomainPlan(root, plan)).toThrow("目标解析到工作区外");
    expect(readdirSync(outside)).toEqual([]);
  });

  test("validates every target before creating anything", (): void => {
    const dir = domainSkillDir(root, "dsh");
    mkdirSync(path.join(dir, "adr"), { recursive: true });
    writeFileSync(path.join(dir, "CONTEXT.md"), "---\nname: dsh\n---\n", "utf8");
    rmSync(path.join(dir, "adr"), { recursive: true, force: true });
    writeFileSync(path.join(dir, "adr"), "blocking file", "utf8");
    const plan = planDomainScaffold(root, "dsh");
    expect((): unknown => applyDomainPlan(root, plan)).toThrow("目标已存在且不是目录");
    expect(existsSync(path.join(dir, "SKILL.md"))).toBe(false);
    expect(existsSync(path.join(dir, "questions"))).toBe(false);
  });

  test("re-plans numbers inside the lock so concurrent creates never collide", (): void => {
    commitDomainScaffold(root, "dsh");
    const first = planDomainDoc(root, "dsh", { type: "adr", title: "并发决策" });
    const second = planDomainDoc(root, "dsh", { type: "adr", title: "并发决策" });
    expect([first.name, second.name]).toEqual(["001-并发决策", "001-并发决策"]);
    const one = commitDomainDoc(root, "dsh", { type: "adr", title: "并发决策" });
    const two = commitDomainDoc(root, "dsh", { type: "adr", title: "并发决策" });
    expect([one.name, two.name]).toEqual(["001-并发决策", "002-并发决策"]);
    expect(one.created).toEqual([".agents/skills/domain-dsh/adr/001-并发决策.md"]);
    expect(two.created).toEqual([".agents/skills/domain-dsh/adr/002-并发决策.md"]);
  });

  test("never overwrites a file that appeared after planning", (): void => {
    commitDomainScaffold(root, "dsh");
    const stale = planDomainDoc(root, "dsh", { type: "adr", title: "迟到" });
    commitDomainDoc(root, "dsh", { type: "adr", title: "迟到", description: "先写入。" });
    expect(applyDomainPlan(root, stale)).toEqual([]);
    const content = readFileSync(path.join(root, stale.relativePath), "utf8");
    expect(content).toContain("先写入。");
  });
});
