import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  ensureWorkspace,
  listPlans,
  readPlanId,
  resolvePlan,
  resolveWorkspace,
  writePlanId,
  type Lifecycle,
  type PlanRef,
} from "./workspace";

const temporaryDirectories: string[] = [];

const createTemp = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "nf-ws-workspace-"));
  temporaryDirectories.push(directory);
  return directory;
};

const writePlan = (
  root: string,
  lifecycle: Lifecycle,
  name: string,
  id: string | undefined,
): string => {
  const dir = path.join(root, ".agents", "plans", lifecycle, name);
  mkdirSync(dir, { recursive: true });
  const idLine = id === undefined ? "" : `id: ${id}\n`;
  writeFileSync(
    path.join(dir, "spec.md"),
    `---\n${idLine}name: ${name}\ndescription: test\nstatus: in_progress\n---\n# ${name}\n`,
    "utf8",
  );
  return dir;
};

afterEach((): void => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("resolveWorkspace", (): void => {
  test("prefers explicit path over markers and layouts", (): void => {
    const root = createTemp();
    const other = createTemp();
    mkdirSync(path.join(root, ".agents"), { recursive: true });
    writeFileSync(path.join(root, ".agents", "nano-flow.json"), '{"schemaVersion":1}');
    expect(resolveWorkspace(root, other)).toBe(other);
    expect(resolveWorkspace(root, ".")).toBe(root);
  });

  test("rejects an explicit workspace that is a file", (): void => {
    const root = createTemp();
    const file = path.join(root, "file.txt");
    writeFileSync(file, "x");
    expect((): string => resolveWorkspace(root, file)).toThrow("not a directory");
  });

  test("finds the nearest marker even when a nearer legacy layout exists", (): void => {
    const root = createTemp();
    mkdirSync(path.join(root, ".agents"), { recursive: true });
    writeFileSync(path.join(root, ".agents", "nano-flow.json"), '{"schemaVersion":1}');
    const nested = path.join(root, "a", "b");
    mkdirSync(path.join(nested, ".agents", "plans"), { recursive: true });
    expect(resolveWorkspace(nested)).toBe(root);
  });

  test("finds the nearest ancestor with plans or legacy domains", (): void => {
    const root = createTemp();
    mkdirSync(path.join(root, ".agents", "plans"), { recursive: true });
    const nested = path.join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    expect(resolveWorkspace(nested)).toBe(root);

    const legacy = createTemp();
    mkdirSync(path.join(legacy, ".agents", "domains"), { recursive: true });
    expect(resolveWorkspace(path.join(legacy, "nested"))).toBe(legacy);
  });

  test("falls back to cwd without writing anything", (): void => {
    const isolated = "/nonexistent-nf-ws-root/workspace";
    expect(resolveWorkspace(isolated)).toBe(isolated);
    expect(existsSync(isolated)).toBe(false);
  });

  test("falls back to cwd for an unmarked fixture inside the test temp root", (): void => {
    const nested = path.join(createTemp(), "a", "b");
    mkdirSync(nested, { recursive: true });
    expect(resolveWorkspace(nested)).toBe(nested);
  });
});

describe("listPlans and resolvePlan", (): void => {
  test("lists plans across lifecycles in deterministic order", (): void => {
    const root = createTemp();
    const backup = writePlan(root, "backup", "b-plan", "id-b");
    const active = writePlan(root, "active", "z-plan", "id-z");
    const reference = writePlan(root, "reference", "a-plan", "id-a");
    mkdirSync(path.join(root, ".agents", "plans", "active", "no-spec"), { recursive: true });
    const plans = listPlans(root);
    expect(plans).toEqual([
      { id: "id-z", name: "z-plan", lifecycle: "active", dir: active },
      { id: "id-a", name: "a-plan", lifecycle: "reference", dir: reference },
      { id: "id-b", name: "b-plan", lifecycle: "backup", dir: backup },
    ]);
  });

  test("reports a missing id as an empty string and rejects malformed front matter", (): void => {
    const root = createTemp();
    writePlan(root, "active", "no-id", undefined);
    expect(listPlans(root).map((plan: PlanRef): string => plan.id)).toEqual([""]);
    const broken = path.join(root, ".agents", "plans", "active", "broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(path.join(broken, "spec.md"), "---\nid: [unclosed\n---\n", "utf8");
    expect((): PlanRef[] => listPlans(root)).toThrow("Invalid plan spec front matter");
  });

  test("resolves by stable id or directory name across lifecycles", (): void => {
    const root = createTemp();
    const active = writePlan(root, "active", "alpha", "11111111-1111-4111-8111-111111111111");
    writePlan(root, "backup", "beta", "22222222-2222-4222-8222-222222222222");
    expect(resolvePlan(root, "11111111-1111-4111-8111-111111111111").dir).toBe(active);
    expect(resolvePlan(root, "beta").lifecycle).toBe("backup");
  });

  test("rejects ambiguous names, duplicate ids and unknown references", (): void => {
    const root = createTemp();
    writePlan(root, "active", "same", "id-one");
    writePlan(root, "backup", "same", "id-two");
    expect((): PlanRef => resolvePlan(root, "same")).toThrow("Ambiguous plan reference");

    const duplicate = createTemp();
    writePlan(duplicate, "active", "first", "dup-id");
    writePlan(duplicate, "reference", "second", "dup-id");
    expect((): PlanRef => resolvePlan(duplicate, "dup-id")).toThrow("Ambiguous plan reference");
    expect((): PlanRef => resolvePlan(root, "missing")).toThrow("Plan not found");
    expect((): PlanRef => resolvePlan(root, "   ")).toThrow("must not be empty");
  });
});

describe("readPlanId and writePlanId", (): void => {
  test("inserts an id once and preserves the rest of the spec", (): void => {
    const root = createTemp();
    const dir = writePlan(root, "active", "plain", undefined);
    const specPath = path.join(dir, "spec.md");
    expect(readPlanId(specPath)).toBe("");
    const before = readFileSync(specPath, "utf8");
    writePlanId(specPath, "33333333-3333-4333-8333-333333333333");
    const after = readFileSync(specPath, "utf8");
    expect(after).toBe(before.replace("---\n", "---\nid: 33333333-3333-4333-8333-333333333333\n"));
    expect(readPlanId(specPath)).toBe("33333333-3333-4333-8333-333333333333");
    writePlanId(specPath, "33333333-3333-4333-8333-333333333333");
    expect(readFileSync(specPath, "utf8")).toBe(after);
  });

  test("refuses to overwrite a different id or a spec without front matter", (): void => {
    const root = createTemp();
    const dir = writePlan(root, "active", "fixed", "fixed-id");
    const specPath = path.join(dir, "spec.md");
    expect((): void => writePlanId(specPath, "other-id")).toThrow("already set");
    expect((): void => writePlanId(specPath, "")).toThrow("Invalid plan id");

    const plainPath = path.join(root, "plain.md");
    writeFileSync(plainPath, "# no front matter\n", "utf8");
    expect(readPlanId(plainPath)).toBe("");
    expect((): void => writePlanId(plainPath, "new-id")).toThrow("Missing YAML front matter");

    const emptyFrontMatter = path.join(root, "empty.md");
    writeFileSync(emptyFrontMatter, "---\n---\n# empty\n", "utf8");
    expect(readPlanId(emptyFrontMatter)).toBe("");
  });
});

describe("ensureWorkspace", (): void => {
  test("creates the marker and ignore rules once", (): void => {
    const root = createTemp();
    ensureWorkspace(root);
    const markerPath = path.join(root, ".agents", "nano-flow.json");
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({ schemaVersion: 1 });
    const ignorePath = path.join(root, ".gitignore");
    const ignore = readFileSync(ignorePath, "utf8");
    expect(ignore).toBe(
      ["/.agents/.local/", "/.agents/plans/**/log.md", "/.agents/plans/**/log.jsonl"].join("\n") +
        "\n",
    );
    ensureWorkspace(root);
    expect(readFileSync(ignorePath, "utf8")).toBe(ignore);
  });

  test("preserves existing ignore content and marker fields without duplicating rules", (): void => {
    const root = createTemp();
    mkdirSync(path.join(root, ".agents"), { recursive: true });
    const marker = '{"schemaVersion":1,"note":"keep"}';
    writeFileSync(path.join(root, ".agents", "nano-flow.json"), marker);
    writeFileSync(
      path.join(root, ".gitignore"),
      "dist/\n.agents/.local\n/.agents/plans/**/log.md",
      "utf8",
    );
    ensureWorkspace(root);
    expect(readFileSync(path.join(root, ".agents", "nano-flow.json"), "utf8")).toBe(marker);
    expect(readFileSync(path.join(root, ".gitignore"), "utf8")).toBe(
      "dist/\n.agents/.local\n/.agents/plans/**/log.md\n/.agents/plans/**/log.jsonl\n",
    );
  });

  test("refuses unknown marker versions and invalid markers", (): void => {
    const unknown = createTemp();
    mkdirSync(path.join(unknown, ".agents"), { recursive: true });
    writeFileSync(path.join(unknown, ".agents", "nano-flow.json"), '{"schemaVersion":2}');
    expect((): void => ensureWorkspace(unknown)).toThrow("Unsupported workspace schemaVersion");
    expect(existsSync(path.join(unknown, ".gitignore"))).toBe(false);

    const invalid = createTemp();
    mkdirSync(path.join(invalid, ".agents"), { recursive: true });
    writeFileSync(path.join(invalid, ".agents", "nano-flow.json"), "{");
    expect((): void => ensureWorkspace(invalid)).toThrow("Invalid workspace marker");
  });

  test("refuses to write the new layout over a legacy workspace", (): void => {
    const root = createTemp();
    mkdirSync(path.join(root, ".agents", "domains", "dsh"), { recursive: true });
    expect((): void => ensureWorkspace(root)).toThrow("Legacy .agents/domains layout detected");
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(false);
    expect(existsSync(path.join(root, ".agents", "plans"))).toBe(false);
    expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
  });

  test("allows a migrated workspace that already has plans", (): void => {
    const root = createTemp();
    mkdirSync(path.join(root, ".agents", "domains"), { recursive: true });
    mkdirSync(path.join(root, ".agents", "plans"), { recursive: true });
    ensureWorkspace(root);
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(true);
  });

  test("refuses symlinked workspace files", (): void => {
    const root = createTemp();
    const external = createTemp();
    symlinkSync(external, path.join(root, ".agents"));
    expect((): void => ensureWorkspace(root)).toThrow("Refusing to use workspace .agents");
    expect(existsSync(path.join(external, "nano-flow.json"))).toBe(false);

    const ignoreRoot = createTemp();
    const externalIgnore = path.join(external, "gitignore.txt");
    writeFileSync(externalIgnore, "keep\n", "utf8");
    symlinkSync(externalIgnore, path.join(ignoreRoot, ".gitignore"));
    expect((): void => ensureWorkspace(ignoreRoot)).toThrow(
      "Refusing to write workspace ignore file",
    );
    expect(readFileSync(externalIgnore, "utf8")).toBe("keep\n");
  });
});
