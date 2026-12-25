import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { bindSession, readBindings, writeBindings, type BindingSegment } from "../sessions";
import { commitDreamMark, prepareDreamMark } from "./mark";
import { scanDream } from "./scan";
import { splitZstdFrames } from "./source";
import { dreamStateFile, readDreamState } from "./state";
import { encodeToken, parseToken } from "./token";
import type { DreamSessionReport, DreamScanResult } from "./types";

const temporaryDirectories: string[] = [];

const createRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "nf-dream-"));
  temporaryDirectories.push(root);
  return root;
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const createPlan = (
  root: string,
  lifecycle: "active" | "reference" | "backup",
  name: string,
  id: string,
  notes: readonly { name: string; status: string }[] = [],
): string => {
  const dir = path.join(root, ".agents", "plans", lifecycle, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "spec.md"),
    `---\nid: "${id}"\nname: "${name}"\ndescription: "fixture"\nstatus: in_progress\n---\n\n# ${name}\n`,
    "utf8",
  );
  for (const note of notes) {
    writeFileSync(
      path.join(dir, note.name),
      `---\nname: "${note.name}"\ndescription: "note"\nstatus: ${note.status}\n---\n\n# ${note.name}\n`,
      "utf8",
    );
  }
  return dir;
};

const line = (seq: number, timestamp: number, text: string): string =>
  `${JSON.stringify({ seq, timestamp, text })}\n`;

const dshHeader = (id: string, version = 4): string =>
  `${JSON.stringify({ type: "session", version, id, createdAt: Date.now(), isSeeded: false, delegationDepth: 0 })}\n`;
const dshEvent = (seq: number, time: number): string =>
  `${JSON.stringify({ seq, time, type: "user/message", data: {} })}\n`;
const dshFrames = (lines: readonly string[]): Buffer =>
  Buffer.concat(lines.map((line) => zstdCompressSync(Buffer.from(line))));

const createLog = (root: string, name: string): string => {
  const file = path.join(root, "native", name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "", "utf8");
  return file;
};

const sessionReport = (scan: DreamScanResult, agent: string): DreamSessionReport => {
  for (const plan of scan.plans) {
    for (const session of plan.sessions) if (session.agent === agent) return session;
  }
  throw new Error(`session report not found: ${agent}`);
};

const planIdA = "11111111-1111-4111-8111-000000000001";
const planIdB = "11111111-1111-4111-8111-000000000002";

describe("dream token and source", () => {
  test("token roundtrip and rejection", () => {
    const docHash = "a".repeat(64);
    const tokens = [
      encodeToken({ kind: "doc", hash: docHash }),
      encodeToken({ kind: "jsonl", records: 3, bytes: 120, hash: docHash }),
      encodeToken({ kind: "zstd", records: 3, hash: docHash }),
      encodeToken({ kind: "raw", bytes: 5, hash: docHash }),
    ];
    for (const value of tokens) expect(parseToken(value)).toBeDefined();
    expect(parseToken("nf1.doc.short")).toBeUndefined();
    expect(parseToken("nf2.doc." + docHash)).toBeUndefined();
    expect(parseToken("nf1.jsonl.-1.2." + docHash)).toBeUndefined();
  });

  test("splitZstdFrames separates frames and reports torn tail", () => {
    const first = zstdCompressSync(Buffer.from('{"a":1}\n'));
    const second = zstdCompressSync(Buffer.from('{"b":2}\n'));
    const both = Buffer.concat([first, second]);
    const split = splitZstdFrames(both);
    expect(split.frames.length).toBe(2);
    expect(split.tornTailBytes).toBe(0);
    const torn = Buffer.concat([both, second.subarray(0, 4)]);
    const splitTorn = splitZstdFrames(torn);
    expect(splitTorn.frames.length).toBe(2);
    expect(splitTorn.tornTailBytes).toBe(4);
  });
});

describe("dream scan and mark", () => {
  test("scan is read-only; document and session progress advance idempotently", () => {
    const root = createRoot();
    const planDir = createPlan(root, "active", "2026-12-25-demo", planIdA, [
      { name: "001-a.md", status: "completed" },
      { name: "002-b.md", status: "in_progress" },
    ]);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "2026-12-25-demo", {
      agent: "codex",
      session: "s1",
      logPath: log,
      cwd: root,
    });
    const base = Date.now();
    appendFileSync(
      log,
      line(0, base, "one") + line(1, base + 1, "two") + line(2, base + 2, "three"),
    );
    const first = scanDream(root);
    expect(existsSync(dreamStateFile(root))).toBe(false);
    const plan = first.plans[0];
    expect(plan?.plan.id).toBe(planIdA);
    expect(plan?.documents.notes).toEqual({ total: 2, completed: 1 });
    expect(plan?.documents.changed).toBe(true);
    expect(plan?.documents.token.startsWith("nf1.doc.")).toBe(true);
    const session = sessionReport(first, "codex");
    expect(session.status).toBe("ready");
    expect(session.format).toBe("jsonl");
    expect(session.pendingCount).toBe(3);
    expect(session.boundaries.length).toBe(3);
    expect(session.progress).toBeNull();

    const docPreview = prepareDreamMark(root, { plan: planIdA, document: plan?.documents.token });
    expect(docPreview.changed).toBe(true);
    const docMark = commitDreamMark(root, { plan: planIdA, document: plan?.documents.token });
    expect(docMark.changed).toBe(true);
    expect(docMark.kind).toBe("document");
    const docAgain = commitDreamMark(root, { plan: planIdA, document: plan?.documents.token });
    expect(docAgain.changed).toBe(false);
    expect(existsSync(dreamStateFile(root))).toBe(true);

    const segmentId = session.segmentId;
    const token0 = session.boundaries[0]?.token ?? "";
    const token1 = session.boundaries[1]?.token ?? "";
    const token2 = session.boundaries[2]?.token ?? "";
    const mark1 = commitDreamMark(root, {
      plan: planIdA,
      agent: "codex",
      session: "s1",
      segment: segmentId,
      boundary: token1,
    });
    expect(mark1.changed).toBe(true);
    expect(mark1.progress.records).toBe(2);
    const duplicate = commitDreamMark(root, {
      plan: planIdA,
      agent: "codex",
      session: "s1",
      segment: segmentId,
      boundary: token1,
    });
    expect(duplicate.changed).toBe(false);
    expect(() =>
      commitDreamMark(root, {
        plan: planIdA,
        agent: "codex",
        session: "s1",
        segment: segmentId,
        boundary: token0,
      }),
    ).toThrow(/backwards/u);

    const second = scanDream(root);
    expect(second.plans[0]?.documents.changed).toBe(false);
    const secondSession = sessionReport(second, "codex");
    expect(secondSession.progress?.valid).toBe(true);
    expect(secondSession.pendingCount).toBe(1);
    expect(secondSession.boundaries[0]?.token).toBe(token2);

    appendFileSync(log, line(3, base + 3, "four"));
    const third = scanDream(root);
    expect(sessionReport(third, "codex").pendingCount).toBe(2);
    const latest = sessionReport(third, "codex").boundaries[1]?.token ?? "";
    const markAll = commitDreamMark(root, {
      plan: planIdA,
      agent: "codex",
      session: "s1",
      segment: segmentId,
      boundary: latest,
    });
    expect(markAll.progress.records).toBe(4);
    expect(planDir).toContain("2026-12-25-demo");
  });

  test("replaced or truncated source invalidates progress and recovers with a new boundary", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "demo", { agent: "claude-code", session: "s1", logPath: log, cwd: root });
    const base = Date.now();
    appendFileSync(log, line(0, base, "one") + line(1, base + 1, "two"));
    const session = sessionReport(scanDream(root), "claude-code");
    const token = session.boundaries[1]?.token ?? "";
    commitDreamMark(root, {
      plan: planIdA,
      agent: "claude-code",
      session: "s1",
      segment: session.segmentId,
      boundary: token,
    });
    writeFileSync(log, line(9, base + 10, "replaced"), "utf8");
    const replaced = scanDream(root);
    const replacedSession = sessionReport(replaced, "claude-code");
    expect(replacedSession.progress?.valid).toBe(false);
    expect(replacedSession.pendingCount).toBe(1);
    expect(() =>
      commitDreamMark(root, {
        plan: planIdA,
        agent: "claude-code",
        session: "s1",
        segment: session.segmentId,
        boundary: token,
      }),
    ).toThrow(/cannot be verified/u);
    const newToken = replacedSession.boundaries[0]?.token ?? "";
    const recovered = commitDreamMark(root, {
      plan: planIdA,
      agent: "claude-code",
      session: "s1",
      segment: session.segmentId,
      boundary: newToken,
    });
    expect(recovered.changed).toBe(true);
    expect(recovered.warnings.join(" ")).toMatch(/stale/u);
  });

  test("document token rejects stale fingerprints", () => {
    const root = createRoot();
    const planDir = createPlan(root, "active", "demo", planIdA, [
      { name: "001-a.md", status: "in_progress" },
    ]);
    const token = scanDream(root).plans[0]?.documents.token ?? "";
    writeFileSync(
      path.join(planDir, "001-a.md"),
      '---\nname: "001-a.md"\ndescription: "changed"\nstatus: completed\n---\n',
      "utf8",
    );
    expect(() => commitDreamMark(root, { plan: planIdA, document: token })).toThrow(/rescan/u);
    const fresh = scanDream(root).plans[0]?.documents.token ?? "";
    expect(commitDreamMark(root, { plan: planIdA, document: fresh }).changed).toBe(true);
  });

  test("zstd source supports frames, seq positions, and torn tails", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = path.join(root, "native", "session.jsonl.zst");
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "", "utf8");
    bindSession(root, "demo", { agent: "codex", session: "s1", logPath: log, cwd: root });
    const base = Date.now();
    const frames = [
      zstdCompressSync(
        Buffer.from(JSON.stringify({ seq: 0, timestamp: base, text: "one" }) + "\n"),
      ),
      zstdCompressSync(
        Buffer.from(JSON.stringify({ seq: 1, timestamp: base + 1, text: "two" }) + "\n"),
      ),
    ];
    writeFileSync(log, Buffer.concat(frames));
    const session = sessionReport(scanDream(root), "codex");
    expect(session.format).toBe("zstd-jsonl");
    expect(session.pendingCount).toBe(2);
    expect(session.boundaries[1]?.position).toEqual({ records: 2, seq: 1 });
    const token = session.boundaries[1]?.token ?? "";
    const marked = commitDreamMark(root, {
      plan: planIdA,
      agent: "codex",
      session: "s1",
      segment: session.segmentId,
      boundary: token,
    });
    expect(marked.progress).toMatchObject({ records: 2, seq: 1 });
    appendFileSync(log, frames[0]!.subarray(0, 5));
    const afterTorn = sessionReport(scanDream(root), "codex");
    expect(afterTorn.progress?.valid).toBe(true);
    expect(afterTorn.warnings.join(" ")).toMatch(/torn tail/u);
  });

  test("dsh sources need explicit read-session authorization and read only the selected session", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = path.join(root, "native", "dsh-session.jsonl.zstd");
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "", "utf8");
    bindSession(root, "demo", { agent: "dsh", session: "dsh-s1", logPath: log, cwd: root });
    const otherLog = path.join(root, "native", "dsh-other.jsonl.zstd");
    writeFileSync(otherLog, "", "utf8");
    bindSession(root, "demo", { agent: "dsh", session: "dsh-s2", logPath: otherLog, cwd: root });
    const base = Date.now();
    const header = dshHeader("dsh-s1");
    const frames = [dshHeader("dsh-s1"), dshEvent(0, base), dshEvent(1, base + 1)];
    writeFileSync(log, dshFrames(frames));
    const defaultSession = sessionReport(scanDream(root), "dsh");
    expect(defaultSession.status).toBe("unavailable");
    expect(defaultSession.reason).toMatch(/explicit read authorization/u);
    expect(defaultSession.boundaries).toEqual([]);
    expect(() => scanDream(root, { readSession: "dsh-s1", agent: "dsh" })).toThrow(
      /requires explicit --plan and --agent/u,
    );
    const authorized = scanDream(root, { plan: "demo", readSession: "dsh-s1", agent: "dsh" });
    expect(authorized.plans[0]?.sessions.length).toBe(1);
    const session = sessionReport(authorized, "dsh");
    expect(session.sessionId).toBe("dsh-s1");
    expect(session.status).toBe("ready");
    expect(session.format).toBe("zstd-jsonl");
    expect(session.pendingCount).toBe(2);
    expect(session.boundaries[1]?.position).toEqual({ records: 2, seq: 1 });
    const token = session.boundaries[1]?.token ?? "";
    expect(() =>
      commitDreamMark(root, {
        plan: planIdA,
        agent: "dsh",
        session: "dsh-s1",
        segment: session.segmentId,
        boundary: token,
      }),
    ).toThrow(/requires explicit --read-session/u);
    const marked = commitDreamMark(root, {
      plan: planIdA,
      agent: "dsh",
      session: "dsh-s1",
      segment: session.segmentId,
      boundary: token,
      readSession: "dsh-s1",
    });
    expect(marked.progress).toMatchObject({ records: 2, seq: 1 });
    const again = commitDreamMark(root, {
      plan: planIdA,
      agent: "dsh",
      session: "dsh-s1",
      segment: session.segmentId,
      boundary: token,
      readSession: "dsh-s1",
    });
    expect(again.changed).toBe(false);
    writeFileSync(log, dshFrames([...frames, dshEvent(2, Date.now())]));
    expect(header).toContain("session");
    const next = scanDream(root, { plan: "demo", readSession: "dsh-s1", agent: "dsh" });
    expect(sessionReport(next, "dsh").pendingCount).toBe(1);
    expect(sessionReport(scanDream(root), "dsh").status).toBe("unavailable");
    rmSync(log);
    const missing = scanDream(root, { plan: "demo", readSession: "dsh-s1", agent: "dsh" });
    const missingSession = sessionReport(missing, "dsh");
    expect(missingSession.status).toBe("missing");
    expect(() =>
      commitDreamMark(root, {
        plan: planIdA,
        agent: "dsh",
        session: "dsh-s1",
        segment: session.segmentId,
        boundary: token,
        readSession: "dsh-s1",
      }),
    ).toThrow(/not ready/u);
  });

  test("binding segment time ranges filter boundaries and mark rejects out-of-range tokens", () => {
    const root = createRoot();
    createPlan(root, "active", "plan-a", planIdA);
    createPlan(root, "active", "plan-b", planIdB);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "plan-a", { agent: "claude-code", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(0, Date.now(), "for-a"));
    sleep(5);
    bindSession(root, "plan-b", { agent: "claude-code", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(1, Date.now(), "for-b"));
    const scan = scanDream(root);
    const planA = scan.plans.find((item) => item.plan.id === planIdA);
    const planB = scan.plans.find((item) => item.plan.id === planIdB);
    const sessionA = planA?.sessions[0];
    const sessionB = planB?.sessions[0];
    expect(sessionA?.pendingCount).toBe(1);
    expect(sessionB?.pendingCount).toBe(1);
    expect(sessionA?.boundaries[0]?.token).not.toBe(sessionB?.boundaries[0]?.token);
    const tokenB = sessionB?.boundaries[0]?.token ?? "";
    expect(() =>
      commitDreamMark(root, {
        plan: planIdA,
        agent: "claude-code",
        session: "s1",
        segment: sessionA?.segmentId ?? "",
        boundary: tokenB,
      }),
    ).toThrow(/time range/u);
  });

  test("active segment with a newer segment is untrusted and reported", () => {
    const root = createRoot();
    createPlan(root, "active", "plan-a", planIdA);
    const log = createLog(root, "session.jsonl");
    const now = new Date().toISOString();
    const segments: BindingSegment[] = [
      {
        segmentId: "seg-1",
        agent: "codex",
        sessionId: "s1",
        planId: planIdA,
        planName: "plan-a",
        lifecycle: "active",
        logPath: log,
        boundAt: now,
      },
      {
        segmentId: "seg-2",
        agent: "codex",
        sessionId: "s1",
        planId: planIdA,
        planName: "plan-a",
        lifecycle: "active",
        logPath: log,
        boundAt: new Date(Date.now() + 1000).toISOString(),
      },
    ];
    writeBindings(root, { schemaVersion: 1, segments });
    const sessions = scanDream(root).plans[0]?.sessions ?? [];
    const untrusted = sessions.find((item) => item.segmentId === "seg-1");
    expect(untrusted?.status).toBe("untrusted");
    expect(untrusted?.reason).toMatch(/newer binding segment/u);
  });

  test("state preserves legacy and unknown top-level fields", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    mkdirSync(path.dirname(dreamStateFile(root)), { recursive: true });
    writeFileSync(
      dreamStateFile(root),
      JSON.stringify({
        version: 1,
        legacy: {
          sourceFile: "old.json",
          entries: [{ originalPlanPath: "x", sessions: { s: { lastTurn: 2 } } }],
        },
        custom: { keep: true },
        plans: {},
      }),
      "utf8",
    );
    const token = scanDream(root).plans[0]?.documents.token ?? "";
    commitDreamMark(root, { plan: planIdA, document: token });
    const raw = JSON.parse(readFileSync(dreamStateFile(root), "utf8")) as Record<string, unknown>;
    expect(raw["legacy"]).toEqual({
      sourceFile: "old.json",
      entries: [{ originalPlanPath: "x", sessions: { s: { lastTurn: 2 } } }],
    });
    expect(raw["custom"]).toEqual({ keep: true });
    expect(readDreamState(root).plans[planIdA]?.documents?.fingerprint).toBeDefined();
  });

  test("plans without stable ids or with duplicate ids disable progress and warn", () => {
    const root = createRoot();
    createPlan(root, "active", "no-id", "");
    createPlan(root, "active", "dup-a", planIdA);
    createPlan(root, "active", "dup-b", planIdA);
    const scan = scanDream(root);
    const noId = scan.plans.find((item) => item.plan.name === "no-id");
    expect(noId?.warnings.join(" ")).toMatch(/no stable id/u);
    expect(() =>
      commitDreamMark(root, { plan: "no-id", document: noId?.documents.token ?? "" }),
    ).toThrow(/stable id/u);
    const duplicate = scan.plans.find((item) => item.plan.name === "dup-a");
    expect(duplicate?.warnings.join(" ")).toMatch(/duplicate plan id/u);
    expect(() =>
      commitDreamMark(root, { plan: "dup-a", document: duplicate?.documents.token ?? "" }),
    ).toThrow(/Duplicate plan id/u);
    const segments = readBindings(root).segments;
    expect(segments).toEqual([]);
  });

  test("empty workspace scans cleanly and domain inventory is reported", () => {
    const emptyRoot = createRoot();
    const empty = scanDream(emptyRoot);
    expect(empty.plans).toEqual([]);
    expect(empty.domains).toEqual([]);
    expect(empty.warnings).toEqual([]);

    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const domainDir = path.join(root, ".agents", "skills", "domain-demo");
    mkdirSync(path.join(domainDir, "adr"), { recursive: true });
    mkdirSync(path.join(domainDir, "questions"), { recursive: true });
    writeFileSync(path.join(domainDir, "SKILL.md"), "# demo\n", "utf8");
    writeFileSync(path.join(domainDir, "CONTEXT.md"), "# context\n", "utf8");
    writeFileSync(path.join(domainDir, "adr", "001-first.md"), "# adr\n", "utf8");
    writeFileSync(path.join(domainDir, "questions", "index.md"), "# index\n", "utf8");
    writeFileSync(path.join(root, "AGENTS.md"), "# agents\n", "utf8");
    const scan = scanDream(root);
    expect(scan.domains.length).toBe(1);
    expect(scan.domains[0]?.domain).toBe("domain-demo");
    expect(scan.domains[0]?.adr).toEqual({ count: 1, maxNumber: 1, hasIndex: false });
    expect(scan.domains[0]?.questions).toEqual({ count: 0, maxNumber: null, hasIndex: true });
    expect(scan.agentsModifiedAt).not.toBeNull();
  });

  test("pending boundaries return the first ordered batch and report the remaining count", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "demo", { agent: "codex", session: "s1", logPath: log, cwd: root });
    const base = Date.now();
    const lines = Array.from({ length: 40 }, (_, index) =>
      line(index, base + index, `t${index}`),
    ).join("");
    appendFileSync(log, lines);
    const first = sessionReport(scanDream(root), "codex");
    expect(first.pendingCount).toBe(40);
    expect(first.remainingCount).toBe(8);
    expect(first.boundaries.length).toBe(32);
    expect(first.boundaries[0]?.position.records).toBe(1);
    expect(first.boundaries[31]?.position.records).toBe(32);
    expect(first.warnings.join(" ")).toMatch(/first 32 of 40 pending boundaries/u);
    commitDreamMark(root, {
      plan: planIdA,
      agent: "codex",
      session: "s1",
      segment: first.segmentId,
      boundary: first.boundaries[31]?.token ?? "",
    });
    const second = sessionReport(scanDream(root), "codex");
    expect(second.pendingCount).toBe(8);
    expect(second.remainingCount).toBe(0);
    expect(second.boundaries[0]?.position.records).toBe(33);
    expect(second.boundaries[7]?.position.records).toBe(40);
    expect(second.warnings.join(" ")).not.toMatch(/pending boundaries/u);
  });

  test("plan filter limits scan output and marks stay isolated per plan segment", () => {
    const root = createRoot();
    createPlan(root, "active", "plan-a", planIdA);
    createPlan(root, "active", "plan-b", planIdB);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "plan-a", { agent: "codex", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(0, Date.now(), "a"));
    sleep(5);
    bindSession(root, "plan-b", { agent: "codex", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(1, Date.now(), "b"));
    const filtered = scanDream(root, { plan: "plan-b" });
    expect(filtered.plans.length).toBe(1);
    expect(filtered.plans[0]?.plan.id).toBe(planIdB);
    const scan = scanDream(root);
    for (const report of scan.plans) {
      const session = report.sessions[0];
      const token = session?.boundaries[0]?.token;
      if (session === undefined || token === undefined) continue;
      commitDreamMark(root, {
        plan: report.plan.id,
        agent: "codex",
        session: "s1",
        segment: session.segmentId,
        boundary: token,
      });
    }
    const state = readDreamState(root);
    expect(state.plans[planIdA]?.sessions?.["codex"]?.["s1"]).toBeDefined();
    expect(state.plans[planIdB]?.sessions?.["codex"]?.["s1"]).toBeDefined();
  });

  test("progress stays attached after plan directory and lifecycle changes", () => {
    const root = createRoot();
    const dir = createPlan(root, "active", "demo", planIdA);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "demo", { agent: "codex", session: "s1", logPath: log, cwd: root });
    const base = Date.now();
    appendFileSync(log, line(0, base, "one"));
    const scan = scanDream(root);
    const session = sessionReport(scan, "codex");
    commitDreamMark(root, {
      plan: planIdA,
      agent: "codex",
      session: "s1",
      segment: session.segmentId,
      boundary: session.boundaries[0]?.token ?? "",
    });
    commitDreamMark(root, { plan: planIdA, document: scan.plans[0]?.documents.token ?? "" });
    const moved = path.join(root, ".agents", "plans", "reference", "demo-renamed");
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(dir, moved);
    const after = scanDream(root);
    expect(after.plans[0]?.plan.id).toBe(planIdA);
    expect(after.plans[0]?.plan.lifecycle).toBe("reference");
    expect(after.plans[0]?.documents.changed).toBe(false);
    const afterSession = sessionReport(after, "codex");
    expect(afterSession.progress?.valid).toBe(true);
    expect(afterSession.pendingCount).toBe(0);
  });
  test("dsh authorized read fails closed on unknown version, wrong session id, bad seq, and corrupt rows", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = path.join(root, "native", "dsh-session.jsonl.zstd");
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "", "utf8");
    bindSession(root, "demo", { agent: "dsh", session: "dsh-s1", logPath: log, cwd: root });
    const base = Date.now();
    const scanAuthorized = (): DreamSessionReport =>
      sessionReport(scanDream(root, { plan: "demo", readSession: "dsh-s1", agent: "dsh" }), "dsh");
    writeFileSync(log, dshFrames([dshHeader("dsh-s1", 5), dshEvent(0, base)]));
    let session = scanAuthorized();
    expect(session.status).toBe("unsupported");
    expect(session.reason).toMatch(/unsupported DSH session format version: 5/u);
    writeFileSync(log, dshFrames([dshHeader("other"), dshEvent(0, base)]));
    session = scanAuthorized();
    expect(session.reason).toMatch(/does not match selected session dsh-s1/u);
    writeFileSync(log, dshFrames([dshHeader("dsh-s1"), dshEvent(0, base), dshEvent(2, base + 1)]));
    session = scanAuthorized();
    expect(session.reason).toMatch(/non-contiguous seq/u);
    writeFileSync(log, dshFrames([dshEvent(0, base)]));
    session = scanAuthorized();
    expect(session.reason).toMatch(/not a session header/u);
    writeFileSync(log, dshFrames([dshHeader("dsh-s1"), "{not json\n", dshEvent(1, base)]));
    session = scanAuthorized();
    expect(session.reason).toMatch(/unparsable complete line/u);
    writeFileSync(
      log,
      dshFrames([dshHeader("dsh-s1"), `${JSON.stringify({ seq: 0, type: "x" })}\n`]),
    );
    session = scanAuthorized();
    expect(session.reason).toMatch(/no numeric time/u);
    expect(session.boundaries).toEqual([]);
    expect(() =>
      commitDreamMark(root, {
        plan: planIdA,
        agent: "dsh",
        session: "dsh-s1",
        segment: session.segmentId,
        boundary: "nf1.jsonl.1.1." + "a".repeat(64),
        readSession: "dsh-s1",
      }),
    ).toThrow(/not ready/u);
    writeFileSync(log, dshFrames([dshHeader("dsh-s1"), dshEvent(0, base)]));
    session = scanAuthorized();
    expect(session.status).toBe("ready");
    expect(session.boundaries.length).toBe(1);
  });

  test("records without timestamps are excluded and never become boundaries", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "demo", { agent: "codex", session: "s1", logPath: log, cwd: root });
    const base = Date.now();
    appendFileSync(
      log,
      line(0, base, "ok") +
        JSON.stringify({ seq: 1, text: "no-time" }) +
        "\n" +
        line(2, base + 2, "ok2"),
    );
    const session = sessionReport(scanDream(root), "codex");
    expect(session.status).toBe("ready");
    expect(session.pendingCount).toBe(2);
    expect(session.boundaries.map((boundary) => boundary.position.records)).toEqual([1, 3]);
    expect(session.warnings.join(" ")).toMatch(/1 records lack timestamps and were excluded/u);
    const root2 = createRoot();
    createPlan(root2, "active", "demo", planIdA);
    const log2 = createLog(root2, "session.jsonl");
    bindSession(root2, "demo", { agent: "codex", session: "s1", logPath: log2, cwd: root2 });
    appendFileSync(log2, `${JSON.stringify({ seq: 0, text: "no-time" })}\n`);
    const noTime = sessionReport(scanDream(root2), "codex");
    expect(noTime.status).toBe("untrusted");
    expect(noTime.reason).toMatch(/lack verifiable timestamps/u);
    expect(noTime.boundaries).toEqual([]);
  });

  test("invalid complete lines stop parsing and are reported", () => {
    const root = createRoot();
    createPlan(root, "active", "demo", planIdA);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "demo", { agent: "claude-code", session: "s1", logPath: log, cwd: root });
    const base = Date.now();
    appendFileSync(log, line(0, base, "ok") + "{broken\n" + line(2, base + 2, "after"));
    const session = sessionReport(scanDream(root), "claude-code");
    expect(session.status).toBe("ready");
    expect(session.pendingCount).toBe(1);
    expect(session.boundaries.length).toBe(1);
    expect(session.warnings.join(" ")).toMatch(/parsing stopped at the first invalid line/u);
  });

  test("backup plans are excluded from default scan but reachable by explicit plan", () => {
    const root = createRoot();
    createPlan(root, "active", "active-plan", planIdA);
    createPlan(root, "backup", "backup-plan", planIdB);
    const scan = scanDream(root);
    expect(scan.plans.map((item) => item.plan.name)).toEqual(["active-plan"]);
    const explicit = scanDream(root, { plan: "backup-plan" });
    expect(explicit.plans.length).toBe(1);
    expect(explicit.plans[0]?.plan.lifecycle).toBe("backup");
  });

  test("same session in multiple segments shares one read and keeps ranges separate", () => {
    const root = createRoot();
    createPlan(root, "active", "plan-a", planIdA);
    createPlan(root, "active", "plan-b", planIdB);
    const log = createLog(root, "session.jsonl");
    bindSession(root, "plan-a", { agent: "codex", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(0, Date.now(), "seg1"));
    sleep(5);
    bindSession(root, "plan-b", { agent: "codex", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(1, Date.now(), "seg2"));
    sleep(5);
    bindSession(root, "plan-a", { agent: "codex", session: "s1", logPath: log, cwd: root });
    sleep(5);
    appendFileSync(log, line(2, Date.now(), "seg3"));
    const planA = scanDream(root, { plan: "plan-a" }).plans[0];
    expect(planA?.sessions.length).toBe(2);
    const [first, second] = planA?.sessions ?? [];
    expect(first?.endedAt).not.toBeNull();
    expect(second?.endedAt).toBeNull();
    expect(first?.pendingCount).toBe(1);
    expect(first?.boundaries[0]?.position.records).toBe(1);
    expect(second?.pendingCount).toBe(1);
    expect(second?.boundaries[0]?.position.records).toBe(3);
  });
});
