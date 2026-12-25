import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { bindCommand, boundCommand } from "../../builtins/plan/bind";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand } from "../../cli/types";
import {
  bindPlanSession,
  bindSession,
  importLegacyBindings,
  inspectLogPath,
  listSegmentsForPlan,
  queryBound,
  readBindings,
  readPlanLog,
} from "./index";
import { resolvePlan } from "../workspace";

const temporaryDirectories: string[] = [];

const createRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "nf-bind-"));
  temporaryDirectories.push(root);
  return root;
};

const planId = (suffix: string): string => `11111111-1111-4111-8111-${suffix.padStart(12, "0")}`;

interface PlanFixture {
  readonly dir: string;
  readonly id: string;
}

const createPlan = (
  root: string,
  lifecycle: "active" | "reference" | "backup",
  name: string,
  id: string,
): PlanFixture => {
  const dir = path.join(root, ".agents", "plans", lifecycle, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "spec.md"),
    `---\nid: "${id}"\nname: "${name}"\ndescription: "fixture"\nstatus: in_progress\n---\n\n# ${name}\n`,
    "utf8",
  );
  return { dir, id };
};

const createNativeLog = (root: string, name: string): string => {
  const file = path.join(root, "native", name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{"event":"one"}\n', "utf8");
  return file;
};

const planGroup: BuiltinCommand = {
  kind: "group",
  name: "plan",
  description: "Plan",
  options: [],
  children: [bindCommand, boundCommand],
};

interface CliResult {
  readonly code: number;
  readonly stdout: unknown;
  readonly stderr: unknown;
}

const invoke = async (root: string, argv: readonly string[]): Promise<CliResult> => {
  let stdout = "";
  let stderr = "";
  const request: CliRequest = {
    argv: [...argv, "--workspace", root, "--compact"],
    cwd: root,
    env: {},
    signal: new AbortController().signal,
    stdin: { readLine: async (): Promise<null> => null },
    stdout: {
      write: (chunk: string): void => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk: string): void => {
        stderr += chunk;
      },
    },
  };
  const code = await runCli(request, [(): BuiltinCommand => planGroup]);
  return {
    code,
    stdout: stdout === "" ? null : JSON.parse(stdout),
    stderr: stderr === "" ? null : JSON.parse(stderr),
  };
};

const bindArgs = (plan: string, session: string, logPath: string): readonly string[] => [
  "plan",
  "bind",
  "--plan",
  plan,
  "--agent",
  "dsh",
  "--session",
  session,
  "--log-path",
  logPath,
];

afterEach((): void => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { force: true, recursive: true });
});

describe("nnf plan bind and bound", (): void => {
  test("creates private bindings and log.md on first bind", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("1"));
    const nativeLog = createNativeLog(root, "a.jsonl");
    const result = await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    expect(result.code).toBe(0);
    const output = result.stdout as Record<string, unknown>;
    expect(output["bound"]).toBe(true);
    expect(output["changed"]).toBe(true);
    expect(output["action"]).toBe("bind");
    expect(output["plan"]).toEqual({
      id: plan.id,
      name: "plan-a",
      path: ".agents/plans/active/plan-a",
      lifecycle: "active",
    });
    expect(output["session"]).toEqual({ agent: "dsh", sessionId: "sess-1" });
    expect(output["previous"]).toBeNull();
    const log = output["log"] as Record<string, unknown>;
    expect(log["created"]).toBe(true);
    expect(log["path"]).toBe(path.join(plan.dir, "log.md"));
    const state = readBindings(root);
    expect(state.schemaVersion).toBe(1);
    expect(state.segments).toHaveLength(1);
    expect(state.segments[0]).toMatchObject({
      agent: "dsh",
      sessionId: "sess-1",
      planId: plan.id,
      planName: "plan-a",
      lifecycle: "active",
      logPath: nativeLog,
    });
    expect(state.segments[0]?.endedAt).toBeUndefined();
    const logText = readFileSync(path.join(plan.dir, "log.md"), "utf8");
    expect(logText).toContain("# 会话日志索引");
    expect(logText).toContain("## dsh / sess-1");
    expect(logText).toContain(`- log-path: ${nativeLog}`);
    expect(logText).not.toContain("- ended-at:");
    const ignore = readFileSync(path.join(root, ".gitignore"), "utf8");
    expect(ignore).toContain("/.agents/.local/");
    expect(ignore).toContain("/.agents/plans/**/log.md");
  });

  test("repeat bind is idempotent and does not rewrite files", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("2"));
    const nativeLog = createNativeLog(root, "a.jsonl");
    const first = await invoke(root, bindArgs(plan.id, "sess-1", nativeLog));
    expect(first.code).toBe(0);
    const firstOutput = first.stdout as Record<string, unknown>;
    const firstBinding = firstOutput["binding"] as Record<string, unknown>;
    const logFile = path.join(plan.dir, "log.md");
    const before = readFileSync(logFile, "utf8");
    const second = await invoke(root, bindArgs(plan.id, "sess-1", nativeLog));
    expect(second.code).toBe(0);
    const output = second.stdout as Record<string, unknown>;
    expect(output["changed"]).toBe(false);
    expect(output["action"]).toBe("noop");
    expect(output["previous"]).toBeNull();
    expect((output["log"] as Record<string, unknown>)["created"]).toBe(false);
    expect((output["binding"] as Record<string, unknown>)["segmentId"]).toBe(
      firstBinding["segmentId"],
    );
    expect(readBindings(root).segments).toHaveLength(1);
    expect(readFileSync(logFile, "utf8")).toBe(before);
    expect(before.split("## dsh / sess-1")).toHaveLength(2);
  });

  test("switching plans closes the previous segment and rewrites both logs", async (): Promise<void> => {
    const root = createRoot();
    const planA = createPlan(root, "active", "plan-a", planId("3"));
    const planB = createPlan(root, "active", "plan-b", planId("4"));
    const nativeLog = createNativeLog(root, "switch.jsonl");
    await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    const switched = await invoke(root, bindArgs("plan-b", "sess-1", nativeLog));
    expect(switched.code).toBe(0);
    const output = switched.stdout as Record<string, unknown>;
    expect(output["changed"]).toBe(true);
    expect(output["action"]).toBe("switch");
    expect(output["previous"]).toMatchObject({ planId: planA.id });
    const state = readBindings(root);
    expect(state.segments).toHaveLength(2);
    const [oldSegment, newSegment] = state.segments;
    expect(oldSegment?.planId).toBe(planA.id);
    expect(oldSegment?.endedAt).toBeDefined();
    expect(newSegment?.planId).toBe(planB.id);
    expect(newSegment?.endedAt).toBeUndefined();
    const logA = readFileSync(path.join(planA.dir, "log.md"), "utf8");
    expect(logA).toContain(`- ended-at: ${oldSegment?.endedAt}`);
    const logB = readFileSync(path.join(planB.dir, "log.md"), "utf8");
    expect(logB).toContain("## dsh / sess-1");
    expect(logB).not.toContain("- ended-at:");
    const back = await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    expect(back.code).toBe(0);
    expect(readBindings(root).segments).toHaveLength(3);
    const logAAfter = readFileSync(path.join(planA.dir, "log.md"), "utf8");
    expect(logAAfter.split("## dsh / sess-1")).toHaveLength(3);
    expect(logAAfter.split("- ended-at:")).toHaveLength(2);
  });

  test("changing log path on the same plan closes the old segment", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("5"));
    const firstLog = createNativeLog(root, "first.jsonl");
    const secondLog = createNativeLog(root, "second.jsonl");
    await invoke(root, bindArgs("plan-a", "sess-1", firstLog));
    const result = await invoke(root, bindArgs("plan-a", "sess-1", secondLog));
    expect(result.code).toBe(0);
    const output = result.stdout as Record<string, unknown>;
    expect(output["action"]).toBe("replace-log");
    expect(output["changed"]).toBe(true);
    const state = readBindings(root);
    expect(state.segments).toHaveLength(2);
    expect(state.segments[0]?.endedAt).toBeDefined();
    expect(state.segments[1]?.logPath).toBe(secondLog);
    expect(state.segments[1]?.planId).toBe(plan.id);
    const log = readFileSync(path.join(plan.dir, "log.md"), "utf8");
    expect(log).toContain(firstLog);
    expect(log).toContain(secondLog);
  });

  test("rejects missing, unreadable, and non-file log paths without writing", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("6"));
    const missing = path.join(root, "native", "missing.jsonl");
    const directory = path.join(root, "native-dir");
    mkdirSync(directory, { recursive: true });
    for (const badPath of [missing, directory, ""]) {
      const result = await invoke(root, bindArgs("plan-a", "sess-1", badPath));
      expect(result.code).not.toBe(0);
      expect((result.stderr as Record<string, unknown>)["success"]).toBe(false);
    }
    expect(existsSync(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(false);
    expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    expect(existsSync(path.join(plan.dir, "log.md"))).toBe(false);
    const missingOption = await invoke(root, [
      "plan",
      "bind",
      "--plan",
      "plan-a",
      "--agent",
      "dsh",
      "--session",
      "sess-1",
    ]);
    expect(missingOption.code).toBe(2);
    expect(existsSync(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);
  });

  test("dry-run previews without touching the workspace", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("7"));
    const nativeLog = createNativeLog(root, "dry.jsonl");
    const result = await invoke(root, [...bindArgs("plan-a", "sess-1", nativeLog), "--dry-run"]);
    expect(result.code).toBe(0);
    const output = result.stdout as Record<string, unknown>;
    expect(output["success"]).toBe(true);
    expect(output["dryRun"]).toBe(true);
    const preview = output["preview"] as Record<string, unknown>;
    expect(preview["action"]).toBe("bind");
    expect(preview["changed"]).toBe(true);
    expect(preview["plan"]).toMatchObject({ id: plan.id, name: "plan-a" });
    expect(preview["logFile"]).toBe(path.join(plan.dir, "log.md"));
    expect(existsSync(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(false);
    expect(existsSync(path.join(plan.dir, "log.md"))).toBe(false);
  });

  test("keeps binding by stable id across lifecycle and directory changes", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("8"));
    const nativeLog = createNativeLog(root, "move.jsonl");
    await invoke(root, bindArgs(plan.id, "sess-1", nativeLog));
    const moved = path.join(root, ".agents", "plans", "reference", "plan-renamed");
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(plan.dir, moved);
    const bound = await invoke(root, ["plan", "bound", "--agent", "dsh", "--session", "sess-1"]);
    expect(bound.code).toBe(0);
    const output = bound.stdout as Record<string, unknown>;
    expect(output["bound"]).toBe(true);
    expect(output["plan"]).toEqual({
      id: plan.id,
      name: "plan-renamed",
      path: ".agents/plans/reference/plan-renamed",
      lifecycle: "reference",
    });
    const rebind = await invoke(root, bindArgs(plan.id, "sess-1", nativeLog));
    expect(rebind.code).toBe(0);
    expect((rebind.stdout as Record<string, unknown>)["action"]).toBe("noop");
    expect(readBindings(root).segments).toHaveLength(1);
    expect(readFileSync(path.join(moved, "log.md"), "utf8")).toContain("## dsh / sess-1");
  });

  test("bound reports unbound sessions", async (): Promise<void> => {
    const root = createRoot();
    createPlan(root, "active", "plan-a", planId("9"));
    const result = await invoke(root, ["plan", "bound", "--agent", "dsh", "--session", "nobody"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatchObject({ bound: false, plan: null, binding: null });
    expect(queryBound(root, "dsh", "nobody").bound).toBe(false);
  });

  test("keeps multiple agents and sessions without loss", async (): Promise<void> => {
    const root = createRoot();
    const planA = createPlan(root, "active", "plan-a", planId("10"));
    const planB = createPlan(root, "active", "plan-b", planId("11"));
    const logA = createNativeLog(root, "a.jsonl");
    const logB = createNativeLog(root, "b.jsonl");
    await invoke(root, bindArgs("plan-a", "sess-a", logA));
    await invoke(root, bindArgs("plan-a", "sess-b", logB));
    await invoke(root, bindArgs("plan-b", "sess-c", logB));
    expect(readBindings(root).segments).toHaveLength(3);
    expect(listSegmentsForPlan(root, planA.id)).toHaveLength(2);
    expect(listSegmentsForPlan(root, planB.id)).toHaveLength(1);
    const logTextA = readFileSync(path.join(planA.dir, "log.md"), "utf8");
    expect(logTextA).toContain("## dsh / sess-a");
    expect(logTextA).toContain("## dsh / sess-b");
    expect(readPlanLog(root, planA.id)?.segments).toHaveLength(2);
  });

  test("resolves relative log paths against cwd and reports path status", (): void => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("12"));
    const nativeLog = createNativeLog(root, "relative.jsonl");
    const result = bindPlanSession(root, resolvePlan(root, plan.id), {
      agent: "codex",
      session: "sess-rel",
      logPath: "native/relative.jsonl",
      cwd: root,
    });
    expect(result.binding.logPath).toBe(nativeLog);
    expect(result.log.created).toBe(true);
    expect(inspectLogPath(nativeLog)).toMatchObject({ available: true, kind: "file" });
    expect(inspectLogPath(path.join(root, "absent"))).toMatchObject({
      available: false,
      kind: "missing",
    });
    expect(inspectLogPath(root)).toMatchObject({ available: false, kind: "not-file" });
  });

  test("fails without overwriting corrupted bindings", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("13"));
    const nativeLog = createNativeLog(root, "corrupt.jsonl");
    const local = path.join(root, ".agents", ".local");
    mkdirSync(local, { recursive: true });
    const file = path.join(local, "bindings.json");
    writeFileSync(file, "{broken", "utf8");
    const result = await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    expect(result.code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("{broken");
    expect(existsSync(path.join(plan.dir, "log.md"))).toBe(false);
  });

  test("imports legacy bindings only when the native log path is usable", (): void => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("14"));
    const nativeLog = createNativeLog(root, "legacy.jsonl");
    const first = importLegacyBindings(root, [
      {
        sessionId: "legacy-1",
        planPath: ".agents/domains/x/plans/active/plan-a",
        boundAt: "2026-01-01T00:00:00.000Z",
        logPath: nativeLog,
      },
      {
        sessionId: "legacy-2",
        planPath: ".agents/domains/x/plans/active/plan-a",
        boundAt: "2026-01-02T00:00:00.000Z",
      },
      {
        sessionId: "legacy-3",
        planPath: ".agents/domains/x/plans/active/missing",
        boundAt: "2026-01-03T00:00:00.000Z",
        logPath: nativeLog,
      },
    ]);
    expect(first.imported).toHaveLength(1);
    expect(first.imported[0]).toMatchObject({
      planId: plan.id,
      agent: "dsh",
      sessionId: "legacy-1",
    });
    expect(first.logFiles).toEqual([path.join(plan.dir, "log.md")]);
    expect(first.skipped.map((item): string => item.reason)).toEqual([
      "missing-log-path",
      "plan-not-found",
    ]);
    const second = importLegacyBindings(root, [
      {
        sessionId: "legacy-1",
        planPath: ".agents/domains/x/plans/active/plan-a",
        boundAt: "2026-01-01T00:00:00.000Z",
        logPath: nativeLog,
      },
    ]);
    expect(second.imported).toHaveLength(0);
    expect(second.skipped[0]?.reason).toBe("already-imported");
    expect(
      bindSession(root, plan.id, { agent: "dsh", session: "legacy-1", logPath: nativeLog }).changed,
    ).toBe(false);
  });

  test("recreates a missing log.md on repeat bind without losing segments", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("15"));
    const nativeLog = createNativeLog(root, "repair.jsonl");
    await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    const logFile = path.join(plan.dir, "log.md");
    rmSync(logFile);
    const again = await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    expect(again.code).toBe(0);
    const output = again.stdout as Record<string, unknown>;
    expect(output["changed"]).toBe(false);
    expect((output["log"] as Record<string, unknown>)["created"]).toBe(true);
    expect(readFileSync(logFile, "utf8")).toContain("## dsh / sess-1");
    expect(readBindings(root).segments).toHaveLength(1);
  });

  test("retry repairs the closed plan log after a failed switch", async (): Promise<void> => {
    const root = createRoot();
    const planA = createPlan(root, "active", "plan-a", planId("16"));
    const planB = createPlan(root, "active", "plan-b", planId("17"));
    const nativeLog = createNativeLog(root, "retry.jsonl");
    await invoke(root, bindArgs("plan-a", "sess-1", nativeLog));
    const logA = path.join(planA.dir, "log.md");
    rmSync(logA);
    mkdirSync(logA);
    const failed = await invoke(root, bindArgs("plan-b", "sess-1", nativeLog));
    expect(failed.code).toBe(1);
    expect(readBindings(root).segments).toHaveLength(2);
    expect(readFileSync(path.join(planB.dir, "log.md"), "utf8")).toContain("## dsh / sess-1");
    rmSync(logA, { force: true, recursive: true });
    const retried = await invoke(root, bindArgs("plan-b", "sess-1", nativeLog));
    expect(retried.code).toBe(0);
    const output = retried.stdout as Record<string, unknown>;
    expect(output["changed"]).toBe(false);
    expect(output["action"]).toBe("noop");
    const state = readBindings(root);
    expect(state.segments).toHaveLength(2);
    expect(state.segments[0]?.endedAt).toBeDefined();
    expect(state.segments[1]?.endedAt).toBeUndefined();
    const logAText = readFileSync(logA, "utf8");
    expect(logAText).toContain("## dsh / sess-1");
    expect(logAText).toContain("- ended-at:");
  });
});

const legacyRecord = (
  sessionId: string,
  planId: string | null,
  root: string,
): Record<string, unknown> => ({
  origin: "legacy",
  host: "dsh",
  sessionId,
  planId,
  legacyPlanPath: ".agents/domains/x/plans/active/plan-a",
  cwd: root,
  boundAt: "2026-01-01T00:00:00.000Z",
  source: "/legacy/bindings.json",
  importedAt: "2026-02-01T00:00:00.000Z",
});

const writeLegacyState = (root: string, bindings: readonly Record<string, unknown>[]): void => {
  const local = path.join(root, ".agents", ".local");
  mkdirSync(local, { recursive: true });
  writeFileSync(
    path.join(local, "legacy-state.json"),
    JSON.stringify({ schemaVersion: 1, bindings, updatedAt: "2026-02-01T00:00:00.000Z" }),
    "utf8",
  );
};

describe("nnf plan bound legacy recovery", (): void => {
  test("recovers a dsh session from legacy-state.json without writing", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("20"));
    writeLegacyState(root, [legacyRecord("legacy-1", plan.id, root)]);
    const result = await invoke(root, ["plan", "bound", "--agent", "dsh", "--session", "legacy-1"]);
    expect(result.code).toBe(0);
    const output = result.stdout as Record<string, unknown>;
    expect(output["bound"]).toBe(true);
    expect(output["source"]).toBe("legacy");
    expect(output["needsBind"]).toBe(true);
    expect(output["plan"]).toEqual({
      id: plan.id,
      name: "plan-a",
      path: ".agents/plans/active/plan-a",
      lifecycle: "active",
    });
    expect(output["binding"]).toBeNull();
    expect(output["legacy"]).toMatchObject({
      origin: "legacy",
      host: "dsh",
      sessionId: "legacy-1",
      planId: plan.id,
    });
    expect((output["warnings"] as string[]).length).toBe(1);
    expect(existsSync(path.join(root, ".agents", ".local", "bindings.json"))).toBe(false);
    expect(existsSync(path.join(root, ".agents", "nano-flow.json"))).toBe(false);
    expect(existsSync(path.join(plan.dir, "log.md"))).toBe(false);
  });

  test("prefers a new binding over a legacy record", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("21"));
    const nativeLog = createNativeLog(root, "precedence.jsonl");
    writeLegacyState(root, [legacyRecord("legacy-1", plan.id, root)]);
    await invoke(root, bindArgs("plan-a", "legacy-1", nativeLog));
    const result = await invoke(root, ["plan", "bound", "--agent", "dsh", "--session", "legacy-1"]);
    expect(result.code).toBe(0);
    const output = result.stdout as Record<string, unknown>;
    expect(output["bound"]).toBe(true);
    expect(output["source"]).toBe("binding");
    expect(output["needsBind"]).toBe(false);
    expect(output["legacy"]).toBeNull();
    expect(output["binding"]).not.toBeNull();
  });

  test("rejects ambiguous, missing, and corrupted legacy records explicitly", async (): Promise<void> => {
    const root = createRoot();
    const planA = createPlan(root, "active", "plan-a", planId("22"));
    const planB = createPlan(root, "active", "plan-b", planId("23"));
    writeLegacyState(root, [
      legacyRecord("legacy-1", planA.id, root),
      legacyRecord("legacy-1", planB.id, root),
    ]);
    const ambiguous = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "dsh",
      "--session",
      "legacy-1",
    ]);
    expect(ambiguous.code).toBe(1);
    expect((ambiguous.stderr as Record<string, unknown>)["error"]).toContain(
      "Ambiguous legacy binding",
    );
    writeLegacyState(root, [legacyRecord("legacy-1", planId("999"), root)]);
    const missingPlan = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "dsh",
      "--session",
      "legacy-1",
    ]);
    expect(missingPlan.code).toBe(1);
    expect((missingPlan.stderr as Record<string, unknown>)["error"]).toContain(
      "Legacy bound plan not found",
    );
    writeFileSync(path.join(root, ".agents", ".local", "legacy-state.json"), "{broken", "utf8");
    const corrupted = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "dsh",
      "--session",
      "legacy-1",
    ]);
    expect(corrupted.code).toBe(1);
  });

  test("reports legacy records without plan id and ignores non-dsh agents", async (): Promise<void> => {
    const root = createRoot();
    writeLegacyState(root, [legacyRecord("legacy-1", null, root)]);
    const noPlanId = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "dsh",
      "--session",
      "legacy-1",
    ]);
    expect(noPlanId.code).toBe(0);
    const output = noPlanId.stdout as Record<string, unknown>;
    expect(output["bound"]).toBe(false);
    expect((output["warnings"] as string[])[0]).toContain("no stable plan id");
    const otherAgent = await invoke(root, [
      "plan",
      "bound",
      "--agent",
      "codex",
      "--session",
      "legacy-1",
    ]);
    expect(otherAgent.code).toBe(0);
    expect((otherAgent.stdout as Record<string, unknown>)["bound"]).toBe(false);
  });

  test("rejects legacy records from another root, a subdirectory, or an empty cwd", async (): Promise<void> => {
    const root = createRoot();
    const other = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("24"));
    const nested = path.join(root, "nested");
    mkdirSync(nested);
    for (const cwd of [other, nested, "", "relative/path"]) {
      writeLegacyState(root, [{ ...legacyRecord("legacy-1", plan.id, root), cwd }]);
      const result = await invoke(root, [
        "plan",
        "bound",
        "--agent",
        "dsh",
        "--session",
        "legacy-1",
      ]);
      expect(result.code).toBe(0);
      const output = result.stdout as Record<string, unknown>;
      expect(output["bound"]).toBe(false);
      expect(output["source"]).toBeNull();
      expect(output["plan"]).toBeNull();
      expect(output["legacy"]).toBeNull();
      expect((output["warnings"] as string[])[0]).toContain("not verified for this workspace");
    }
  });

  test("accepts legacy records whose cwd is a workspace path alias", async (): Promise<void> => {
    const root = createRoot();
    const plan = createPlan(root, "active", "plan-a", planId("25"));
    const alias = root.startsWith("/data00/home/")
      ? root.replace(/^\/data00\/home\//u, "/home/")
      : root;
    writeLegacyState(root, [{ ...legacyRecord("legacy-1", plan.id, root), cwd: alias }]);
    const result = await invoke(root, ["plan", "bound", "--agent", "dsh", "--session", "legacy-1"]);
    expect(result.code).toBe(0);
    const output = result.stdout as Record<string, unknown>;
    expect(output["bound"]).toBe(true);
    expect(output["source"]).toBe("legacy");
    expect(output["needsBind"]).toBe(true);
  });
});
