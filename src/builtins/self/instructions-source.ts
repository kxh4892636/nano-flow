import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

export const instructionsPackageRoot = (): string =>
  path.dirname(require.resolve("@kxh4892636/nano-flow/package.json"));

export const loadBundledInstructions = async (): Promise<string> => {
  const target = path.join(instructionsPackageRoot(), "prompts", "nano-flow.md");
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    throw new Error(`Unable to read bundled instructions at ${target}`, { cause: error });
  }
};
