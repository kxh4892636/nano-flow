import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { runCli, type CliRequest } from "../../cli/run";
import type { BuiltinCommand } from "../../cli/types";
import { dreamStateFile } from "../../flow/dream/state";
import { bindSession } from "../../flow/sessions";
import dreamCommand from "./index";

const temporaryDirectories: string[] = [];

const createRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "nf-dream-cli-"));
  temporaryDirectories.push(root);
  return root;
};

afterEach((): void => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { force: true, recursive: true });
});

const planId = "22222222-2222-4222-8222-000000000001";

const createPlan = (root: string): string => {
  const dir = path.join(root, ".agents", "plans", "active", "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "spec.md"),
    `---\nid: "${planId}"\nname: "demo"\ndescription: "fixture"\nstatus: in_progress\n---\n\n# demo\n`,
    "utf8",
  );
  return dir;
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
    argv: [...argv, "--compact"],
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
  const code = await runCli(request, [(): BuiltinCommand => dreamCommand]);
  return {
    code,
    stdout: stdout === "" ? null : JSON.parse(stdout),
    stderr: stderr === "" ? null : JSON.parse(stderr),
  };
};

describe("nnf dream command", (): void => {
  test("scan is read-only and mark supports dry-run and commit", async (): Promise<void> => {
    const root = createRoot();
    createPlan(root);
    const log = path.join(root, "native", "s.jsonl");
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "", "utf8");
    bindSession(root, "demo", { agent: "codex", session: "s1", logPath: log, cwd: root });
    appendFileSync(log, `${JSON.stringify({ seq: 0, timestamp: Date.now(), text: "a" })}\n`);

    const scan = await invoke(root, ["dream", "scan", "--workspace", root]);
    expect(scan.code).toBe(0);
    const output = scan.stdout as {
      plans: {
        plan: { id: string };
        documents: { token: string };
        sessions: { segmentId: string; boundaries: { token: string }[] }[];
      }[];
    };
    const plan = output.plans[0];
    expect(plan?.plan.id).toBe(planId);
    expect(plan?.sessions[0]?.boundaries.length).toBe(1);
    expect(existsSync(dreamStateFile(root))).toBe(false);

    const dry = await invoke(root, [
      "dream",
      "mark",
      "--plan",
      planId,
      "--document",
      plan?.documents.token ?? "",
      "--workspace",
      root,
      "--dry-run",
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toMatchObject({ success: true, dryRun: true });
    expect(existsSync(dreamStateFile(root))).toBe(false);

    const commit = await invoke(root, [
      "dream",
      "mark",
      "--plan",
      planId,
      "--document",
      plan?.documents.token ?? "",
      "--workspace",
      root,
    ]);
    expect(commit.code).toBe(0);
    expect(commit.stdout).toMatchObject({ success: true, kind: "document", changed: true });
    expect(existsSync(dreamStateFile(root))).toBe(true);

    const session = plan?.sessions[0];
    const boundary = session?.boundaries[0]?.token ?? "";
    const markSession = await invoke(root, [
      "dream",
      "mark",
      "--plan",
      planId,
      "--agent",
      "codex",
      "--session",
      "s1",
      "--segment",
      session?.segmentId ?? "",
      "--boundary",
      boundary,
      "--workspace",
      root,
    ]);
    expect(markSession.code).toBe(0);
    expect(markSession.stdout).toMatchObject({ success: true, kind: "session", changed: true });
  });

  test("usage and runtime errors use structured error JSON", async (): Promise<void> => {
    const root = createRoot();
    createPlan(root);
    const missing = await invoke(root, ["dream", "mark", "--plan", planId, "--workspace", root]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toMatchObject({ success: false });
    const unknown = await invoke(root, ["dream", "scan", "--plan", "missing", "--workspace", root]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatchObject({ success: false });
  });

  test("read-session authorizes one selected dsh source and requires plan and agent", async (): Promise<void> => {
    const root = createRoot();
    createPlan(root);
    const log = path.join(root, "native", "dsh-session.jsonl.zstd");
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "", "utf8");
    bindSession(root, "demo", { agent: "dsh", session: "dsh-1", logPath: log, cwd: root });
    writeFileSync(
      log,
      Buffer.concat([
        zstdCompressSync(
          Buffer.from(
            JSON.stringify({
              type: "session",
              version: 4,
              id: "dsh-1",
              createdAt: Date.now(),
              isSeeded: false,
              delegationDepth: 0,
            }) + "\n",
          ),
        ),
        zstdCompressSync(
          Buffer.from(JSON.stringify({ seq: 0, time: Date.now(), type: "x", data: {} }) + "\n"),
        ),
      ]),
    );
    const noPlan = await invoke(root, [
      "dream",
      "scan",
      "--read-session",
      "dsh-1",
      "--agent",
      "dsh",
      "--workspace",
      root,
    ]);
    expect(noPlan.code).toBe(2);
    const scan = await invoke(root, [
      "dream",
      "scan",
      "--plan",
      planId,
      "--agent",
      "dsh",
      "--read-session",
      "dsh-1",
      "--workspace",
      root,
    ]);
    expect(scan.code).toBe(0);
    const output = scan.stdout as {
      plans: {
        sessions: { status: string; segmentId: string; boundaries: { token: string }[] }[];
      }[];
    };
    const session = output.plans[0]?.sessions[0];
    expect(session?.status).toBe("ready");
    expect(session?.boundaries.length).toBe(1);
    const token = session?.boundaries[0]?.token ?? "";
    const base = [
      "dream",
      "mark",
      "--plan",
      planId,
      "--agent",
      "dsh",
      "--session",
      "dsh-1",
      "--segment",
      session?.segmentId ?? "",
      "--boundary",
      token,
      "--workspace",
      root,
    ];
    const noRead = await invoke(root, base);
    expect(noRead.code).toBe(1);
    expect(noRead.stderr).toMatchObject({ success: false });
    const dry = await invoke(root, [...base, "--read-session", "dsh-1", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toMatchObject({ success: true, dryRun: true });
    expect(existsSync(dreamStateFile(root))).toBe(false);
    const commit = await invoke(root, [...base, "--read-session", "dsh-1"]);
    expect(commit.code).toBe(0);
    expect(commit.stdout).toMatchObject({ success: true, kind: "session", changed: true });
  });
});
