import { existsSync, readdirSync, readFileSync, statSync, type Dirent, type Stats } from "node:fs";
import path from "node:path";

export type BrokenReason = "missing" | "outside" | "private";

export interface PathMove {
  readonly from: string;
  readonly to: string;
}

export interface LinkRewrite {
  readonly line: number;
  readonly from: string;
  readonly to: string;
}

export interface BrokenLink {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly reason: BrokenReason;
}

export interface LinkChange {
  readonly path: string;
  readonly newFile: string;
  readonly before: string;
  readonly after: string;
  readonly rewrites: readonly LinkRewrite[];
}

export interface RewriteReport {
  readonly changes: readonly LinkChange[];
  readonly checked: number;
  readonly broken: readonly BrokenLink[];
  readonly newBroken: readonly BrokenLink[];
}

export interface RewriteOptions {
  readonly file: string;
  readonly newFile?: string;
  readonly moves: readonly PathMove[];
  readonly root?: string;
  readonly exists?: (absolute: string) => boolean;
}

export interface RewriteResult {
  readonly content: string;
  readonly changed: boolean;
  readonly rewrites: readonly LinkRewrite[];
}

export interface LinkCheck {
  readonly checked: number;
  readonly broken: readonly BrokenLink[];
}

export interface WorkspaceLinkOptions {
  readonly files?: readonly string[];
  readonly dirs?: readonly string[];
  readonly applied?: boolean;
}

export interface ResolvedLinkTarget {
  readonly path: string;
  readonly suffix: string;
}

interface LinkOccurrence {
  readonly kind: "inline" | "reference-definition" | "reference-use";
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly labelStart: number;
  readonly labelEnd: number;
  readonly target: string | undefined;
  readonly absoluteTarget: string | undefined;
  readonly referenceId: string | undefined;
  readonly image: boolean;
  readonly line: number;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Edit extends Span {
  readonly replacement: string;
}

const excludedDirectories = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-ssr",
  "coverage",
  ".temp",
  ".tmp",
  ".worktrees",
  ".hallmark",
  ".cache",
  "test-results",
]);

const pathUnsafe = /[^!-~]|["%<>[\]\\^`{|}]/gu;
const schemePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

const encodeMarkdownChar = (char: string): string =>
  char.charCodeAt(0) > 0x7f
    ? char
    : `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;

// 与 dsh linkTarget 同口径：中文保留可读，仅转义会破坏 Markdown 链接的 ASCII 字符。
export const encodeLinkPath = (value: string): string =>
  value.replace(pathUnsafe, encodeMarkdownChar);

export const decodeLinkPath = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

export const resolveLinkTarget = (rawTarget: string): ResolvedLinkTarget | null => {
  let target = rawTarget.trim();
  if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
  if (target === "" || target.startsWith("#") || target.startsWith("/")) return null;
  if (schemePattern.test(target)) return null;
  if (/[<>{}]|\$\{/u.test(target)) return null;
  const split = target.search(/[?#]/u);
  const pathPart = split === -1 ? target : target.slice(0, split);
  if (pathPart === "") return null;
  const suffix = split === -1 ? "" : target.slice(split);
  return { path: decodeLinkPath(pathPart), suffix };
};

const isWithin = (base: string, target: string): boolean =>
  target === base || target.startsWith(`${base}${path.sep}`);

const relativePosix = (root: string, target: string): string =>
  path.relative(root, target).split(path.sep).join("/");

const isPrivatePath = (root: string, target: string): boolean => {
  const rel = relativePosix(root, target);
  if (rel === ".agents/.local" || rel.startsWith(".agents/.local/")) return true;
  return rel.startsWith(".agents/") && path.posix.basename(rel) === "log.md";
};

const isArtifactsPath = (root: string, target: string): boolean => {
  const rel = relativePosix(root, target);
  return rel.startsWith(".agents/") && rel.split("/").includes("artifacts");
};

const isExcludedScanPath = (root: string, target: string): boolean =>
  isPrivatePath(root, target) || isArtifactsPath(root, target);

const isOrdinarySkillDirectory = (root: string, target: string): boolean => {
  const parts = relativePosix(root, target).split("/");
  return (
    parts.length === 3 &&
    parts[0] === ".agents" &&
    parts[1] === "skills" &&
    !(parts[2] ?? "").startsWith("domain-")
  );
};

const defaultScopeRoots = [".agents/plans", ".agents/skills", ".agents/domains"] as const;
const rootRuleFiles = ["AGENTS.md"] as const;

const normalizeMoves = (base: string, moves: readonly PathMove[]): readonly PathMove[] =>
  moves
    .map((move) => ({ from: path.resolve(base, move.from), to: path.resolve(base, move.to) }))
    .filter((move) => move.from !== move.to)
    .sort((left, right) => right.from.length - left.from.length);

const mapMoved = (target: string, moves: readonly PathMove[]): string => {
  for (const move of moves)
    if (isWithin(move.from, target)) return `${move.to}${target.slice(move.from.length)}`;
  return target;
};

const reverseMoved = (target: string, moves: readonly PathMove[]): string => {
  const candidates = moves.filter((move) => isWithin(move.to, target));
  if (candidates.length === 0) return target;
  const longest = Math.max(...candidates.map((move) => move.to.length));
  const best = candidates.filter((move) => move.to.length === longest);
  if (best.length > 1)
    throw new Error(
      `Ambiguous reverse move for ${target}; plan link rewrites before moving instead`,
    );
  const move = best[0]!;
  return `${move.from}${target.slice(move.to.length)}`;
};

const maskRange = (chars: string[], start: number, end: number): void => {
  for (let index = start; index < end && index < chars.length; index += 1)
    if (chars[index] !== "\n") chars[index] = " ";
};

const maskFrontmatter = (content: string, chars: string[]): void => {
  const open = /^(?:\uFEFF)?---\r?\n/u.exec(content);
  if (open === null) return;
  const close = /\r?\n---(?=\r?\n|$)/u.exec(content.slice(open[0].length));
  if (close === null) return;
  maskRange(chars, 0, open[0].length + close.index + close[0].length);
};

const maskFences = (content: string, chars: string[]): void => {
  let fence: { readonly char: string; readonly length: number } | undefined;
  let lineStart = 0;
  for (;;) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const line = content.slice(lineStart, lineEnd).replace(/\r$/u, "");
    if (fence === undefined) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (open !== null && !(open[1]!.startsWith("`") && open[2]!.includes("`"))) {
        fence = { char: open[1]![0]!, length: open[1]!.length };
        maskRange(chars, lineStart, lineEnd);
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
      maskRange(chars, lineStart, lineEnd);
      if (close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length)
        fence = undefined;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
};

// 行内代码按段落（空行分隔）配对等长反引号；未匹配的 run 保持字面量。
const maskInlineCode = (chars: string[]): void => {
  const masked = chars.join("");
  const paragraphEnd = (from: number): number => {
    for (let cursor = from; cursor < masked.length; cursor += 1) {
      if (masked[cursor] !== "\n") continue;
      let probe = cursor + 1;
      while (
        probe < masked.length &&
        (masked[probe] === " " || masked[probe] === "\t" || masked[probe] === "\r")
      )
        probe += 1;
      if (probe >= masked.length || masked[probe] === "\n") return cursor;
      const nextLineEnd = masked.indexOf("\n", probe);
      const nextLine = masked.slice(probe, nextLineEnd === -1 ? masked.length : nextLineEnd);
      if (/^ {0,3}#{1,6}(?:[ \t]|$)/u.test(nextLine)) return cursor;
    }
    return masked.length;
  };
  let index = 0;
  while (index < masked.length) {
    if (masked[index] !== "`") {
      index += 1;
      continue;
    }
    let runEnd = index;
    while (masked[runEnd] === "`") runEnd += 1;
    const length = runEnd - index;
    const limit = paragraphEnd(runEnd);
    let search = runEnd;
    let close = -1;
    while (search < limit) {
      if (masked[search] !== "`") {
        search += 1;
        continue;
      }
      let candidateEnd = search;
      while (masked[candidateEnd] === "`") candidateEnd += 1;
      if (candidateEnd - search === length) {
        close = candidateEnd;
        break;
      }
      search = candidateEnd;
    }
    if (close === -1) {
      index = runEnd;
      continue;
    }
    maskRange(chars, index, close);
    index = close;
  }
};

const maskComments = (chars: string[]): void => {
  const masked = chars.join("");
  for (const match of masked.matchAll(/<!--[\s\S]*?-->/gu)) {
    const start = match.index ?? 0;
    maskRange(chars, start, start + match[0].length);
  }
};

const maskNonLinks = (content: string): string => {
  const chars = content.split("");
  maskFrontmatter(content, chars);
  maskFences(content, chars);
  maskInlineCode(chars);
  maskComments(chars);
  return chars.join("");
};

const inlineLinkSpans = (masked: string): readonly Span[] => {
  const spans: Span[] = [];
  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] !== "[") continue;
    let close = index + 1;
    while (close < masked.length && masked[close] !== "]" && masked[close] !== "\n") close += 1;
    if (masked[close] !== "]" || masked[close + 1] !== "(") continue;
    let cursor = close + 2;
    while (masked[cursor] === " " || masked[cursor] === "\t") cursor += 1;
    let start = cursor;
    let end = cursor;
    if (masked[cursor] === "<") {
      const angle = masked.indexOf(">", cursor + 1);
      if (angle === -1 || masked.slice(cursor, angle).includes("\n")) continue;
      start = cursor + 1;
      end = angle;
      cursor = angle + 1;
    } else {
      let depth = 0;
      while (cursor < masked.length && masked[cursor] !== "\n") {
        const char = masked[cursor];
        if (char === "(") depth += 1;
        else if (char === ")") {
          if (depth === 0) break;
          depth -= 1;
        } else if ((char === " " || char === "\t") && depth === 0) break;
        cursor += 1;
      }
      end = cursor;
    }
    while (cursor < masked.length && masked[cursor] !== ")" && masked[cursor] !== "\n") cursor += 1;
    if (masked[cursor] !== ")" || end <= start) continue;
    spans.push({ start, end });
    index = cursor;
  }
  return spans;
};

const referenceSpans = (masked: string, inline: readonly Span[]): readonly Span[] => {
  const spans: Span[] = [];
  for (const match of masked.matchAll(/^ {0,3}\[[^\]\n]+\]:[ \t]*(<[^>\n]*>|\S+)/gmu)) {
    const token = match[1] ?? "";
    const offset = (match.index ?? 0) + match[0].length - token.length;
    const start = token.startsWith("<") ? offset + 1 : offset;
    const end = token.startsWith("<") ? offset + token.length - 1 : offset + token.length;
    if (end <= start) continue;
    if (inline.some((span) => span.start < end && span.end > start)) continue;
    spans.push({ start, end });
  }
  return spans;
};

const linkSpans = (content: string): readonly Span[] => {
  const masked = maskNonLinks(content);
  const inline = inlineLinkSpans(masked);
  return [...inline, ...referenceSpans(masked, inline)].sort(
    (left, right) => left.start - right.start,
  );
};

const computeLineStarts = (content: string): readonly number[] => {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1)
    if (content[index] === "\n") starts.push(index + 1);
  return starts;
};

const lineAt = (starts: readonly number[], offset: number): number => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
};

interface InlineCandidate {
  readonly fullStart: number;
  readonly fullEnd: number;
  readonly text: string;
  readonly target: string;
}

const existingReferenceLabels = (content: string): Set<string> => {
  const labels = new Set<string>();
  for (const match of content.matchAll(/^ {0,3}\[([^\]\n]+)\]:/gmu))
    labels.add((match[1] ?? "").trim().toLowerCase());
  return labels;
};

export const compactDuplicateInlineLinks = (
  content: string,
): { readonly content: string; readonly changed: boolean } => {
  const masked = maskNonLinks(content);
  const boundary = /^## (?:相关|追踪 Note)[ \t]*$/mu.exec(masked);
  const relatedStart = boundary?.index ?? Number.POSITIVE_INFINITY;
  const candidates: InlineCandidate[] = [];
  for (const span of inlineLinkSpans(masked)) {
    if (span.start >= relatedStart || masked[span.end] !== ")") continue;
    let openParen = span.start - 1;
    while (openParen >= 0 && (masked[openParen] === " " || masked[openParen] === "\t"))
      openParen -= 1;
    if (masked[openParen] !== "(" || masked[openParen - 1] !== "]") continue;
    const closeBracket = openParen - 1;
    let openBracket = closeBracket - 1;
    while (openBracket >= 0 && masked[openBracket] !== "[" && masked[openBracket] !== "\n")
      openBracket -= 1;
    if (masked[openBracket] !== "[" || openBracket + 1 >= closeBracket) continue;
    if (openBracket > 0 && masked[openBracket - 1] === "!") continue;
    const text = content.slice(openBracket + 1, closeBracket);
    if (/[[\]\n]/u.test(text)) continue;
    candidates.push({
      fullStart: openBracket,
      fullEnd: span.end + 1,
      text,
      target: content.slice(span.start, span.end),
    });
  }
  const counts = new Map<string, number>();
  for (const candidate of candidates)
    counts.set(candidate.target, (counts.get(candidate.target) ?? 0) + 1);
  const chosen = candidates.filter((candidate) => (counts.get(candidate.target) ?? 0) >= 2);
  if (chosen.length === 0) return { content, changed: false };
  const labels = existingReferenceLabels(content);
  const labelByTarget = new Map<string, string>();
  const definitions: string[] = [];
  let nextLabel = 1;
  for (const candidate of chosen) {
    if (labelByTarget.has(candidate.target)) continue;
    while (labels.has(String(nextLabel))) nextLabel += 1;
    const label = String(nextLabel);
    labels.add(label);
    labelByTarget.set(candidate.target, label);
    definitions.push(`[${label}]: ${candidate.target}`);
    nextLabel += 1;
  }
  let next = content;
  for (const candidate of [...chosen].sort((left, right) => right.fullStart - left.fullStart)) {
    const label = labelByTarget.get(candidate.target)!;
    next = `${next.slice(0, candidate.fullStart)}[${candidate.text}][${label}]${next.slice(candidate.fullEnd)}`;
  }
  const block = definitions.join("\n");
  const heading = /^## (?:相关|追踪 Note)[ \t]*$/mu.exec(maskNonLinks(next));
  if (heading !== null) {
    let prefix = next.slice(0, heading.index);
    if (prefix !== "" && !prefix.endsWith("\n\n"))
      prefix = prefix.endsWith("\n") ? `${prefix}\n` : `${prefix}\n\n`;
    next = `${prefix}${block}\n\n${next.slice(heading.index)}`;
  } else {
    next = next.endsWith("\n") ? `${next}\n${block}\n` : `${next}\n\n${block}\n`;
  }
  return { content: next, changed: next !== content };
};

interface ReferenceDefinitionInfo {
  readonly id: string;
  readonly label: string;
  readonly target: string;
  readonly absoluteTarget: string | undefined;
  readonly labelStart: number;
  readonly labelEnd: number;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly line: number;
}

const normalizeReferenceId = (value: string): string =>
  value.trim().replace(/\s+/gu, " ").toLowerCase();

const absoluteLinkTarget = (file: string, raw: string): string | undefined => {
  const parsed = resolveLinkTarget(raw);
  if (parsed === null) return undefined;
  return path.resolve(path.dirname(path.resolve(file)), parsed.path);
};

const parseReferenceDefinitions = (
  content: string,
  masked: string,
  file: string,
  starts: readonly number[],
): {
  readonly map: Map<string, ReferenceDefinitionInfo>;
  readonly list: ReferenceDefinitionInfo[];
} => {
  const map = new Map<string, ReferenceDefinitionInfo>();
  const list: ReferenceDefinitionInfo[] = [];
  for (const match of masked.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*(<[^>\n]*>|\S+)/gmu)) {
    const lineStart = match.index ?? 0;
    const label = match[1] ?? "";
    const token = match[2] ?? "";
    if (label === "" || token === "") continue;
    const offset = lineStart + match[0].length - token.length;
    const angle = token.startsWith("<") && token.endsWith(">");
    const targetStart = angle ? offset + 1 : offset;
    const targetEnd = angle ? offset + token.length - 1 : offset + token.length;
    const target = content.slice(targetStart, targetEnd);
    const labelStart = lineStart + match[0].indexOf("[") + 1;
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const id = normalizeReferenceId(label);
    const definition: ReferenceDefinitionInfo = {
      id,
      label,
      target,
      absoluteTarget: absoluteLinkTarget(file, target),
      labelStart,
      labelEnd: labelStart + label.length,
      lineStart,
      lineEnd,
      line: lineAt(starts, lineStart),
    };
    list.push(definition);
    if (!map.has(id)) map.set(id, definition);
  }
  return { map, list };
};

const scanLinkOccurrences = (
  content: string,
  masked: string,
  file: string,
  definitions: Map<string, ReferenceDefinitionInfo>,
  definitionLines: readonly ReferenceDefinitionInfo[],
  starts: readonly number[],
): LinkOccurrence[] => {
  const occurrences: LinkOccurrence[] = [];
  const inDefinitionLine = (offset: number): boolean =>
    definitionLines.some(
      (definition) => offset >= definition.lineStart && offset <= definition.lineEnd,
    );
  let index = 0;
  while (index < masked.length) {
    if (inDefinitionLine(index)) {
      index += 1;
      continue;
    }
    if (masked[index] !== "[" || (index > 0 && masked[index - 1] === "\\")) {
      index += 1;
      continue;
    }
    let close = index + 1;
    while (close < masked.length && masked[close] !== "]" && masked[close] !== "\n") close += 1;
    if (masked[close] !== "]") {
      index += 1;
      continue;
    }
    const label = content.slice(index + 1, close);
    if (label === "" || /[[\]\n]/u.test(label)) {
      index += 1;
      continue;
    }
    const image = index > 0 && masked[index - 1] === "!";
    const after = masked[close + 1];
    if (after === "(") {
      let cursor = close + 2;
      while (masked[cursor] === " " || masked[cursor] === "\t") cursor += 1;
      let targetStart = cursor;
      let targetEnd = cursor;
      let parsed = false;
      if (masked[cursor] === "<") {
        const angle = masked.indexOf(">", cursor + 1);
        if (angle !== -1 && !masked.slice(cursor, angle).includes("\n")) {
          targetStart = cursor + 1;
          targetEnd = angle;
          cursor = angle + 1;
          parsed = true;
        }
      } else {
        let depth = 0;
        while (cursor < masked.length && masked[cursor] !== "\n") {
          const char = masked[cursor];
          if (char === "(") depth += 1;
          else if (char === ")") {
            if (depth === 0) break;
            depth -= 1;
          } else if ((char === " " || char === "\t") && depth === 0) break;
          cursor += 1;
        }
        targetEnd = cursor;
        parsed = targetEnd > targetStart;
      }
      while (cursor < masked.length && masked[cursor] !== ")" && masked[cursor] !== "\n")
        cursor += 1;
      if (parsed && masked[cursor] === ")") {
        const target = content.slice(targetStart, targetEnd);
        occurrences.push({
          kind: "inline",
          start: index,
          end: cursor + 1,
          label,
          labelStart: index + 1,
          labelEnd: close,
          target,
          absoluteTarget: absoluteLinkTarget(file, target),
          referenceId: undefined,
          image,
          line: lineAt(starts, index),
        });
        index = cursor + 1;
        continue;
      }
    }
    if (after === "[") {
      let close2 = close + 2;
      while (close2 < masked.length && masked[close2] !== "]" && masked[close2] !== "\n")
        close2 += 1;
      if (masked[close2] === "]") {
        const idText = content.slice(close + 2, close2);
        const referenceId = normalizeReferenceId(idText === "" ? label : idText);
        const definition = definitions.get(referenceId);
        if (definition !== undefined) {
          occurrences.push({
            kind: "reference-use",
            start: index,
            end: close2 + 1,
            label,
            labelStart: index + 1,
            labelEnd: close,
            target: definition.target,
            absoluteTarget: definition.absoluteTarget,
            referenceId,
            image,
            line: lineAt(starts, index),
          });
          index = close2 + 1;
          continue;
        }
      }
    }
    const definition = definitions.get(normalizeReferenceId(label));
    if (definition !== undefined) {
      occurrences.push({
        kind: "reference-use",
        start: index,
        end: close + 1,
        label,
        labelStart: index + 1,
        labelEnd: close,
        target: definition.target,
        absoluteTarget: definition.absoluteTarget,
        referenceId: definition.id,
        image,
        line: lineAt(starts, index),
      });
      index = close + 1;
      continue;
    }
    index += 1;
  }
  return occurrences;
};

const collectLinkOccurrences = (
  content: string,
  options: { readonly file: string; readonly root?: string },
): readonly LinkOccurrence[] => {
  const file = path.resolve(options.file);
  const masked = maskNonLinks(content);
  const starts = computeLineStarts(content);
  const { map, list } = parseReferenceDefinitions(content, masked, file, starts);
  const definitions: LinkOccurrence[] = list.map((definition): LinkOccurrence => ({
    kind: "reference-definition",
    start: definition.lineStart,
    end: definition.lineEnd,
    label: definition.label,
    labelStart: definition.labelStart,
    labelEnd: definition.labelEnd,
    target: definition.target,
    absoluteTarget: definition.absoluteTarget,
    referenceId: definition.id,
    image: false,
    line: definition.line,
  }));
  const inline = scanLinkOccurrences(content, masked, file, map, list, starts);
  return [...definitions, ...inline].sort(
    (left: LinkOccurrence, right: LinkOccurrence): number => left.start - right.start,
  );
};

const applyLinkReplacements = (
  content: string,
  replacements: readonly {
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }[],
): string => {
  let next = content;
  for (const replacement of [...replacements].sort(
    (left, right): number => right.start - left.start,
  ))
    next = `${next.slice(0, replacement.start)}${replacement.replacement}${next.slice(replacement.end)}`;
  return next;
};

const resolveTargetSet = (root: string | undefined, targets: readonly string[]): Set<string> =>
  new Set(targets.map((target): string => path.resolve(root ?? process.cwd(), target)));

export const unwrapMarkdownLinks = (
  content: string,
  options: {
    readonly file: string;
    readonly root?: string;
    readonly targets: readonly string[];
  },
): { readonly content: string; readonly changed: boolean } => {
  const targets = resolveTargetSet(options.root, options.targets);
  const replacements: {
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }[] = [];
  for (const link of collectLinkOccurrences(content, options)) {
    if (link.image || link.absoluteTarget === undefined || !targets.has(link.absoluteTarget))
      continue;
    if (link.kind === "reference-definition") {
      const end = content.indexOf("\n", link.end);
      replacements.push({
        start: link.start,
        end: end === -1 ? content.length : end + 1,
        replacement: "",
      });
      continue;
    }
    replacements.push({ start: link.start, end: link.end, replacement: link.label });
  }
  const next = applyLinkReplacements(content, replacements);
  return { content: next, changed: next !== content };
};

export const relabelMarkdownLinks = (
  content: string,
  options: {
    readonly file: string;
    readonly root?: string;
    readonly targets: readonly string[];
    readonly from: string;
    readonly to: string;
  },
): { readonly content: string; readonly changed: boolean } => {
  const targets = resolveTargetSet(options.root, options.targets);
  const replacements: {
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }[] = [];
  for (const link of collectLinkOccurrences(content, options)) {
    if (link.kind === "reference-definition" || link.image) continue;
    if (link.absoluteTarget === undefined || !targets.has(link.absoluteTarget)) continue;
    if (link.label !== options.from) continue;
    if (link.kind === "reference-use" && link.referenceId === normalizeReferenceId(link.label)) {
      replacements.push({
        start: link.start,
        end: link.end,
        replacement: `[${options.to}][${link.label}]`,
      });
      continue;
    }
    replacements.push({
      start: link.labelStart,
      end: link.labelEnd,
      replacement: options.to,
    });
  }
  const next = applyLinkReplacements(content, replacements);
  return { content: next, changed: next !== content };
};

export const rewriteMarkdownLinks = (content: string, options: RewriteOptions): RewriteResult => {
  const file = path.resolve(options.file);
  const newFile = options.newFile === undefined ? file : path.resolve(options.newFile);
  const root = options.root === undefined ? undefined : path.resolve(options.root);
  const moves = normalizeMoves(options.root ?? process.cwd(), options.moves);
  const exists = options.exists ?? existsSync;
  const starts = computeLineStarts(content);
  const edits: Edit[] = [];
  const rewrites: LinkRewrite[] = [];
  for (const span of linkSpans(content)) {
    const raw = content.slice(span.start, span.end);
    const parsed = resolveLinkTarget(raw);
    if (parsed === null) continue;
    const oldTarget = path.resolve(path.dirname(file), parsed.path);
    if (root !== undefined && !isWithin(root, oldTarget)) continue;
    if (!exists(oldTarget)) continue;
    const mapped = mapMoved(oldTarget, moves);
    if (mapped === oldTarget && newFile === file) continue;
    let rel = path.relative(path.dirname(newFile), mapped).split(path.sep).join("/");
    if (rel === "") continue;
    if (parsed.path.endsWith("/")) rel = `${rel}/`;
    if (parsed.path.startsWith("./") && !rel.startsWith(".")) rel = `./${rel}`;
    const replacement = `${encodeLinkPath(rel)}${parsed.suffix}`;
    if (replacement === raw) continue;
    edits.push({ start: span.start, end: span.end, replacement });
    rewrites.push({ line: lineAt(starts, span.start), from: raw, to: replacement });
  }
  if (edits.length === 0) return { content, changed: false, rewrites: [] };
  let next = content;
  for (const edit of [...edits].reverse())
    next = `${next.slice(0, edit.start)}${edit.replacement}${next.slice(edit.end)}`;
  return { content: next, changed: true, rewrites };
};

const brokenReason = (
  root: string,
  target: string,
  exists: (absolute: string) => boolean,
): BrokenReason | undefined => {
  if (!isWithin(root, target)) return "outside";
  if (isPrivatePath(root, target)) return "private";
  return exists(target) ? undefined : "missing";
};

const inspectContent = (
  content: string,
  file: string,
  root: string,
  exists: (absolute: string) => boolean,
): LinkCheck => {
  const starts = computeLineStarts(content);
  const broken: BrokenLink[] = [];
  let checked = 0;
  for (const span of linkSpans(content)) {
    const raw = content.slice(span.start, span.end);
    const parsed = resolveLinkTarget(raw);
    if (parsed === null) continue;
    const target = path.resolve(path.dirname(file), parsed.path);
    checked += 1;
    const reason = brokenReason(root, target, exists);
    if (reason !== undefined)
      broken.push({ file, line: lineAt(starts, span.start), target: raw, reason });
  }
  return { checked, broken };
};

export const collectMarkdownFiles = (root: string, dirs?: readonly string[]): readonly string[] => {
  const absoluteRoot = path.resolve(root);
  const files = new Set<string>();
  const walk = (directory: string, defaultScope: boolean): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (excludedDirectories.has(entry.name) || isExcludedScanPath(absoluteRoot, full)) continue;
        if (defaultScope && isOrdinarySkillDirectory(absoluteRoot, full)) continue;
        walk(full, defaultScope);
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        !isExcludedScanPath(absoluteRoot, full)
      )
        files.add(full);
    }
  };
  if (dirs === undefined) {
    for (const relative of defaultScopeRoots) {
      const target = path.join(absoluteRoot, relative);
      let stat: Stats;
      try {
        stat = statSync(target);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(target, true);
      else if (stat.isFile() && target.endsWith(".md") && !isExcludedScanPath(absoluteRoot, target))
        files.add(target);
    }
    for (const relative of rootRuleFiles) {
      const target = path.join(absoluteRoot, relative);
      try {
        if (statSync(target).isFile()) files.add(target);
      } catch {
        // Missing root rule files are optional.
      }
    }
  } else {
    for (const dir of dirs) {
      const target = path.resolve(absoluteRoot, dir);
      if (!isWithin(absoluteRoot, target))
        throw new Error(`Link scan path is outside workspace: ${dir}`);
      let stat: Stats;
      try {
        stat = statSync(target);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(target, false);
      else if (stat.isFile() && target.endsWith(".md") && !isExcludedScanPath(absoluteRoot, target))
        files.add(target);
    }
  }
  return [...files].sort();
};

const resolveScanFiles = (root: string, options: WorkspaceLinkOptions): readonly string[] => {
  if (options.files !== undefined)
    return options.files
      .map((file) => {
        const target = path.resolve(root, file);
        if (!isWithin(root, target))
          throw new Error(`Link scan path is outside workspace: ${file}`);
        return target;
      })
      .filter((file) => file.endsWith(".md") && !isExcludedScanPath(root, file));
  return collectMarkdownFiles(root, options.dirs);
};

export const validateMarkdownLinks = (
  root: string,
  options: WorkspaceLinkOptions = {},
): LinkCheck => {
  const absoluteRoot = path.resolve(root);
  const broken: BrokenLink[] = [];
  let checked = 0;
  for (const file of resolveScanFiles(absoluteRoot, options)) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const result = inspectContent(content, file, absoluteRoot, existsSync);
    checked += result.checked;
    broken.push(...result.broken);
  }
  return { checked, broken };
};

export const rewriteWorkspaceLinks = (
  root: string,
  moves: readonly PathMove[],
  options: WorkspaceLinkOptions = {},
): RewriteReport => {
  const absoluteRoot = path.resolve(root);
  const resolvedMoves = normalizeMoves(absoluteRoot, moves);
  const applied = options.applied === true;
  if (applied && new Set(resolvedMoves.map((move) => move.to)).size !== resolvedMoves.length)
    throw new Error(
      "applied mode requires unique move targets; plan link rewrites before moving instead",
    );
  const forward = (target: string): string => mapMoved(target, resolvedMoves);
  const existsBefore = (target: string): boolean =>
    applied ? existsSync(forward(target)) : existsSync(target);
  const existsAfter = (target: string): boolean => {
    const destinations = resolvedMoves.filter((move) => isWithin(move.to, target));
    if (destinations.length > 0) {
      if (destinations.some((move) => existsSync(`${move.from}${target.slice(move.to.length)}`)))
        return true;
      return existsSync(target);
    }
    if (resolvedMoves.some((move) => isWithin(move.from, target))) return false;
    return existsSync(target);
  };
  const changes: LinkChange[] = [];
  const broken: BrokenLink[] = [];
  const baseline = new Set<string>();
  let checked = 0;
  for (const current of resolveScanFiles(absoluteRoot, options)) {
    let before: string;
    try {
      before = readFileSync(current, "utf8");
    } catch {
      continue;
    }
    const file = applied ? reverseMoved(current, resolvedMoves) : current;
    const newFile = applied ? current : forward(current);
    for (const link of inspectContent(before, file, absoluteRoot, existsBefore).broken)
      baseline.add(`${newFile}|${link.target}`);
    const result = rewriteMarkdownLinks(before, {
      file,
      newFile,
      moves: resolvedMoves,
      root: absoluteRoot,
      exists: existsBefore,
    });
    const after = inspectContent(result.content, newFile, absoluteRoot, existsAfter);
    checked += after.checked;
    broken.push(...after.broken);
    if (result.changed)
      changes.push({
        path: current,
        newFile,
        before,
        after: result.content,
        rewrites: result.rewrites,
      });
  }
  const newBroken = broken.filter((link) => !baseline.has(`${link.file}|${link.target}`));
  return { changes, checked, broken, newBroken };
};
