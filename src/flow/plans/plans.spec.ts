import { chmodSync, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { checkWorkspace } from "../documents";
import { findDuplicatePlanIds } from "./plan-id";
import { parseFrontmatter } from "./frontmatter";
import { readNoteSummaries, readPlanSnapshot } from "./notes";
import {
  createNote,
  createPlan,
  movePlan,
  previewNoteCreate,
  previewNoteUpdate,
  previewPlanCreate,
  previewPlanMove,
  updateNote,
} from "./operations";
import { resolvePlan } from "../workspace";

const temporaryDirectories: string[] = [];

const makeWorkspace = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "nf-plan-"));
  temporaryDirectories.push(directory);
  return directory;
};

const planName = "2026-12-25-示例工作";

const createExamplePlan = (root: string) => {
  const preview = previewPlanCreate(root, planName);
  const plan = createPlan(root, preview, "示例描述");
  return { preview, plan };
};

afterEach(async (): Promise<void> => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory): Promise<void> => rm(directory, { force: true, recursive: true })),
  );
});

describe("plan create and notes", (): void => {
  test("creates a plan with a stable uuid and derives spec status", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { preview, plan } = createExamplePlan(root);
    expect(plan.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(plan.lifecycle).toBe("active");
    const spec = await readFile(path.join(plan.dir, "spec.md"), "utf8");
    expect(spec).toContain(`id: ${plan.id}`);
    expect(spec).toContain("## 追踪 Note");
    const notePreview = previewNoteCreate(root, plan.id, { title: "第一条" });
    expect(notePreview.name).toBe("001-第一条");
    const created = createNote(root, notePreview);
    expect(created.check.errors).toEqual([]);
    expect(created.note.status).toBe("pending");
    const second = createNote(root, previewNoteCreate(root, plan.name, { title: "第二条" }));
    expect(second.note.name).toBe("002-第二条");
    const status = updateNote(root, plan.id, "001-第一条", { status: "in_progress" });
    expect(status.check.errors).toEqual([]);
    const afterUpdate = await readFile(path.join(plan.dir, "spec.md"), "utf8");
    expect(afterUpdate).toContain("status: in_progress");
    expect(preview.files).toContain(`.agents/plans/active/${planName}/spec.md`);
  });

  test("rejects duplicate plans and invalid names", async (): Promise<void> => {
    const root = await makeWorkspace();
    createExamplePlan(root);
    expect(() => previewPlanCreate(root, planName)).toThrow("Plan already exists");
    expect(() => previewPlanCreate(root, "bad-name")).toThrow("YYYY-MM-DD-中文工作名");
    expect(() => previewNoteCreate(root, planName, { name: "bad" })).toThrow("note name 不合法");
  });

  test("enforces note status and reason rules", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    createNote(root, previewNoteCreate(root, plan.id, { title: "状态" }));
    expect(() => previewNoteUpdate(root, plan.id, "001-状态", { status: "blocked" })).toThrow(
      "requires a non-empty --reason",
    );
    expect(() =>
      previewNoteUpdate(root, plan.id, "001-状态", { status: "pending", reason: "x" }),
    ).toThrow("only allowed when status is blocked");
    expect(() => previewNoteUpdate(root, plan.id, "001-状态", { status: "bogus" })).toThrow(
      "Invalid note status",
    );
    updateNote(root, plan.id, "001-状态", { status: "blocked", reason: "等待确认" });
    const blocked = await readFile(path.join(plan.dir, "001-状态.md"), "utf8");
    expect(blocked).toContain("reason: 等待确认");
    updateNote(root, plan.id, "001-状态", { status: "completed" });
    const completed = await readFile(path.join(plan.dir, "001-状态.md"), "utf8");
    expect(completed).not.toContain("reason:");
    expect(completed).toContain("status: completed");
    const spec = await readFile(path.join(plan.dir, "spec.md"), "utf8");
    expect(spec).toContain("status: completed");
  });

  test("moves plans across lifecycles keeping the id and rewriting links", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    await writeFile(
      path.join(root, "AGENTS.md"),
      `[spec](.agents/plans/active/${planName}/spec.md)\n`,
      "utf8",
    );
    const renamed = "2026-12-25-改名工作";
    const preview = previewPlanMove(root, plan.id, "reference", renamed);
    expect(preview.to.id).toBe(plan.id);
    expect(preview.links.changes.length).toBeGreaterThan(0);
    expect(preview.links.newBroken).toEqual([]);
    const result = movePlan(root, preview);
    expect(result.plan.id).toBe(plan.id);
    expect(result.plan.lifecycle).toBe("reference");
    expect(result.plan.name).toBe(renamed);
    expect(result.check.errors).toEqual([]);
    const movedSpec = await readFile(path.join(result.plan.dir, "spec.md"), "utf8");
    expect(movedSpec).toContain(`id: ${plan.id}`);
    expect(movedSpec).toContain("name: 改名工作");
    const agents = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain(`.agents/plans/reference/${renamed}/spec.md`);
    expect(resolvePlan(root, plan.id).dir).toBe(result.plan.dir);
    expect(() => previewPlanMove(root, plan.id, "reference", renamed)).toThrow("already at");
  });

  test("detects duplicate stable ids and tolerates broken note heads in snapshots", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    await writeFile(path.join(plan.dir, "001-坏头.md"), "no frontmatter\n", "utf8");
    const done = createNote(root, previewNoteCreate(root, plan.id, { title: "完成" }));
    expect(done.note.name).toBe("002-完成");
    updateNote(root, plan.id, "002-完成", { status: "completed" });
    const otherDir = path.join(root, ".agents", "plans", "reference", "2026-12-25-另一个");
    await mkdir(otherDir, { recursive: true });
    await writeFile(
      path.join(otherDir, "spec.md"),
      `---\nid: ${plan.id}\nname: "另一个"\ndescription: "x"\nstatus: pending\n---\n\n# 另一个\n`,
      "utf8",
    );
    expect(findDuplicatePlanIds(root)).toEqual([
      {
        id: plan.id,
        planPaths: [
          `.agents/plans/active/${planName}`,
          ".agents/plans/reference/2026-12-25-另一个",
        ],
      },
    ]);
    const snapshot = readPlanSnapshot(root, plan);
    expect(snapshot.planTitle).toBe("示例工作");
    expect(snapshot.notes.length).toBe(1);
    expect(snapshot.notes[0]).toMatchObject({
      name: "001-坏头",
      status: "blocked",
      description: "",
    });
    expect(snapshot.notes[0]?.reason).toContain("缺少 frontmatter");
    expect(snapshot.notes[0]?.reason).toContain("nnf check --fix");
    expect(snapshot.etag.startsWith('W/"')).toBe(true);
    const again = readPlanSnapshot(root, plan);
    expect(again.etag).toBe(snapshot.etag);
  });

  test("read-only check reports changes without writing", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    const specPath = path.join(plan.dir, "spec.md");
    const original = await readFile(specPath, "utf8");
    const result = checkWorkspace(root, { plan: plan.id, fix: false });
    expect(result.errors).toEqual([]);
    expect(await readFile(specPath, "utf8")).toBe(original);
  });

  test("rejects note updates when frontmatter is missing or invalid", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    const file = path.join(plan.dir, "001-坏头.md");
    await writeFile(file, "no frontmatter\n", "utf8");
    expect(() => previewNoteUpdate(root, plan.id, "001-坏头", { status: "completed" })).toThrow(
      "Note frontmatter is missing or invalid",
    );
    expect(() => updateNote(root, plan.id, "001-坏头", { status: "completed" })).toThrow(
      "Note frontmatter is missing or invalid",
    );
    expect(await readFile(file, "utf8")).toBe("no frontmatter\n");
  });

  test("recomputes auto-numbered note names inside the lock", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    const first = previewNoteCreate(root, plan.id, { title: "任务" });
    const second = previewNoteCreate(root, plan.id, { title: "任务" });
    expect(first.name).toBe("001-任务");
    expect(second.name).toBe("001-任务");
    expect(first.autoNumbered).toBe(true);
    expect(createNote(root, first).note.name).toBe("001-任务");
    expect(createNote(root, second).note.name).toBe("002-任务");
    expect(existsSync(path.join(plan.dir, "002-任务.md"))).toBe(true);
    expect(second.file).toBe(path.join(plan.dir, "001-任务.md"));
  });

  test("quotes yaml scalar lookalikes so descriptions stay strings", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    createNote(root, previewNoteCreate(root, plan.id, { title: "引号" }));
    const values = [
      "True",
      "TRUE",
      "FALSE",
      "False",
      "Null",
      "NULL",
      "~",
      "0x10",
      "0o17",
      ".inf",
      ".NaN",
      "1_000",
      "12",
      "1e3",
      "a: b",
      "#hash",
    ];
    for (const value of values) {
      const result = updateNote(root, plan.id, "001-引号", { description: value });
      expect(result.check.errors).toEqual([]);
      expect(result.note.description).toBe(value);
      expect(parseFrontmatter(result.note.content)?.data["description"]).toBe(value);
    }
  });

  test("rolls back a plan move when a later write fails", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    const agentsDir = path.join(root, ".agents");
    const firstDir = path.join(agentsDir, "skills", "domain-x");
    const firstDoc = path.join(firstDir, "CONTEXT.md");
    const secondDir = path.join(agentsDir, "skills", "domain-y", "adr");
    const secondDoc = path.join(secondDir, "001-示例.md");
    const firstContent = `[spec](../../plans/active/${planName}/spec.md)\n`;
    const secondContent = `[spec](../../../plans/active/${planName}/spec.md)\n`;
    await mkdir(firstDir, { recursive: true });
    await mkdir(secondDir, { recursive: true });
    await writeFile(firstDoc, firstContent, "utf8");
    await writeFile(secondDoc, secondContent, "utf8");
    const preview = previewPlanMove(root, plan.id, "reference");
    expect(preview.links.changes.map((change) => path.basename(change.path))).toEqual([
      "CONTEXT.md",
      "001-示例.md",
    ]);
    chmodSync(secondDir, 0o555);
    try {
      expect(() => movePlan(root, preview)).toThrow("rolled back");
    } finally {
      chmodSync(secondDir, 0o755);
    }
    expect(existsSync(plan.dir)).toBe(true);
    expect(existsSync(preview.to.dir)).toBe(false);
    expect(await readFile(firstDoc, "utf8")).toBe(firstContent);
    expect(await readFile(secondDoc, "utf8")).toBe(secondContent);
  });

  test("writes notes into the moved plan when it moves between preview and commit", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    const auto = previewNoteCreate(root, plan.id, { title: "任务" });
    const explicit = previewNoteCreate(root, plan.id, { name: "001-显式" });
    const moved = movePlan(root, previewPlanMove(root, plan.id, "reference"));
    const first = createNote(root, auto);
    expect(first.plan.dir).toBe(moved.plan.dir);
    expect(first.note.name).toBe("001-任务");
    expect(first.note.file).toBe(".agents/plans/reference/2026-12-25-示例工作/001-任务.md");
    expect(existsSync(path.join(root, ".agents", "plans", "active", planName))).toBe(false);
    const second = createNote(root, explicit);
    expect(second.note.file).toBe(".agents/plans/reference/2026-12-25-示例工作/001-显式.md");
    expect(second.check.errors).toEqual([]);
    expect(readNoteSummaries(root, moved.plan.dir).length).toBe(2);
  });

  test("rejects a stale plan move and leaves the current plan untouched", async (): Promise<void> => {
    const root = await makeWorkspace();
    const { plan } = createExamplePlan(root);
    const stale = previewPlanMove(root, plan.id, "reference");
    const moved = movePlan(root, previewPlanMove(root, plan.id, "backup"));
    const replacement = createPlan(root, previewPlanCreate(root, planName));
    expect(() => movePlan(root, stale)).toThrow("Plan changed since preview");
    expect(existsSync(moved.plan.dir)).toBe(true);
    expect(existsSync(replacement.dir)).toBe(true);
    expect(existsSync(stale.to.dir)).toBe(false);
    expect(resolvePlan(root, plan.id).dir).toBe(moved.plan.dir);
  });
});
