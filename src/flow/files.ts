import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import path from "node:path";

const lockWaitMs = 25;
const lockTimeoutMs = 10_000;
const lockOwnerGraceMs = 2_000;
const ownerFileName = "owner.json";
const claimDirectoryName = "nano-flow.lock-claims";
const claimPattern = /^claim-(\d{24})-(\d+)-([0-9a-f-]+)\.json$/u;
const heldLocks = new Set<string>();

interface LockOwner {
  readonly pid: number;
  readonly token: string;
}

interface LockClaim {
  readonly file: string;
  readonly timestamp: bigint;
  readonly pid: number;
}

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

export const isMissingError = (error: unknown): boolean => errorCode(error) === "ENOENT";

export const lstatOrUndefined = (target: string): Stats | undefined => {
  try {
    return lstatSync(target);
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
};

export const safeSegment = (value: string): string => {
  if (
    value === "" ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    path.isAbsolute(value)
  ) {
    throw new Error(`Invalid path segment: ${JSON.stringify(value)}`);
  }
  return value;
};

export const atomicWrite = (file: string, content: string): void => {
  const target = path.resolve(file);
  const directory = path.dirname(target);
  mkdirSync(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    const descriptor = openSync(temporary, "wx", 0o666);
    try {
      const data = Buffer.from(content, "utf8");
      let offset = 0;
      while (offset < data.length) {
        offset += writeSync(descriptor, data, offset, data.length - offset);
      }
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};

const sleep = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

const ensureRealDirectory = (directory: string): void => {
  const stat = lstatOrUndefined(directory);
  if (stat === undefined) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use non-directory workspace path: ${directory}`);
  }
};

const ensureWorkspaceRoot = (root: string): void => {
  const stat = lstatOrUndefined(root);
  if (stat === undefined) {
    mkdirSync(root, { recursive: true });
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use non-directory workspace path: ${root}`);
  }
};

const processAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
};

const readLockOwner = (lockDirectory: string): LockOwner | undefined => {
  const ownerPath = path.join(lockDirectory, ownerFileName);
  const stat = lstatOrUndefined(ownerPath);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ownerPath, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const owner = parsed as { pid?: unknown; token?: unknown };
  if (typeof owner.pid !== "number" || typeof owner.token !== "string") return undefined;
  return { pid: owner.pid, token: owner.token };
};

const staleTarget = (lockDirectory: string): LockOwner | null | undefined => {
  const stat = lstatOrUndefined(lockDirectory);
  if (stat === undefined) return undefined;
  const owner = readLockOwner(lockDirectory);
  if (owner !== undefined) return processAlive(owner.pid) ? undefined : owner;
  return Date.now() - stat.mtimeMs > lockOwnerGraceMs ? null : undefined;
};

const listClaims = (claimsDirectory: string): LockClaim[] => {
  let names: string[];
  try {
    names = readdirSync(claimsDirectory);
  } catch (error) {
    if (isMissingError(error)) return [];
    throw error;
  }
  const claims: LockClaim[] = [];
  for (const name of names) {
    const match = claimPattern.exec(name);
    if (match === null) continue;
    const [, stamp, pid] = match;
    if (stamp === undefined || pid === undefined) continue;
    claims.push({
      file: path.join(claimsDirectory, name),
      timestamp: BigInt(stamp),
      pid: Number(pid),
    });
  }
  return claims;
};

const removeDeadClaims = (claims: readonly LockClaim[]): void => {
  for (const claim of claims) {
    if (!processAlive(claim.pid)) rmSync(claim.file, { force: true });
  }
};

const createClaim = (claimsDirectory: string): LockClaim => {
  const existing = listClaims(claimsDirectory);
  let timestamp = process.hrtime.bigint();
  for (const claim of existing) {
    if (claim.timestamp >= timestamp) timestamp = claim.timestamp + 1n;
  }
  const token = randomUUID();
  const stamp = timestamp.toString().padStart(24, "0");
  const file = path.join(claimsDirectory, `claim-${stamp}-${process.pid}-${token}.json`);
  closeSync(openSync(file, "wx"));
  return { file, timestamp, pid: process.pid };
};

const claimTurn = (claims: readonly LockClaim[], claim: LockClaim): "turn" | "wait" | "tie" => {
  const live = claims.filter((candidate: LockClaim): boolean => processAlive(candidate.pid));
  if (!live.some((candidate: LockClaim): boolean => candidate.file === claim.file)) return "tie";
  let minimum: bigint | undefined;
  for (const candidate of live) {
    if (minimum === undefined || candidate.timestamp < minimum) minimum = candidate.timestamp;
  }
  if (minimum === undefined || claim.timestamp > minimum) return "wait";
  const tied = live.filter((candidate: LockClaim): boolean => candidate.timestamp === minimum);
  return tied.length === 1 ? "turn" : "tie";
};

const withClaimTurn = <T>(claimsDirectory: string, startedAt: number, action: () => T): T => {
  let claim = createClaim(claimsDirectory);
  try {
    for (;;) {
      const claims = listClaims(claimsDirectory);
      removeDeadClaims(claims);
      const state = claimTurn(claims, claim);
      if (state === "turn") return action();
      if (state === "tie") {
        rmSync(claim.file, { force: true });
        claim = createClaim(claimsDirectory);
        continue;
      }
      if (Date.now() - startedAt >= lockTimeoutMs) {
        throw new Error(`Timed out waiting to reclaim workspace lock: ${claimsDirectory}`);
      }
      sleep(lockWaitMs);
    }
  } finally {
    rmSync(claim.file, { force: true });
  }
};

const takeOverLock = (
  lockDirectory: string,
  claimsDirectory: string,
  expected: LockOwner | null,
  startedAt: number,
): void => {
  ensureRealDirectory(claimsDirectory);
  mkdirSync(claimsDirectory, { recursive: true });
  withClaimTurn(claimsDirectory, startedAt, (): void => {
    const current = readLockOwner(lockDirectory);
    if (expected !== null) {
      if (current?.token !== expected.token || processAlive(current.pid)) return;
    } else {
      const stat = lstatOrUndefined(lockDirectory);
      if (
        current !== undefined ||
        stat === undefined ||
        Date.now() - stat.mtimeMs <= lockOwnerGraceMs
      ) {
        return;
      }
    }
    const tombstone = `${lockDirectory}.stale-${process.pid}-${randomUUID()}`;
    try {
      renameSync(lockDirectory, tombstone);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    rmSync(tombstone, { recursive: true, force: true });
  });
};

const releaseLock = (lockDirectory: string, token: string): void => {
  const owner = readLockOwner(lockDirectory);
  if (owner?.token !== token) return;
  const tombstone = `${lockDirectory}.release-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lockDirectory, tombstone);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  rmSync(tombstone, { recursive: true, force: true });
};

const acquireLock = (lockDirectory: string, claimsDirectory: string): string => {
  const startedAt = Date.now();
  for (;;) {
    try {
      mkdirSync(lockDirectory);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const target = staleTarget(lockDirectory);
      if (target !== undefined) {
        takeOverLock(lockDirectory, claimsDirectory, target, startedAt);
        continue;
      }
      if (Date.now() - startedAt >= lockTimeoutMs) {
        throw new Error(`Timed out waiting for workspace lock: ${lockDirectory}`);
      }
      sleep(lockWaitMs);
      continue;
    }
    const token = randomUUID();
    try {
      atomicWrite(
        path.join(lockDirectory, ownerFileName),
        `${JSON.stringify({ pid: process.pid, token })}\n`,
      );
    } catch (error) {
      rmSync(lockDirectory, { recursive: true, force: true });
      throw error;
    }
    return token;
  }
};

export const withLock = <T>(root: string, fn: () => T): T => {
  const resolvedRoot = path.resolve(root);
  ensureWorkspaceRoot(resolvedRoot);
  const agentsDirectory = path.join(resolvedRoot, ".agents");
  ensureRealDirectory(agentsDirectory);
  const localDirectory = path.join(agentsDirectory, ".local");
  ensureRealDirectory(localDirectory);
  mkdirSync(localDirectory, { recursive: true });
  const lockDirectory = path.join(localDirectory, "nano-flow.lock");
  const claimsDirectory = path.join(localDirectory, claimDirectoryName);
  if (heldLocks.has(lockDirectory)) return fn();
  const token = acquireLock(lockDirectory, claimsDirectory);
  heldLocks.add(lockDirectory);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockDirectory);
    releaseLock(lockDirectory, token);
  }
};
