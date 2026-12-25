import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { atomicWrite, safeSegment, withLock } from "./files";

const temporaryDirectories: string[] = [];

const createTemp = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "nf-ws-files-"));
  temporaryDirectories.push(directory);
  return directory;
};

const filesUrl = new URL("./files.ts", import.meta.url).href;

interface ChildRun {
  readonly child: ChildProcess;
  readonly done: Promise<number>;
}

const startChild = (script: string, environment: Record<string, string>): ChildRun => {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    { env: { ...process.env, ...environment }, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer): void => {
    stderr += chunk.toString();
  });
  const done = new Promise<number>((resolve, reject): void => {
    child.on("error", reject);
    child.on("close", (code: null | number): void => {
      if (code === 0) resolve(0);
      else reject(new Error(`child exited with ${String(code)}: ${stderr}`));
    });
  });
  return { child, done };
};

const waitForFile = async (file: string, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve): void => {
      setTimeout(resolve, 10);
    });
  }
};

afterEach((): void => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("safeSegment", (): void => {
  test("accepts ordinary plan and domain names", (): void => {
    expect(safeSegment("2026-12-25-NanoFlow迁入nnf")).toBe("2026-12-25-NanoFlow迁入nnf");
    expect(safeSegment("domain-dsh")).toBe("domain-dsh");
  });

  test("rejects traversal and path separators", (): void => {
    for (const value of ["", ".", "..", "a/b", "a\\b", "a\0b", "/absolute"]) {
      expect((): string => safeSegment(value)).toThrow("Invalid path segment");
    }
  });
});

describe("atomicWrite", (): void => {
  test("creates parent directories and leaves no temporary files", (): void => {
    const root = createTemp();
    const target = path.join(root, "nested", "dir", "file.txt");
    atomicWrite(target, "first");
    atomicWrite(target, "second");
    expect(readFileSync(target, "utf8")).toBe("second");
    expect(readdirSync(path.dirname(target))).toEqual(["file.txt"]);
  });

  test("cleans up the temporary file when replacement fails", (): void => {
    const root = createTemp();
    const target = path.join(root, "occupied");
    mkdirSync(target);
    expect((): void => atomicWrite(target, "content")).toThrow();
    expect(readdirSync(root)).toEqual(["occupied"]);
  });

  test("replaces a symlink instead of writing through it", (): void => {
    const root = createTemp();
    const external = path.join(root, "external.txt");
    const target = path.join(root, "link.txt");
    writeFileSync(external, "original", "utf8");
    symlinkSync(external, target);
    atomicWrite(target, "replacement");
    expect(readFileSync(external, "utf8")).toBe("original");
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("replacement");
  });
});

describe("withLock", (): void => {
  test("holds and releases a directory lock and returns the callback value", (): void => {
    const root = createTemp();
    let lockSeen = false;
    const value = withLock(root, (): number => {
      lockSeen = existsSync(path.join(root, ".agents", ".local", "nano-flow.lock"));
      return 42;
    });
    expect(value).toBe(42);
    expect(lockSeen).toBe(true);
    expect(existsSync(path.join(root, ".agents", ".local", "nano-flow.lock"))).toBe(false);
  });

  test("releases the lock when the callback throws", (): void => {
    const root = createTemp();
    expect((): void => {
      withLock(root, (): void => {
        throw new Error("boom");
      });
    }).toThrow("boom");
    expect(existsSync(path.join(root, ".agents", ".local", "nano-flow.lock"))).toBe(false);
  });

  test("is reentrant inside the same process", (): void => {
    const root = createTemp();
    const value = withLock(root, (): string => withLock(root, (): string => "nested"));
    expect(value).toBe("nested");
  });

  test("takes over a no-owner leftover lock directory once it is old enough", (): void => {
    const root = createTemp();
    const lockDirectory = path.join(root, ".agents", ".local", "nano-flow.lock");
    mkdirSync(lockDirectory, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDirectory, old, old);
    expect(withLock(root, (): string => "recovered")).toBe("recovered");
    expect(existsSync(lockDirectory)).toBe(false);
  });

  test("recovers a fresh lock left by a dead process", async (): Promise<void> => {
    const root = createTemp();
    const dead = startChild("process.exit(0);", {});
    const deadPid = dead.child.pid;
    await dead.done;
    if (deadPid === undefined) throw new Error("Missing child pid");
    const lockDirectory = path.join(root, ".agents", ".local", "nano-flow.lock");
    mkdirSync(lockDirectory, { recursive: true });
    writeFileSync(
      path.join(lockDirectory, "owner.json"),
      JSON.stringify({ pid: deadPid, token: "dead" }),
    );
    const startedAt = Date.now();
    expect(withLock(root, (): string => "recovered")).toBe("recovered");
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(existsSync(lockDirectory)).toBe(false);
  });

  test("does not take over a live holder even when the lock directory looks old", async (): Promise<void> => {
    const root = createTemp();
    const signal = path.join(root, "signal.txt");
    const script = [
      `import { utimesSync, writeFileSync } from "node:fs";`,
      `import { withLock } from ${JSON.stringify(filesUrl)};`,
      `const root = process.env.NF_ROOT;`,
      `const signal = process.env.NF_SIGNAL;`,
      `const hold = Number(process.env.NF_HOLD);`,
      `withLock(root, () => {`,
      `  const lock = root + "/.agents/.local/nano-flow.lock";`,
      `  const old = new Date(Date.now() - 60000);`,
      `  utimesSync(lock, old, old);`,
      `  writeFileSync(signal, "locked");`,
      `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold);`,
      `});`,
    ].join("\n");
    const run = startChild(script, {
      NF_ROOT: root,
      NF_SIGNAL: signal,
      NF_HOLD: "400",
    });
    await waitForFile(signal);
    const startedAt = Date.now();
    expect(withLock(root, (): string => "acquired")).toBe("acquired");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
    expect(await run.done).toBe(0);
    expect(existsSync(path.join(root, ".agents", ".local", "nano-flow.lock"))).toBe(false);
  });

  test("serializes concurrent processes without losing updates", async (): Promise<void> => {
    const root = createTemp();
    const counter = path.join(root, "counter.txt");
    writeFileSync(counter, "0");
    const script = [
      `import { readFileSync, writeFileSync } from "node:fs";`,
      `import { withLock } from ${JSON.stringify(filesUrl)};`,
      `const root = process.env.NF_ROOT;`,
      `const counter = process.env.NF_COUNTER;`,
      `const delay = Number(process.env.NF_DELAY);`,
      `withLock(root, () => {`,
      `  const current = Number(readFileSync(counter, "utf8"));`,
      `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);`,
      `  writeFileSync(counter, String(current + 1));`,
      `});`,
    ].join("\n");
    const runs = [0, 1, 2, 3].map((): ChildRun =>
      startChild(script, { NF_ROOT: root, NF_COUNTER: counter, NF_DELAY: "60" }),
    );
    const codes = await Promise.all(runs.map((run: ChildRun): Promise<number> => run.done));
    expect(codes).toEqual([0, 0, 0, 0]);
    expect(readFileSync(counter, "utf8")).toBe("4");
    expect(existsSync(path.join(root, ".agents", ".local", "nano-flow.lock"))).toBe(false);
  });

  test("serializes concurrent takeover of the same stale lock", async (): Promise<void> => {
    const dead = startChild("process.exit(0);", {});
    const deadPid = dead.child.pid;
    await dead.done;
    if (deadPid === undefined) throw new Error("Missing child pid");
    const script = [
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";`,
      `import { withLock } from ${JSON.stringify(filesUrl)};`,
      `const root = process.env.NF_ROOT;`,
      `const counter = process.env.NF_COUNTER;`,
      `const ready = process.env.NF_READY;`,
      `const start = process.env.NF_START;`,
      `writeFileSync(ready, "ready");`,
      `while (!existsSync(start)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);`,
      `withLock(root, () => {`,
      `  const current = Number(readFileSync(counter, "utf8"));`,
      `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);`,
      `  writeFileSync(counter, String(current + 1));`,
      `});`,
    ].join("\n");
    for (let round = 0; round < 5; round += 1) {
      const root = path.join(createTemp(), `round-${round}`);
      const lockDirectory = path.join(root, ".agents", ".local", "nano-flow.lock");
      mkdirSync(lockDirectory, { recursive: true });
      writeFileSync(
        path.join(lockDirectory, "owner.json"),
        JSON.stringify({ pid: deadPid, token: "dead" }),
      );
      const counter = path.join(root, "counter.txt");
      writeFileSync(counter, "0");
      const start = path.join(root, "start");
      const runs = [0, 1, 2].map((index: number) => {
        const ready = path.join(root, `ready-${index}`);
        const run = startChild(script, {
          NF_ROOT: root,
          NF_COUNTER: counter,
          NF_READY: ready,
          NF_START: start,
        });
        return { run, ready };
      });
      await Promise.all(runs.map((entry): Promise<void> => waitForFile(entry.ready)));
      writeFileSync(start, "go");
      const codes = await Promise.all(runs.map((entry): Promise<number> => entry.run.done));
      expect(codes).toEqual([0, 0, 0]);
      expect(readFileSync(counter, "utf8")).toBe("3");
      expect(existsSync(lockDirectory)).toBe(false);
    }
  });

  test("ignores stale takeover claims left by dead processes", async (): Promise<void> => {
    const root = createTemp();
    const dead = startChild("process.exit(0);", {});
    const deadPid = dead.child.pid;
    await dead.done;
    if (deadPid === undefined) throw new Error("Missing child pid");
    const lockDirectory = path.join(root, ".agents", ".local", "nano-flow.lock");
    mkdirSync(lockDirectory, { recursive: true });
    writeFileSync(
      path.join(lockDirectory, "owner.json"),
      JSON.stringify({ pid: deadPid, token: "dead" }),
    );
    const claimsDirectory = path.join(root, ".agents", ".local", "nano-flow.lock-claims");
    mkdirSync(claimsDirectory, { recursive: true });
    const deadClaim = path.join(
      claimsDirectory,
      `claim-${"1".padStart(24, "0")}-${deadPid}-dead.json`,
    );
    writeFileSync(deadClaim, "");
    expect(withLock(root, (): string => "recovered")).toBe("recovered");
    expect(existsSync(deadClaim)).toBe(false);
    expect(existsSync(lockDirectory)).toBe(false);
  });

  test("refuses a symlinked .agents directory", (): void => {
    const root = createTemp();
    const external = createTemp();
    symlinkSync(external, path.join(root, ".agents"));
    expect((): string => withLock(root, (): string => "no")).toThrow(
      "Refusing to use non-directory workspace path",
    );
    expect(existsSync(path.join(external, ".local"))).toBe(false);
  });

  test("refuses a symlinked .agents/.local directory", (): void => {
    const root = createTemp();
    const external = createTemp();
    mkdirSync(path.join(root, ".agents"), { recursive: true });
    symlinkSync(external, path.join(root, ".agents", ".local"));
    expect((): string => withLock(root, (): string => "no")).toThrow(
      "Refusing to use non-directory workspace path",
    );
    expect(existsSync(path.join(external, "nano-flow.lock"))).toBe(false);
  });

  test("refuses a symlinked workspace root", (): void => {
    const real = createTemp();
    const parent = createTemp();
    const link = path.join(parent, "link");
    symlinkSync(real, link);
    expect((): string => withLock(link, (): string => "no")).toThrow(
      "Refusing to use non-directory workspace path",
    );
    expect(existsSync(path.join(real, ".agents"))).toBe(false);
  });
});
