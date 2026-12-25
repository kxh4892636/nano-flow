import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { encodeToken, type DreamToken } from "./token";

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;
const MAX_TEXT_PROBE = 8192;

export interface SourceRecord {
  readonly line: string;
  readonly byteEnd?: number;
  readonly prefixEnd?: number;
  readonly timestampMs?: number;
  readonly seq?: number;
}

export interface ParsedSource {
  readonly format: "jsonl" | "zstd-jsonl" | "unknown";
  readonly bytes: number;
  readonly records: readonly SourceRecord[];
  readonly tornTailBytes: number;
  readonly invalidRecords: number;
  readonly emptyLines: number;
  readonly buffer: Buffer;
  readonly decompressed: Buffer | null;
}

const DSH_SUPPORTED_VERSION = 4;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ZstdFrame {
  readonly frame: Buffer;
  readonly start: number;
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

const parseTimestamp = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value >= 1e11) return value;
    if (value >= 1e9) return value * 1000;
    return undefined;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
};

const extractMeta = (line: string): { timestampMs?: number; seq?: number } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  let timestampMs: number | undefined;
  for (const key of ["timestamp", "ts", "time", "createdAt", "created_at"]) {
    timestampMs = parseTimestamp(record[key]);
    if (timestampMs !== undefined) break;
  }
  const seqRaw = record["seq"];
  const seq =
    typeof seqRaw === "number" && Number.isInteger(seqRaw) && seqRaw >= 0 ? seqRaw : undefined;
  return {
    ...(timestampMs === undefined ? {} : { timestampMs }),
    ...(seq === undefined ? {} : { seq }),
  };
};

export const splitZstdFrames = (
  buffer: Buffer,
): { frames: readonly ZstdFrame[]; tornTailBytes: number } => {
  const frames: ZstdFrame[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer.length - offset < 4) return { frames, tornTailBytes: buffer.length - offset };
    const magic = buffer.readUInt32LE(offset);
    if ((magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC) {
      if (buffer.length - offset < 8) return { frames, tornTailBytes: buffer.length - offset };
      const size = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + size;
      if (end > buffer.length) return { frames, tornTailBytes: buffer.length - offset };
      frames.push({ frame: buffer.subarray(offset, end), start: offset });
      offset = end;
      continue;
    }
    if (magic !== ZSTD_MAGIC) return { frames, tornTailBytes: buffer.length - offset };
    const start = offset;
    let cursor = offset + 4;
    if (cursor >= buffer.length) return { frames, tornTailBytes: buffer.length - start };
    const descriptor = buffer[cursor] ?? 0;
    cursor += 1;
    const contentSizeFlag = (descriptor >> 6) & 3;
    const singleSegment = (descriptor >> 5) & 1;
    const checksumFlag = (descriptor >> 2) & 1;
    const dictionaryFlag = descriptor & 3;
    if (singleSegment === 0) cursor += 1;
    cursor += [0, 1, 2, 4][dictionaryFlag] ?? 0;
    cursor +=
      contentSizeFlag === 0
        ? singleSegment === 1
          ? 1
          : 0
        : contentSizeFlag === 1
          ? 2
          : contentSizeFlag === 2
            ? 4
            : 8;
    if (cursor > buffer.length) return { frames, tornTailBytes: buffer.length - start };
    let last = 0;
    while (last === 0) {
      if (cursor + 3 > buffer.length) return { frames, tornTailBytes: buffer.length - start };
      const header =
        (buffer[cursor] ?? 0) |
        ((buffer[cursor + 1] ?? 0) << 8) |
        ((buffer[cursor + 2] ?? 0) << 16);
      cursor += 3;
      last = header & 1;
      const blockType = (header >> 1) & 3;
      const blockSize = header >> 3;
      if (blockType === 3) return { frames, tornTailBytes: buffer.length - start };
      cursor += blockType === 1 ? 1 : blockSize;
      if (cursor > buffer.length) return { frames, tornTailBytes: buffer.length - start };
    }
    if (checksumFlag === 1) cursor += 4;
    if (cursor > buffer.length) return { frames, tornTailBytes: buffer.length - start };
    frames.push({ frame: buffer.subarray(start, cursor), start });
    offset = cursor;
  }
  return { frames, tornTailBytes: 0 };
};

const parseLines = (
  data: Buffer,
  baseOffset: number,
  byteEndMode: "file" | "decompressed",
  records: SourceRecord[],
): { tornTailBytes: number; invalidRecords: number; emptyLines: number } => {
  let lineStart = 0;
  let invalidRecords = 0;
  let emptyLines = 0;
  let cursor = 0;
  while (cursor < data.length) {
    const newline = data.indexOf(0x0a, cursor);
    if (newline === -1) break;
    const end = newline + 1;
    let lineEnd = newline;
    if (lineEnd > lineStart && data[lineEnd - 1] === 0x0d) lineEnd -= 1;
    const line = data.toString("utf8", lineStart, lineEnd);
    if (line.trim() === "") {
      emptyLines += 1;
      lineStart = end;
      cursor = end;
      continue;
    }
    try {
      JSON.parse(line);
    } catch {
      invalidRecords += 1;
      lineStart = data.length;
      cursor = data.length;
      break;
    }
    const absoluteEnd = baseOffset + end;
    records.push({
      line,
      ...(byteEndMode === "file" ? { byteEnd: absoluteEnd } : { prefixEnd: absoluteEnd }),
      ...extractMeta(line),
    });
    lineStart = end;
    cursor = end;
  }
  const remaining = data.length - lineStart;
  return { tornTailBytes: remaining, invalidRecords, emptyLines };
};

export const parseJsonlBuffer = (buffer: Buffer): ParsedSource => {
  const records: SourceRecord[] = [];
  const { tornTailBytes, invalidRecords, emptyLines } = parseLines(buffer, 0, "file", records);
  return {
    format: "jsonl",
    bytes: buffer.length,
    records,
    tornTailBytes,
    invalidRecords,
    emptyLines,
    buffer,
    decompressed: null,
  };
};

export const parseZstdJsonlBuffer = (buffer: Buffer): ParsedSource => {
  const { frames, tornTailBytes: splitTail } = splitZstdFrames(buffer);
  const chunks: Buffer[] = [];
  let tornTailBytes = splitTail;
  for (const { frame, start } of frames) {
    const magic = frame.length >= 4 ? frame.readUInt32LE(0) : 0;
    if ((magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC) continue;
    try {
      chunks.push(zstdDecompressSync(frame));
    } catch {
      tornTailBytes = buffer.length - start;
      break;
    }
  }
  const decompressed = Buffer.concat(chunks);
  const records: SourceRecord[] = [];
  const {
    tornTailBytes: lineTail,
    invalidRecords,
    emptyLines,
  } = parseLines(decompressed, 0, "decompressed", records);
  return {
    format: "zstd-jsonl",
    bytes: buffer.length,
    records,
    tornTailBytes: tornTailBytes + lineTail,
    invalidRecords,
    emptyLines,
    buffer,
    decompressed,
  };
};

export const isLikelyBinary = (buffer: Buffer): boolean => {
  const probe = buffer.subarray(0, Math.min(buffer.length, MAX_TEXT_PROBE));
  for (const byte of probe) {
    if (byte === 0) return true;
  }
  return false;
};

export type InspectResult =
  | {
      readonly status: "ready";
      readonly source: ParsedSource;
      readonly warnings: readonly string[];
    }
  | {
      readonly status: "missing" | "unreadable" | "unsupported" | "unavailable";
      readonly reason: string;
    };

export interface InspectOptions {
  readonly authorized?: boolean;
  readonly sessionId?: string;
}

type DshValidation =
  | { readonly ok: true; readonly source: ParsedSource }
  | { readonly ok: false; readonly reason: string };

const validateDshSource = (source: ParsedSource, sessionId: string | undefined): DshValidation => {
  if (source.invalidRecords > 0)
    return { ok: false, reason: "corrupt DSH session log: unparsable complete line" };
  if (source.emptyLines > 0) return { ok: false, reason: "corrupt DSH session log: empty line" };
  const headerRecord = source.records[0];
  if (headerRecord === undefined)
    return { ok: false, reason: "empty or header-less DSH session log" };
  let header: unknown;
  try {
    header = JSON.parse(headerRecord.line);
  } catch {
    return { ok: false, reason: "corrupt DSH session log: header is not valid JSON" };
  }
  if (!isRecord(header))
    return { ok: false, reason: "corrupt DSH session log: first line is not a JSON object" };
  if (header["type"] !== "session")
    return { ok: false, reason: "corrupt DSH session log: first line is not a session header" };
  const version = header["version"];
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version !== DSH_SUPPORTED_VERSION
  )
    return { ok: false, reason: `unsupported DSH session format version: ${String(version)}` };
  const id = header["id"];
  if (typeof id !== "string" || id === "")
    return { ok: false, reason: "corrupt DSH session log: header has no id" };
  if (sessionId !== undefined && id !== sessionId)
    return {
      ok: false,
      reason: `DSH session header id ${id} does not match selected session ${sessionId}`,
    };
  const createdAt = header["createdAt"];
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt))
    return { ok: false, reason: "corrupt DSH session log: header has no numeric createdAt" };
  const events: SourceRecord[] = [];
  for (let index = 1; index < source.records.length; index += 1) {
    const record = source.records[index];
    if (record === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(record.line);
    } catch {
      return { ok: false, reason: `corrupt DSH session log: unparsable event at line ${index}` };
    }
    if (!isRecord(parsed))
      return {
        ok: false,
        reason: `corrupt DSH session log: event at line ${index} is not a JSON object`,
      };
    const seq = parsed["seq"];
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0)
      return {
        ok: false,
        reason: `corrupt DSH session log: event at line ${index} has invalid seq`,
      };
    if (seq !== index - 1)
      return {
        ok: false,
        reason: `corrupt DSH session log: non-contiguous seq at line ${index} (expected ${index - 1}, got ${seq})`,
      };
    const time = parsed["time"];
    if (typeof time !== "number" || !Number.isFinite(time))
      return {
        ok: false,
        reason: `corrupt DSH session log: event seq ${seq} has no numeric time`,
      };
    events.push(record);
  }
  return { ok: true, source: { ...source, records: events } };
};

export const inspectSource = (
  agent: string,
  logPath: string,
  options: InspectOptions = {},
): InspectResult => {
  if (agent.toLowerCase() === "dsh" && options.authorized !== true) {
    return {
      status: "unavailable",
      reason:
        "DSH native log requires explicit read authorization: pass --read-session <session-id> with --plan and --agent",
    };
  }
  if (!path.isAbsolute(logPath)) {
    return { status: "unsupported", reason: "log path is not an absolute file path" };
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(logPath);
  } catch (error) {
    const code =
      error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
    if (code === "ENOENT")
      return { status: "missing", reason: `source file not found: ${logPath}` };
    return {
      status: "unreadable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat.isFile()) {
    return { status: "unsupported", reason: "log path is not a regular file" };
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(logPath);
  } catch (error) {
    return {
      status: "unreadable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const lower = logPath.toLowerCase();
  const zstdExt = lower.endsWith(".zst") || lower.endsWith(".zstd");
  const isDsh = agent.toLowerCase() === "dsh";
  let parsed: ParsedSource;
  let warnings: string[];
  if (zstdExt || (buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC)) {
    parsed = parseZstdJsonlBuffer(buffer);
    if (parsed.records.length === 0 && parsed.tornTailBytes >= buffer.length && buffer.length > 0) {
      return { status: "unreadable", reason: "zstd source has no readable frame" };
    }
    warnings = [];
    if (parsed.tornTailBytes > 0)
      warnings.push(`ignored torn tail of ${parsed.tornTailBytes} bytes`);
    if (parsed.invalidRecords > 0)
      warnings.push(
        `${parsed.invalidRecords} complete line is not valid JSON; parsing stopped at the first invalid line`,
      );
  } else {
    if (isLikelyBinary(buffer)) {
      return { status: "unsupported", reason: "binary source is not verifiable as text records" };
    }
    parsed = parseJsonlBuffer(buffer);
    warnings = [];
    if (parsed.tornTailBytes > 0)
      warnings.push(`ignored incomplete trailing line of ${parsed.tornTailBytes} bytes`);
    if (parsed.invalidRecords > 0)
      warnings.push(
        `${parsed.invalidRecords} complete line is not valid JSON; parsing stopped at the first invalid line`,
      );
  }
  if (isDsh) {
    const validated = validateDshSource(parsed, options.sessionId);
    if (!validated.ok) return { status: "unsupported", reason: validated.reason };
    return { status: "ready", source: validated.source, warnings };
  }
  return { status: "ready", source: parsed, warnings };
};

const recordEnd = (source: ParsedSource, record: SourceRecord): number =>
  source.format === "zstd-jsonl" ? (record.prefixEnd ?? 0) : (record.byteEnd ?? 0);

const sourceBytes = (source: ParsedSource): Buffer =>
  source.format === "zstd-jsonl" && source.decompressed !== null
    ? source.decompressed
    : source.buffer;

export const boundaryHashes = (
  source: ParsedSource,
  indices: readonly number[],
): ReadonlyMap<number, string> => {
  const sorted = [...new Set(indices)].sort((left: number, right: number): number => left - right);
  const targets = new Set(sorted);
  const result = new Map<number, string>();
  const hash = createHash("sha256");
  const bytes = sourceBytes(source);
  let cursor = 0;
  for (const index of sorted) {
    const record = source.records[index];
    if (record === undefined) continue;
    const end = recordEnd(source, record);
    if (end < cursor || end > bytes.length) continue;
    hash.update(bytes.subarray(cursor, end));
    cursor = end;
    if (targets.has(index)) {
      const copy = hash.copy();
      result.set(index, copy.digest("hex"));
    }
  }
  return result;
};

export const tokenForRecord = (
  source: ParsedSource,
  index: number,
  hash: string,
): {
  token: DreamToken;
  position: { records: number; bytes?: number; seq?: number };
  timestampMs?: number;
} => {
  const record = source.records[index];
  if (record === undefined) throw new Error(`Unknown record index: ${index}`);
  const records = index + 1;
  if (source.format === "zstd-jsonl") {
    return {
      token: { kind: "zstd", records, hash },
      position: { records, ...(record.seq === undefined ? {} : { seq: record.seq }) },
      ...(record.timestampMs === undefined ? {} : { timestampMs: record.timestampMs }),
    };
  }
  const bytes = record.byteEnd ?? 0;
  return {
    token: { kind: "jsonl", records, bytes, hash },
    position: { records, bytes, ...(record.seq === undefined ? {} : { seq: record.seq }) },
    ...(record.timestampMs === undefined ? {} : { timestampMs: record.timestampMs }),
  };
};

export type VerifyResult =
  | { readonly ok: true; readonly recordIndex: number | null }
  | { readonly ok: false; readonly reason: string };

export const verifyBoundary = (source: ParsedSource, token: DreamToken): VerifyResult => {
  if (token.kind === "doc") return { ok: false, reason: "document token is not a source boundary" };
  if (token.kind === "raw") {
    if (token.bytes > source.bytes) return { ok: false, reason: "source is truncated" };
    const hash = sha256(source.buffer.subarray(0, token.bytes));
    return hash === token.hash
      ? { ok: true, recordIndex: null }
      : { ok: false, reason: "source prefix hash mismatch" };
  }
  const expectedKind = source.format === "zstd-jsonl" ? "zstd" : "jsonl";
  if (token.kind !== expectedKind) {
    return {
      ok: false,
      reason: `token kind ${token.kind} does not match source format ${source.format}`,
    };
  }
  if (token.records === 0) return { ok: false, reason: "boundary has no records" };
  if (token.records > source.records.length) {
    return { ok: false, reason: "source is truncated before the recorded boundary" };
  }
  const index = token.records - 1;
  const record = source.records[index];
  if (record === undefined) return { ok: false, reason: "boundary record is missing" };
  if (token.kind === "jsonl" && token.bytes !== (record.byteEnd ?? -1)) {
    return { ok: false, reason: "boundary byte offset does not match record boundary" };
  }
  const bytes = sourceBytes(source);
  const end = recordEnd(source, record);
  if (end > bytes.length) return { ok: false, reason: "source is truncated at boundary" };
  const hash = sha256(bytes.subarray(0, end));
  if (hash !== token.hash) return { ok: false, reason: "source prefix hash mismatch" };
  return { ok: true, recordIndex: index };
};

export const boundaryTokenString = (source: ParsedSource, index: number, hash: string): string =>
  encodeToken(tokenForRecord(source, index, hash).token);
