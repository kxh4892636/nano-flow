import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModules } from "../src/builtins/discover";
import { runCli } from "../src/cli/run";

export interface CliRun {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;
}

export type JsonObject = Readonly<Record<string, unknown>>;

export interface Sandbox {
  readonly cleanup: () => Promise<void>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly root: string;
  readonly workspace: string;
}

export const runNnf = async (
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<CliRun> => {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    {
      argv,
      cwd,
      env,
      signal: new AbortController().signal,
      stdin: {
        readAll: async (): Promise<string> => "",
        readLine: async (): Promise<null> => null,
      },
      stdout: { write: (chunk: string): void => void (stdout += chunk) },
      stderr: { write: (chunk: string): void => void (stderr += chunk) },
    },
    builtinModules,
  );
  return { code, stderr, stdout };
};

export const parseObject = (result: CliRun): JsonObject => {
  const value: unknown = JSON.parse(result.stdout);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected JSON object output, got: ${result.stdout}`);
  }
  return value as JsonObject;
};

export const parseError = (result: CliRun): JsonObject => {
  const value: unknown = JSON.parse(result.stderr);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected JSON error output, got: ${result.stderr}`);
  }
  return value as JsonObject;
};

export const createSandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp(path.join(tmpdir(), "nnf-flow-e2e-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return {
    root,
    home,
    workspace,
    env: { HOME: home, USERPROFILE: home },
    cleanup: async (): Promise<void> => {
      await rm(root, { force: true, recursive: true });
    },
  };
};

export const writeText = async (file: string, content: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
};

export const readText = async (file: string): Promise<string> => readFile(file, "utf8");

export const planIdFromSpec = (spec: string): string => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(spec);
  const line = /^id:\s*(.+?)\s*$/mu.exec(match?.[1] ?? "")?.[1];
  if (line === undefined) throw new Error(`Plan spec has no id:\n${spec}`);
  const id = line.replace(/^["']|["']$/gu, "").trim();
  if (id === "") throw new Error(`Plan spec has empty id:\n${spec}`);
  return id;
};

export const planSpecPath = (workspace: string, lifecycle: string, name: string): string =>
  path.join(workspace, ".agents", "plans", lifecycle, name, "spec.md");

export const planDir = (workspace: string, lifecycle: string, name: string): string =>
  path.join(workspace, ".agents", "plans", lifecycle, name);

export const notePath = (directory: string, name: string): string =>
  path.join(directory, name.endsWith(".md") ? name : `${name}.md`);

export const domainDir = (workspace: string, slug: string): string =>
  path.join(workspace, ".agents", "skills", `domain-${slug}`);

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const asObject = (value: unknown, label: string): JsonObject => {
  if (!isObject(value))
    throw new Error(`Expected ${label} to be an object, got ${JSON.stringify(value)}`);
  return value;
};

export const asArray = (value: unknown, label: string): readonly unknown[] => {
  if (!Array.isArray(value))
    throw new Error(`Expected ${label} to be an array, got ${JSON.stringify(value)}`);
  return value;
};

export const asString = (value: unknown, label: string): string => {
  if (typeof value !== "string")
    throw new Error(`Expected ${label} to be a string, got ${JSON.stringify(value)}`);
  return value;
};

export const findByName = (items: readonly unknown[], name: string): JsonObject => {
  const found = items.find((item: unknown): boolean => isObject(item) && item["name"] === name);
  if (found === undefined) throw new Error(`Item ${name} not found in ${JSON.stringify(items)}`);
  return asObject(found, `item ${name}`);
};
