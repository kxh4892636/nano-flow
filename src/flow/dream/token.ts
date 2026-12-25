export type DreamToken =
  | {
      readonly kind: "jsonl";
      readonly records: number;
      readonly bytes: number;
      readonly hash: string;
    }
  | { readonly kind: "zstd"; readonly records: number; readonly hash: string }
  | { readonly kind: "raw"; readonly bytes: number; readonly hash: string }
  | { readonly kind: "doc"; readonly hash: string };

const isNonNegInt = (value: string): boolean => /^(0|[1-9]\d*)$/u.test(value);
const isHash = (value: string): boolean => /^[0-9a-f]{64}$/u.test(value);
const toInt = (value: string): number => Number.parseInt(value, 10);

export const encodeToken = (token: DreamToken): string => {
  switch (token.kind) {
    case "jsonl":
      return `nf1.jsonl.${token.records}.${token.bytes}.${token.hash}`;
    case "zstd":
      return `nf1.zstd.${token.records}.${token.hash}`;
    case "raw":
      return `nf1.raw.${token.bytes}.${token.hash}`;
    case "doc":
      return `nf1.doc.${token.hash}`;
  }
};

export const parseToken = (value: string): DreamToken | undefined => {
  const parts = value.trim().split(".");
  if (parts[0] !== "nf1") return undefined;
  const kind = parts[1];
  if (kind === "doc" && parts.length === 3) {
    const hash = parts[2] ?? "";
    return isHash(hash) ? { kind: "doc", hash } : undefined;
  }
  if (kind === "raw" && parts.length === 4) {
    const bytes = parts[2] ?? "";
    const hash = parts[3] ?? "";
    return isNonNegInt(bytes) && isHash(hash)
      ? { kind: "raw", bytes: toInt(bytes), hash }
      : undefined;
  }
  if (kind === "zstd" && parts.length === 4) {
    const records = parts[2] ?? "";
    const hash = parts[3] ?? "";
    return isNonNegInt(records) && isHash(hash)
      ? { kind: "zstd", records: toInt(records), hash }
      : undefined;
  }
  if (kind === "jsonl" && parts.length === 5) {
    const records = parts[2] ?? "";
    const bytes = parts[3] ?? "";
    const hash = parts[4] ?? "";
    return isNonNegInt(records) && isNonNegInt(bytes) && isHash(hash)
      ? { kind: "jsonl", records: toInt(records), bytes: toInt(bytes), hash }
      : undefined;
  }
  return undefined;
};
