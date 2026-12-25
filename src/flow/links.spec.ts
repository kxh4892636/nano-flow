import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  collectMarkdownFiles,
  compactDuplicateInlineLinks,
  decodeLinkPath,
  encodeLinkPath,
  relabelMarkdownLinks,
  resolveLinkTarget,
  rewriteMarkdownLinks,
  rewriteWorkspaceLinks,
  unwrapMarkdownLinks,
  validateMarkdownLinks,
} from "./links";

const tempDirs: string[] = [];

const makeRoot = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nf-links-"));
  tempDirs.push(root);
  return root;
};

const write = (root: string, relative: string, content: string): string => {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  return file;
};

afterEach((): void => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("link encoding", (): void => {
  test("encodes and decodes paths with dsh linkTarget semantics", (): void => {
    expect(encodeLinkPath("001-中文 标题[1]%.md")).toBe("001-中文%20标题%5B1%5D%25.md");
    expect(decodeLinkPath("%E7%9B%AE%E6%A0%87%20a.md")).toBe("目标 a.md");
    expect(decodeLinkPath("%ZZ")).toBe("%ZZ");
  });

  test("parses relative targets and skips external, anchor, absolute and placeholders", (): void => {
    expect(resolveLinkTarget("../adr/001-中文.md#部分?x")).toEqual({
      path: "../adr/001-中文.md",
      suffix: "#部分?x",
    });
    expect(resolveLinkTarget("<a b.md>")).toEqual({ path: "a b.md", suffix: "" });
    expect(resolveLinkTarget("https://example.com/a.md")).toBeNull();
    expect(resolveLinkTarget("mailto:a@b.c")).toBeNull();
    expect(resolveLinkTarget("doc:<id>")).toBeNull();
    expect(resolveLinkTarget("#anchor")).toBeNull();
    expect(resolveLinkTarget("/abs.md")).toBeNull();
    expect(resolveLinkTarget("{{placeholder}}.md")).toBeNull();
    expect(resolveLinkTarget("")).toBeNull();
  });
});

describe("rewriteMarkdownLinks", (): void => {
  const moves = [
    { from: ".agents/domains/x", to: ".agents/skills/domain-x" },
    { from: ".agents/domains/x/plans", to: ".agents/plans" },
    { from: ".agents/domains/dsh", to: ".agents/skills/domain-dsh" },
  ];

  test("rewrites moved sources and targets while preserving code, external links and broken baseline", (): void => {
    const root = makeRoot();
    write(root, "repos/nano-flow/a.md", "repo\n");
    write(root, ".agents/domains/x/adr/001-决策.md", "# adr\n");
    write(root, ".agents/domains/dsh/CONTEXT.md", "# dsh\n");
    write(root, ".agents/domains/x/plans/active/2026-01-01-示例/spec.md", "# spec\n");
    write(root, ".agents/domains/x/assets/a b.png", "png");
    const oldFile = write(
      root,
      ".agents/domains/x/CONTEXT.md",
      [
        "---",
        "name: X",
        'note: "[front](plans/active/2026-01-01-示例/spec.md)"',
        "---",
        "# X",
        "",
        "- [ADR](adr/001-决策.md)",
        "- [dsh](../dsh/CONTEXT.md)",
        "- [repo](../../../repos/nano-flow/a.md)",
        "- [plan](plans/active/2026-01-01-示例/spec.md)",
        "- [frag](plans/active/2026-01-01-示例/spec.md#%E6%A0%87%E9%A2%98)",
        "- ![图](assets/a%20b.png)",
        "- [ext](https://example.com/a.md)",
        "- [anchor](#标题)",
        "- [missing](adr/nope.md)",
        "- [doc](doc:<id>)",
        "- `[inline](plans/active/2026-01-01-示例/spec.md)`",
        "- <!-- [comment](plans/active/2026-01-01-示例/spec.md) -->",
        "```",
        "[fence](plans/active/2026-01-01-示例/spec.md)",
        "```",
        "",
      ].join("\n"),
    );
    const newFile = path.join(root, ".agents/skills/domain-x/CONTEXT.md");
    const result = rewriteMarkdownLinks(readFileSync(oldFile, "utf8"), {
      file: oldFile,
      newFile,
      moves,
      root,
    });
    expect(result.changed).toBe(true);
    expect(result.rewrites).toEqual([
      { line: 8, from: "../dsh/CONTEXT.md", to: "../domain-dsh/CONTEXT.md" },
      {
        line: 10,
        from: "plans/active/2026-01-01-示例/spec.md",
        to: "../../plans/active/2026-01-01-示例/spec.md",
      },
      {
        line: 11,
        from: "plans/active/2026-01-01-示例/spec.md#%E6%A0%87%E9%A2%98",
        to: "../../plans/active/2026-01-01-示例/spec.md#%E6%A0%87%E9%A2%98",
      },
    ]);
    expect(result.content).toContain("- [ADR](adr/001-决策.md)");
    expect(result.content).toContain("- [dsh](../domain-dsh/CONTEXT.md)");
    expect(result.content).toContain("- [repo](../../../repos/nano-flow/a.md)");
    expect(result.content).toContain("- [plan](../../plans/active/2026-01-01-示例/spec.md)");
    expect(result.content).toContain("- ![图](assets/a%20b.png)");
    expect(result.content).toContain("- [ext](https://example.com/a.md)");
    expect(result.content).toContain("- [anchor](#标题)");
    expect(result.content).toContain("- [missing](adr/nope.md)");
    expect(result.content).toContain("- [doc](doc:<id>)");
    expect(result.content).toContain("`[inline](plans/active/2026-01-01-示例/spec.md)`");
    expect(result.content).toContain("<!-- [comment](plans/active/2026-01-01-示例/spec.md) -->");
    expect(result.content).toContain("[fence](plans/active/2026-01-01-示例/spec.md)");
    expect(result.content).toContain('note: "[front](plans/active/2026-01-01-示例/spec.md)"');
  });

  test("rewrites external docs pointing at moved targets", (): void => {
    const root = makeRoot();
    write(root, ".agents/domains/x/plans/active/2026-01-01-示例/spec.md", "# spec\n");
    write(root, ".agents/domains/dsh/CONTEXT.md", "# dsh\n");
    write(root, ".agents/domains/x/CONTEXT.md", "# x\n");
    const file = write(
      root,
      "AGENTS.md",
      [
        "[plan](.agents/domains/x/plans/active/2026-01-01-示例/spec.md)",
        "[dsh](.agents/domains/dsh/CONTEXT.md)",
        "[x](.agents/domains/x/CONTEXT.md)",
        "[gone](.agents/domains/x/missing.md)",
      ].join("\n"),
    );
    const result = rewriteMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      moves,
      root,
    });
    expect(result.content).toBe(
      [
        "[plan](.agents/plans/active/2026-01-01-示例/spec.md)",
        "[dsh](.agents/skills/domain-dsh/CONTEXT.md)",
        "[x](.agents/skills/domain-x/CONTEXT.md)",
        "[gone](.agents/domains/x/missing.md)",
      ].join("\n"),
    );
    expect(result.rewrites.map((rewrite) => rewrite.line)).toEqual([1, 2, 3]);
  });

  test("handles angle destinations, reference definitions, query suffixes and trailing slashes", (): void => {
    const root = makeRoot();
    write(root, ".agents/domains/x/other/说明 文件.md", "# other\n");
    write(root, ".agents/domains/dsh/CONTEXT.md", "# dsh\n");
    mkdirSync(path.join(root, ".agents/domains/x/plans/active"), { recursive: true });
    const file = write(
      root,
      ".agents/domains/x/adr/001-决策.md",
      [
        '[angle](<../other/说明 文件.md> "标题")',
        '[ref]: ../../dsh/CONTEXT.md "ref title"',
        "[query](../other/说明%20文件.md?raw=1#部分)",
        "[dir](../plans/)",
      ].join("\n"),
    );
    const newFile = path.join(root, ".agents/skills/domain-x/adr/001-决策.md");
    const result = rewriteMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      newFile,
      moves,
      root,
    });
    expect(result.content).toBe(
      [
        '[angle](<../other/说明%20文件.md> "标题")',
        '[ref]: ../../domain-dsh/CONTEXT.md "ref title"',
        "[query](../other/说明%20文件.md?raw=1#部分)",
        "[dir](../../../plans/)",
      ].join("\n"),
    );
  });

  test("keeps ./ prefix when a moved file needs a non-dot relative path", (): void => {
    const root = makeRoot();
    write(root, ".agents/plans/b.md", "# b\n");
    const file = write(root, ".agents/plans/a.md", "[b](./b.md)\n");
    const newFile = path.join(root, ".agents/a.md");
    const result = rewriteMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      newFile,
      moves: [{ from: ".agents/plans/a.md", to: ".agents/a.md" }],
      root,
    });
    expect(result.content).toBe("[b](./plans/b.md)\n");
  });

  test("keeps unmatched backticks literal so later links are still rewritten", (): void => {
    const root = makeRoot();
    write(root, ".agents/skills/domain-x/workflows/011-流程/011-流程.md", "# workflow\n");
    write(root, ".agents/plans/active/2026-01-01-示例/spec.md", "# spec\n");
    write(root, ".agents/plans/active/2026-01-01-示例/note.md", "# note\n");
    const file = write(
      root,
      ".agents/skills/domain-x/workflows/011-流程/011-流程.md",
      [
        "2. 动态文本转义：`& < > \" ' * _ ~ ` [ ]`，防止注入（提交 `a22d56d`，note `019`）。",
        "",
        "- [note](../../../../plans/active/2026-01-01-示例/note.md) — 说明。",
        "- [spec](../../../../plans/active/2026-01-01-示例/spec.md) — 说明。",
      ].join("\n"),
    );
    const report = rewriteWorkspaceLinks(root, [
      {
        from: ".agents/plans/active/2026-01-01-示例",
        to: ".agents/plans/reference/2026-01-01-示例",
      },
    ]);
    expect(report.changes.map((change) => change.path)).toEqual([file]);
    expect(report.changes[0]?.after).toContain(
      "[note](../../../../plans/reference/2026-01-01-示例/note.md)",
    );
    expect(report.changes[0]?.after).toContain(
      "[spec](../../../../plans/reference/2026-01-01-示例/spec.md)",
    );
    expect(report.newBroken).toEqual([]);
  });

  test("pairs inline code per paragraph and leaves unmatched backticks literal", (): void => {
    const root = makeRoot();
    write(root, ".agents/plans/active/2026-01-01-示例/spec.md", "# spec\n");
    write(root, ".agents/plans/active/2026-01-01-示例/note.md", "# note\n");
    const file = write(
      root,
      ".agents/skills/domain-x/CONTEXT.md",
      [
        "`code starts",
        "[inside](../../plans/active/2026-01-01-示例/spec.md) ends`",
        "",
        "odd `~ ` [ ]` paragraph",
        "",
        "[after](../../plans/active/2026-01-01-示例/spec.md)",
      ].join("\n"),
    );
    const report = rewriteWorkspaceLinks(root, [
      {
        from: ".agents/plans/active/2026-01-01-示例",
        to: ".agents/plans/reference/2026-01-01-示例",
      },
    ]);
    expect(report.changes.map((change) => change.path)).toEqual([file]);
    const after = report.changes[0]?.after ?? "";
    expect(after).toContain("[inside](../../plans/active/2026-01-01-示例/spec.md) ends`");
    expect(after).toContain("[after](../../plans/reference/2026-01-01-示例/spec.md)");
    expect(report.newBroken).toEqual([]);
  });

  test("compacts duplicate inline links into reference definitions before 相关", (): void => {
    const content = [
      "---",
      'name: "x"',
      "---",
      "# Title",
      "[1]: other.md",
      "",
      "[dup](a.md)",
      "`[code](a.md)`",
      "[dup2](a.md)",
      "[unique](b.md)",
      "```",
      "[fence](a.md)",
      "```",
      "",
      "## 相关",
      "- [rel](a.md) — 原因",
      "",
    ].join("\n");
    const result = compactDuplicateInlineLinks(content);
    expect(result.changed).toBe(true);
    expect(result.content).toContain("[dup][2]");
    expect(result.content).toContain("[dup2][2]");
    expect(result.content).toContain("[unique](b.md)");
    expect(result.content).toContain("`[code](a.md)`");
    expect(result.content).toContain("[fence](a.md)");
    expect(result.content).toContain("[2]: a.md\n\n## 相关");
    expect(result.content).toContain("- [rel](a.md) — 原因");
    expect(compactDuplicateInlineLinks(result.content)).toEqual({
      content: result.content,
      changed: false,
    });
  });

  test("appends reference definitions at the end and leaves non-duplicates alone", (): void => {
    const content = "[a](x.md)\n[b](y.md)\n[a2](x.md)\n";
    const result = compactDuplicateInlineLinks(content);
    expect(result.content).toBe("[a][1]\n[b](y.md)\n[a2][1]\n\n[1]: x.md\n");
    expect(compactDuplicateInlineLinks("[a](x.md)\n[b](y.md)\n")).toEqual({
      content: "[a](x.md)\n[b](y.md)\n",
      changed: false,
    });
  });

  test("ignores headings inside code fences and inserts before 追踪 Note", (): void => {
    const fenced = compactDuplicateInlineLinks("[a](x.md)\n[b](x.md)\n\n```md\n## 相关\n```\n");
    expect(fenced.content).toBe("[a][1]\n[b][1]\n\n```md\n## 相关\n```\n\n[1]: x.md\n");
    const tracked = compactDuplicateInlineLinks("[a](x.md)\n[b](x.md)\n\n## 追踪 Note\n");
    expect(tracked.content).toBe("[a][1]\n[b][1]\n\n[1]: x.md\n\n## 追踪 Note\n");
  });

  test("adds a blank line before inserted definitions", (): void => {
    const result = compactDuplicateInlineLinks("text [a](x.md) [b](x.md)\n## 相关\n");
    expect(result.content).toBe("text [a][1] [b][1]\n\n[1]: x.md\n\n## 相关\n");
  });

  test("stops inline code pairing at ATX headings", (): void => {
    const root = makeRoot();
    const file = write(
      root,
      ".agents/skills/domain-x/CONTEXT.md",
      "a `open\n## 相关\n- [t](missing.md) — 原因\n",
    );
    const check = validateMarkdownLinks(root);
    expect(check.checked).toBe(1);
    expect(check.broken).toEqual([{ file, line: 3, target: "missing.md", reason: "missing" }]);
  });

  test("scans, validates and rewrites reference definitions with anchors", (): void => {
    const root = makeRoot();
    const file = write(
      root,
      ".agents/plans/active/p/spec.md",
      ["[ok]: target.md#部分", "[missing]: nope.md#x", "", "```", "[code]: target.md", "```"].join(
        "\n",
      ),
    );
    write(root, ".agents/plans/active/p/target.md", "# target\n");
    const check = validateMarkdownLinks(root);
    expect(check.broken).toEqual([{ file, line: 2, target: "nope.md#x", reason: "missing" }]);
    const result = rewriteMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      moves: [
        {
          from: ".agents/plans/active/p/target.md",
          to: ".agents/plans/active/p/sub/target.md",
        },
      ],
      root,
    });
    expect(result.content).toContain("[ok]: sub/target.md#部分");
    expect(result.content).toContain("[missing]: nope.md#x");
    expect(result.content).toContain("[code]: target.md");
  });

  test("unwraps only links to deprecated targets, including reference definitions and usages", (): void => {
    const root = makeRoot();
    const oldMap = path.join(root, ".agents/domains/CONTEXT-MAP.md");
    const file = write(
      root,
      ".agents/domains/common/CONTEXT.md",
      [
        "[CONTEXT-MAP.md](../CONTEXT-MAP.md)",
        "[map][m]",
        "inline `[code](../CONTEXT-MAP.md)` [CONTEXT-MAP.md](../CONTEXT-MAP.md)",
        "```",
        "[fence](../CONTEXT-MAP.md)",
        "```",
        "[ext](https://example.com/CONTEXT-MAP.md)",
        "![img](../CONTEXT-MAP.md)",
        "",
        "[m]: ../CONTEXT-MAP.md",
        "[other]: ../../other.md",
      ].join("\n"),
    );
    const result = unwrapMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      root,
      targets: [oldMap],
    });
    expect(result.changed).toBe(true);
    expect(result.content).toContain("CONTEXT-MAP.md\n");
    expect(result.content).toContain("\nmap\n");
    expect(result.content).toContain("inline `[code](../CONTEXT-MAP.md)` CONTEXT-MAP.md\n");
    expect(result.content).toContain("[fence](../CONTEXT-MAP.md)");
    expect(result.content).toContain("[ext](https://example.com/CONTEXT-MAP.md)");
    expect(result.content).toContain("![img](../CONTEXT-MAP.md)");
    expect(result.content).not.toContain("[m]:");
    expect(result.content).toContain("[other]: ../../other.md");
  });

  test("relabels inline and reference uses without losing definitions or code", (): void => {
    const root = makeRoot();
    const oldMap = path.join(root, ".agents/domains/CONTEXT-MAP.md");
    const file = write(
      root,
      ".agents/domains/common/CONTEXT.md",
      [
        "- [CONTEXT-MAP.md](../CONTEXT-MAP.md) — 总图",
        "- [CONTEXT-MAP.md][m] — 总图",
        "`[CONTEXT-MAP.md](../CONTEXT-MAP.md)`",
        "[m]: ../CONTEXT-MAP.md",
        "[other]: ../other.md",
      ].join("\n"),
    );
    const result = relabelMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      root,
      targets: [oldMap],
      from: "CONTEXT-MAP.md",
      to: "CONTEXT.md",
    });
    expect(result.changed).toBe(true);
    expect(result.content).toContain("- [CONTEXT.md](../CONTEXT-MAP.md) — 总图");
    expect(result.content).toContain("- [CONTEXT.md][m] — 总图");
    expect(result.content).toContain("`[CONTEXT-MAP.md](../CONTEXT-MAP.md)`");
    expect(result.content).toContain("[m]: ../CONTEXT-MAP.md");
    expect(result.content).toContain("[other]: ../other.md");
  });

  test("expands shortcut and collapsed references while keeping definition keys", (): void => {
    const root = makeRoot();
    const oldMap = path.join(root, ".agents/domains/CONTEXT-MAP.md");
    const file = write(
      root,
      ".agents/domains/common/CONTEXT.md",
      [
        "- [CONTEXT-MAP.md] — 短引用",
        "- [CONTEXT-MAP.md][] — 折叠引用",
        "- [CONTEXT-MAP.md][m] — 显式引用",
        "[CONTEXT-MAP.md]: ../CONTEXT-MAP.md",
        "[m]: ../CONTEXT-MAP.md",
      ].join("\n"),
    );
    const result = relabelMarkdownLinks(readFileSync(file, "utf8"), {
      file,
      root,
      targets: [oldMap],
      from: "CONTEXT-MAP.md",
      to: "CONTEXT.md",
    });
    expect(result.changed).toBe(true);
    expect(result.content).toContain("- [CONTEXT.md][CONTEXT-MAP.md] — 短引用");
    expect(result.content).toContain("- [CONTEXT.md][CONTEXT-MAP.md] — 折叠引用");
    expect(result.content).toContain("- [CONTEXT.md][m] — 显式引用");
    expect(result.content).toContain("[CONTEXT-MAP.md]: ../CONTEXT-MAP.md");
    expect(result.content).toContain("[m]: ../CONTEXT-MAP.md");
  });

  test("returns unchanged content when nothing moves", (): void => {
    const root = makeRoot();
    write(root, "a.md", "# a\n");
    write(root, "b.md", "# b\n");
    const file = path.join(root, "a.md");
    const result = rewriteMarkdownLinks("[b](b.md)\n", { file, moves: [], root });
    expect(result).toEqual({ content: "[b](b.md)\n", changed: false, rewrites: [] });
  });
});

describe("workspace link rewrite and validation", (): void => {
  const moves = [
    { from: ".agents/domains/x", to: ".agents/skills/domain-x" },
    { from: ".agents/domains/x/plans", to: ".agents/plans" },
    { from: ".agents/domains/dsh", to: ".agents/skills/domain-dsh" },
  ];

  test("plans changes before move and skips private logs and local state", (): void => {
    const root = makeRoot();
    write(root, "repos/nano-flow/a.md", "# repo\n");
    write(root, ".agents/domains/x/adr/001-决策.md", "# adr\n");
    write(root, ".agents/domains/dsh/CONTEXT.md", "# dsh\n");
    const context = write(
      root,
      ".agents/domains/x/CONTEXT.md",
      "[repo](../../../repos/nano-flow/a.md)\n[broken](missing.md)\n[adr](adr/001-决策.md)\n[dsh](../dsh/CONTEXT.md)\n",
    );
    const spec = write(
      root,
      ".agents/domains/x/plans/active/2026-01-01-示例/spec.md",
      [
        "[adr](../../../adr/001-决策.md)",
        "[repo](../../../../../../repos/nano-flow/a.md)",
        "",
      ].join("\n"),
    );
    const agents = write(
      root,
      "AGENTS.md",
      "[plan](.agents/domains/x/plans/active/2026-01-01-示例/spec.md)\n",
    );
    write(root, ".agents/domains/x/plans/active/2026-01-01-示例/log.md", "[p](spec.md)\n");
    write(root, ".agents/.local/note.md", "[p](.agents/domains/x/CONTEXT.md)\n");
    const report = rewriteWorkspaceLinks(root, moves);
    expect(report.changes.map((change) => change.path).sort()).toEqual(
      [agents, context, spec].sort(),
    );
    const byPath = new Map(report.changes.map((change) => [change.path, change]));
    expect(byPath.get(agents)?.newFile).toBe(agents);
    expect(byPath.get(agents)?.after).toBe(
      "[plan](.agents/plans/active/2026-01-01-示例/spec.md)\n",
    );
    expect(byPath.get(context)?.newFile).toBe(
      path.join(root, ".agents/skills/domain-x/CONTEXT.md"),
    );
    expect(byPath.get(context)?.before).toContain("[repo](../../../repos/nano-flow/a.md)");
    expect(byPath.get(context)?.after).toContain("[repo](../../../repos/nano-flow/a.md)");
    expect(byPath.get(context)?.after).toContain("[adr](adr/001-决策.md)");
    expect(byPath.get(context)?.after).toContain("[dsh](../domain-dsh/CONTEXT.md)");
    expect(byPath.get(spec)?.after).toContain("[adr](../../../skills/domain-x/adr/001-决策.md)");
    expect(byPath.get(spec)?.after).toContain("[repo](../../../../repos/nano-flow/a.md)");
    expect(report.broken.map((link) => [link.target, link.reason])).toEqual([
      ["missing.md", "missing"],
    ]);
    expect(report.newBroken).toEqual([]);
    expect(readFileSync(context, "utf8")).toContain("../../../repos/nano-flow/a.md");
  });

  test("supports applied mode after directories moved", (): void => {
    const root = makeRoot();
    write(root, "repos/nano-flow/a.md", "# repo\n");
    write(root, ".agents/skills/domain-x/adr/001-决策.md", "# adr\n");
    write(root, ".agents/plans/active/2026-01-01-示例/spec.md", "# spec\n");
    write(
      root,
      ".agents/skills/domain-x/CONTEXT.md",
      "[repo](../../../repos/nano-flow/a.md)\n[plan](../../plans/active/2026-01-01-示例/spec.md)\n",
    );
    write(root, "AGENTS.md", "[plan](.agents/domains/x/plans/active/2026-01-01-示例/spec.md)\n");
    const report = rewriteWorkspaceLinks(root, moves, { applied: true });
    expect(report.changes.map((change) => change.path)).toEqual([path.join(root, "AGENTS.md")]);
    expect(report.changes[0]?.after).toBe("[plan](.agents/plans/active/2026-01-01-示例/spec.md)\n");
    expect(report.newBroken).toEqual([]);
  });

  test("validates missing, outside and private links without touching code or external URLs", (): void => {
    const root = makeRoot();
    write(root, ".agents/plans/active/p/log.md", "# private\n");
    const file = write(
      root,
      ".agents/plans/active/p/spec.md",
      [
        "[ok](log.md)",
        "[missing](missing.md)",
        "[outside](../../../../../outside.md)",
        "[ext](https://example.com/a.md)",
        "[anchor](#标题)",
        "`[code](missing.md)`",
        "```",
        "[fence](missing.md)",
        "```",
      ].join("\n"),
    );
    const report = validateMarkdownLinks(root);
    expect(report.checked).toBe(3);
    expect(report.broken).toEqual([
      { file, line: 1, target: "log.md", reason: "private" },
      { file, line: 2, target: "missing.md", reason: "missing" },
      { file, line: 3, target: "../../../../../outside.md", reason: "outside" },
    ]);
  });

  test("collects only .agents public docs and root rule files by default", (): void => {
    const root = makeRoot();
    write(root, "AGENTS.md", "# agents\n");
    write(root, "README.md", "# readme\n");
    write(root, ".agents/CONTEXT-MAP.md", "# map\n");
    write(root, ".agents/domains/legacy/CONTEXT.md", "# legacy\n");
    write(root, ".agents/skills/domain-x/SKILL.md", "# skill\n");
    write(root, ".agents/skills/browser-skill/SKILL.md", "# manual skill\n");
    write(root, ".agents/plans/active/p/log.md", "# log\n");
    write(root, ".agents/plans/active/p/artifacts/raw.md", "# artifact\n");
    write(root, ".agents/.local/note.md", "# local\n");
    write(root, ".agents/plans/active/p/node_modules/pkg/README.md", "# pkg\n");
    write(root, ".agents/plans/active/p/spec.md", "# spec\n");
    write(root, "inbox/note.md", "# inbox\n");
    write(root, "repos/wiki/note.md", "# wiki\n");
    write(root, "repos/wiki/node_modules/pkg/README.md", "# pkg\n");
    expect(collectMarkdownFiles(root)).toEqual(
      [
        path.join(root, ".agents/domains/legacy/CONTEXT.md"),
        path.join(root, ".agents/plans/active/p/spec.md"),
        path.join(root, ".agents/skills/domain-x/SKILL.md"),
        path.join(root, "AGENTS.md"),
      ].sort(),
    );
    expect(collectMarkdownFiles(root)).not.toContain(path.join(root, ".agents/CONTEXT-MAP.md"));
    expect(collectMarkdownFiles(root, [".agents/CONTEXT-MAP.md"])).toEqual([
      path.join(root, ".agents/CONTEXT-MAP.md"),
    ]);
    expect(collectMarkdownFiles(root, ["repos/wiki"])).toEqual([
      path.join(root, "repos/wiki/note.md"),
    ]);
    expect(collectMarkdownFiles(root, [".agents/skills"])).toContain(
      path.join(root, ".agents/skills/browser-skill/SKILL.md"),
    );
    expect(() => collectMarkdownFiles(root, ["../outside"])).toThrow(
      "Link scan path is outside workspace",
    );
  });

  test("handles shared move destinations from multiple sources", (): void => {
    const root = makeRoot();
    write(root, ".agents/domains/a/plans/archived/p1/spec.md", "[ok](note.md)\n");
    write(root, ".agents/domains/a/plans/archived/p1/note.md", "# note\n");
    write(root, ".agents/domains/b/plans/archived/p2/spec.md", "[missing](ghost.md)\n");
    const report = rewriteWorkspaceLinks(root, [
      { from: ".agents/domains/a", to: ".agents/skills/domain-a" },
      { from: ".agents/domains/a/plans/archived", to: ".agents/plans/backup" },
      { from: ".agents/domains/b", to: ".agents/skills/domain-b" },
      { from: ".agents/domains/b/plans/archived", to: ".agents/plans/backup" },
    ]);
    expect(report.newBroken).toEqual([]);
    expect(report.broken.map((link) => [path.relative(root, link.file), link.target])).toEqual([
      [".agents/plans/backup/p2/spec.md", "ghost.md"],
    ]);
  });

  test("rejects applied mode when multiple moves share one destination", (): void => {
    const root = makeRoot();
    write(root, ".agents/plans/backup/p1/spec.md", "# spec\n");
    expect(() =>
      rewriteWorkspaceLinks(
        root,
        [
          { from: ".agents/domains/a/plans/archived", to: ".agents/plans/backup" },
          { from: ".agents/domains/b/plans/archived", to: ".agents/plans/backup" },
        ],
        { applied: true },
      ),
    ).toThrow("applied mode requires unique move targets");
  });

  test("leaves external directories untouched by default and rewrites them only when explicit", (): void => {
    const root = makeRoot();
    write(root, ".agents/plans/active/2026-01-01-示例/spec.md", "# spec\n");
    write(root, ".agents/plans/active/2026-01-01-示例/note.md", "# note\n");
    const agents = write(
      root,
      "AGENTS.md",
      "[spec](.agents/plans/active/2026-01-01-示例/spec.md)\n",
    );
    const inbox = write(
      root,
      "inbox/note.md",
      "[spec](../.agents/plans/active/2026-01-01-示例/spec.md)\n",
    );
    const moves = [
      {
        from: ".agents/plans/active/2026-01-01-示例",
        to: ".agents/plans/reference/2026-01-01-示例",
      },
    ];
    const report = rewriteWorkspaceLinks(root, moves);
    expect(report.changes.map((change) => change.path)).toEqual([agents]);
    expect(report.changes[0]?.after).toBe(
      "[spec](.agents/plans/reference/2026-01-01-示例/spec.md)\n",
    );
    expect(readFileSync(inbox, "utf8")).toBe(
      "[spec](../.agents/plans/active/2026-01-01-示例/spec.md)\n",
    );
    const explicit = rewriteWorkspaceLinks(root, moves, { dirs: ["inbox"] });
    expect(explicit.changes.map((change) => change.path)).toEqual([inbox]);
    expect(explicit.changes[0]?.after).toBe(
      "[spec](../.agents/plans/reference/2026-01-01-示例/spec.md)\n",
    );
    expect(explicit.newBroken).toEqual([]);
  });
});
