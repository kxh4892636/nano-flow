import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareSkillPaths,
  hashSkillFiles,
  isShippedSkillFile,
  readSkillFiles,
} from "../src/builtins/self/skill-files.ts";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillsRoot = path.join(packageRoot, "skills");
const outputArgument = process.argv.indexOf("--output");
const outputPath =
  outputArgument === -1
    ? path.join(packageRoot, "src", "builtins", "self", "generated-skill-manifest.ts")
    : path.resolve(process.argv[outputArgument + 1] ?? "");
const frontmatterName = (content) => {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const nameLine = match?.[1].match(/^name:\s*(.+)$/m);
  if (nameLine === null || nameLine === undefined) return undefined;
  const raw = nameLine[1].trim();
  const quoted =
    (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"));
  return quoted ? raw.slice(1, -1) : raw;
};

const generateManifest = async () => {
  const packageMetadata = JSON.parse(
    await readFile(path.join(packageRoot, "package.json"), "utf8"),
  );
  const skillDirectories = (await readdir(skillsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => compareSkillPaths(left.name, right.name));
  const skills = [];
  for (const directory of skillDirectories) {
    const files = (await readSkillFiles(path.join(skillsRoot, directory.name))).filter(
      isShippedSkillFile,
    );
    const skillDocument = files.find((file) => file.path === "SKILL.md");
    if (skillDocument === undefined) continue;
    const declaredName = frontmatterName(skillDocument.content);
    if (declaredName !== directory.name) {
      throw new Error(
        `Skill directory ${directory.name} must match SKILL.md frontmatter name: ${declaredName ?? "missing"}`,
      );
    }
    skills.push({
      name: directory.name,
      version: packageMetadata.version,
      contentHash: hashSkillFiles(files),
      files: files.map((file) => ({ path: file.path })),
    });
  }
  const serializedSkills = JSON.stringify(skills);
  const stringLiteral = `'${serializedSkills.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  const source = `import type { ManagedSkill } from "./skill-catalog";\n\nexport const generatedSkills = JSON.parse(\n  ${stringLiteral},\n) as readonly ManagedSkill[];\n`;
  await writeFile(outputPath, source, "utf8");
};

try {
  await generateManifest();
} catch (error) {
  console.error("Failed to generate the Nano Flow skill manifest", error);
  process.exitCode = 1;
}
