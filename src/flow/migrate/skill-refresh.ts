import { renderDomainSkill } from "../domains";

export type SkillRefreshAction =
  | "create"
  | "replace-placeholder"
  | "append-navigation"
  | "rewrite-paths"
  | "unchanged"
  | "manual";

export interface SkillRefreshInput {
  readonly slug: string;
  readonly displayName: string;
  readonly description: string;
  readonly existing: string | undefined;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  readonly hasAdr: boolean;
  readonly hasWorkflows: boolean;
}

export interface SkillRefreshResult {
  readonly content: string;
  readonly changed: boolean;
  readonly action: SkillRefreshAction;
  readonly hints: readonly string[];
}

const descriptionLimit = 144;

const splitFrontmatter = (content: string): { header: string; body: string } | null => {
  const match = /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/u.exec(content);
  if (match === null) return null;
  const header = match[0];
  const rest = content.slice(header.length);
  const body = rest.startsWith("\r\n")
    ? rest.slice(2)
    : rest.startsWith("\n")
      ? rest.slice(1)
      : rest;
  return { header, body };
};

const unquote = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
};

const yamlQuote = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(/\r?\n/gu, " ");

const headerDescription = (header: string): string | null => {
  const match = /^description:\s*(.*)$/mu.exec(header);
  return match === null ? null : unquote(match[1] ?? "");
};

const shortDescription = (description: string): string => {
  const chars = Array.from(description);
  if (chars.length <= descriptionLimit) return description;
  return `${chars.slice(0, descriptionLimit - 1).join("")}…`;
};

const replaceDescription = (header: string, description: string): string => {
  if (Array.from(description).length <= descriptionLimit) return header;
  return header.replace(
    /^description:.*$/mu,
    `description: "${yamlQuote(shortDescription(description))}"`,
  );
};

const scopeSection = (body: string, fullDescription: string): string => {
  if (Array.from(fullDescription).length <= descriptionLimit) return body;
  if (body.includes("## 领域范围")) return body;
  return `${body.replace(/\s*$/u, "")}\n\n## 领域范围\n\n${fullDescription}\n`;
};

const placeholderLine = /^读取\s+.+?\s*领域文档[。.]?$/u;

const isPlaceholder = (body: string): boolean => {
  const lines = body
    .split(/\r?\n/u)
    .map((line: string): string => line.trim())
    .filter((line: string): boolean => line !== "");
  if (lines.length === 0) return true;
  return lines.length === 1 && placeholderLine.test(lines[0] ?? "");
};

const navigationLines = (hasAdr: boolean, hasWorkflows: boolean): readonly string[] => [
  "- [CONTEXT.md](CONTEXT.md) — 术语、边界与跨域关系",
  ...(hasAdr ? ["- [adr/](adr/) — 架构决策"] : []),
  "- [questions/](questions/) — 复发问题",
  ...(hasWorkflows ? ["- [workflows/](workflows/) — 操作步骤"] : []),
];

const pruneNavigation = (body: string, hasAdr: boolean, hasWorkflows: boolean): string => {
  const allowed = new Set(navigationLines(hasAdr, hasWorkflows));
  return body
    .split("\n")
    .filter((line: string): boolean => {
      if (!/^- \[(?:CONTEXT\.md|adr\/|questions\/|workflows\/)\]\(/u.test(line)) return true;
      return allowed.has(line);
    })
    .join("\n");
};

const rewriteLiteralPaths = (
  body: string,
  moves: readonly { readonly from: string; readonly to: string }[],
): string => {
  let next = body;
  const ordered = [...moves]
    .filter((move): boolean => move.from !== "" && move.from !== move.to)
    .sort((left, right): number => right.from.length - left.from.length);
  for (const move of ordered) next = next.split(move.from).join(move.to);
  return next;
};

const templateBody = (input: SkillRefreshInput, description: string): string => {
  const rendered = renderDomainSkill({
    slug: input.slug,
    name: input.displayName,
    description: shortDescription(description),
    hasDocs: true,
  });
  const parts = splitFrontmatter(rendered);
  const body = parts === null ? rendered : parts.body;
  return scopeSection(
    pruneNavigation(body, input.hasAdr, input.hasWorkflows).replace(/\s*$/u, "\n"),
    description,
  );
};

const appendNavigation = (body: string, hasAdr: boolean, hasWorkflows: boolean): string => {
  const trimmed = body.replace(/\s*$/u, "");
  const nav = ["## 导航", "", ...navigationLines(hasAdr, hasWorkflows)].join("\n");
  return `${trimmed === "" ? "" : `${trimmed}\n\n`}${nav}\n`;
};

const createContent = (input: SkillRefreshInput): string => {
  const description = input.description;
  const body = templateBody(input, description);
  const header = [
    "---",
    `name: "domain-${input.slug}"`,
    `description: "${yamlQuote(shortDescription(description))}"`,
    "---",
  ].join("\n");
  return `${header}\n${body}`;
};

const existingContent = (
  input: SkillRefreshInput,
  parts: { header: string; body: string },
): SkillRefreshResult => {
  const fullDescription = headerDescription(parts.header) ?? input.description;
  const header = replaceDescription(parts.header, fullDescription);
  const longDescription = Array.from(fullDescription).length > descriptionLimit;
  const descriptionHint = longDescription
    ? ["超长 description 原文已保留在正文『领域范围』，头部取 144 字摘要"]
    : [];
  if (isPlaceholder(parts.body)) {
    const content = `${header}\n${templateBody(input, fullDescription)}`;
    return {
      content,
      changed: content !== input.existing,
      action: "replace-placeholder",
      hints: [
        "已用通用模板替换占位正文并保留原 description；领域特有触发条件与判断指引请人工提炼",
        ...descriptionHint,
      ],
    };
  }
  let body = rewriteLiteralPaths(parts.body, input.moves);
  const rewritten = body !== parts.body;
  let appended = false;
  if (!/\]\([^)]*CONTEXT\.md[^)]*\)/u.test(body)) {
    body = appendNavigation(body, input.hasAdr, input.hasWorkflows);
    appended = true;
  }
  body = scopeSection(body, fullDescription);
  const content = `${header}\n${body}`;
  const changed = content !== input.existing;
  const action: SkillRefreshAction = appended
    ? "append-navigation"
    : rewritten
      ? "rewrite-paths"
      : changed
        ? "rewrite-paths"
        : "unchanged";
  const hints = [
    "保留手写正文；请人工核对触发条件与判断指引" +
      (appended ? "（已追加导航）" : "") +
      (rewritten ? "（已改写旧路径字面量）" : ""),
    ...descriptionHint,
    ...(body.includes(".agents/domains/") ? ["仍含旧路径，请人工处理"] : []),
  ];
  return { content, changed, action, hints };
};

export const refreshDomainSkill = (input: SkillRefreshInput): SkillRefreshResult => {
  if (input.existing === undefined) {
    return {
      content: createContent(input),
      changed: true,
      action: "create",
      hints: [
        "新建通用模板；请按领域补充触发条件与判断指引",
        ...(Array.from(input.description).length > descriptionLimit
          ? ["超长 description 原文已保留在正文『领域范围』，头部取 144 字摘要"]
          : []),
      ],
    };
  }
  const parts = splitFrontmatter(input.existing);
  if (
    parts === null ||
    !/\nname:/u.test(parts.header) ||
    headerDescription(parts.header) === null
  ) {
    return {
      content: input.existing,
      changed: false,
      action: "manual",
      hints: ["SKILL.md 头部缺失或无法解析，未改写；请人工修复"],
    };
  }
  return existingContent(input, parts);
};
