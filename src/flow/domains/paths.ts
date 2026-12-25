import path from "node:path";

const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export const isDomainSlug = (value: string): boolean => kebab.test(value);

// 兼容迁移输入：把显示名或目录名归一到 kebab-case slug。
export const domainSkillSlug = (name: string): string => {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (!isDomainSlug(normalized)) {
    throw new Error(`Domain slug must be kebab-case: ${JSON.stringify(name)}`);
  }
  return normalized;
};

export const domainSkillName = (slug: string): string => `domain-${domainSkillSlug(slug)}`;

export const domainsRoot = (root: string): string =>
  path.join(path.resolve(root), ".agents", "skills");

export const domainSkillDir = (root: string, slug: string): string =>
  path.join(domainsRoot(root), domainSkillName(slug));

export const domainSkillRelativeDir = (slug: string): string =>
  `.agents/skills/${domainSkillName(slug)}`;
