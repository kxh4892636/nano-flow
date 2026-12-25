import { domainSkillSlug } from "./paths";

const yamlEscape = (value: string): string =>
  value.replace(/\r?\n|[\r\\"\t]/gu, (character: string): string => {
    if (character === "\\") return "\\\\";
    if (character === '"') return '\\"';
    if (character === "\t") return "\\t";
    return " ";
  });

const singleLine = (value: string): string => value.replace(/\s+/gu, " ").trim();

export interface DomainSkillInput {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly hasDocs?: boolean;
}

export const renderDomainSkill = (input: DomainSkillInput): string => {
  const slug = domainSkillSlug(input.slug);
  const name = singleLine(input.name);
  const description = singleLine(input.description);
  const navigation =
    input.hasDocs === false
      ? [
          `- 尚无领域文档；用 \`nnf domain create-doc --domain ${slug} --type adr|question|workflow --title <标题>\` 新建。`,
          "- [CONTEXT.md](CONTEXT.md) — 术语、边界与跨域关系",
        ].join("\n")
      : [
          "- [CONTEXT.md](CONTEXT.md) — 术语、边界与跨域关系",
          "- [adr/](adr/) — 架构决策",
          "- [questions/](questions/) — 复发问题",
          "- [workflows/](workflows/) — 操作步骤",
        ].join("\n");
  return [
    "---",
    `name: "domain-${yamlEscape(slug)}"`,
    `description: "${yamlEscape(description)}"`,
    "---",
    "",
    `# ${name}`,
    "",
    "## 触发",
    "",
    `处理 ${name} 相关问题、做本领域取舍，或维护本领域文档时加载本技能。`,
    "",
    "## 判断",
    "",
    "先读 [CONTEXT.md](CONTEXT.md) 对齐术语与边界；跨域共享约定放 common，不在本域复制。架构取舍写 `adr/`，复发问题写 `questions/`，可复用步骤写 `workflows/`。",
    "",
    "## 导航",
    "",
    navigation,
    "",
  ].join("\n");
};

export interface DomainContextInput {
  readonly name: string;
  readonly description: string;
}

export const renderContext = (input: DomainContextInput): string => {
  const name = singleLine(input.name);
  const description = singleLine(input.description);
  return [
    "---",
    `name: "${yamlEscape(name)}"`,
    `description: "${yamlEscape(description)}"`,
    "relations: []",
    "---",
    "",
    `# ${name}`,
    "",
    description,
    "",
  ].join("\n");
};

export type DomainDocType = "adr" | "question" | "workflow";

export const renderDomainDoc = (type: DomainDocType, name: string, description: string): string => {
  const header = [
    "---",
    `name: "${yamlEscape(singleLine(name))}"`,
    `description: "${yamlEscape(singleLine(description))}"`,
    ...(type === "adr" ? ["status: proposed"] : []),
    "---",
  ];
  const sections: Readonly<Record<DomainDocType, readonly string[]>> = {
    adr: ["## 决策", "", "## 后果"],
    question: ["## 现象", "", "## 结论"],
    workflow: ["## 步骤"],
  };
  return [
    ...header,
    "",
    `# ${singleLine(name)}`,
    "",
    singleLine(description),
    "",
    ...sections[type],
    "",
  ].join("\n");
};
