export const dreamStartMarker = "<!-- DREAM START -->";
export const dreamEndMarker = "<!-- DREAM END -->";

export type GuideAction = "create" | "append" | "append-block" | "none" | "conflict";

export interface GuideMergeResult {
  readonly action: GuideAction;
  readonly content: string;
  readonly reason?: string;
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

export const mergeGuide = (existing: string | null, guide: string): GuideMergeResult => {
  const body = guide.trim();
  if (body === "") return { action: "none", content: existing ?? "" };
  if (existing === null || existing.trim() === "") {
    return { action: "create", content: `${dreamStartMarker}\n${body}\n${dreamEndMarker}\n` };
  }
  const starts = occurrences(existing, dreamStartMarker);
  const ends = occurrences(existing, dreamEndMarker);
  if (starts === 0 && ends === 0) {
    const prefix = existing.endsWith("\n") ? existing : `${existing}\n`;
    return {
      action: "append",
      content: `${prefix}\n${dreamStartMarker}\n${body}\n${dreamEndMarker}\n`,
    };
  }
  const startIndex = existing.indexOf(dreamStartMarker);
  const endIndex = existing.indexOf(dreamEndMarker);
  if (starts !== 1 || ends !== 1 || endIndex < startIndex) {
    return {
      action: "conflict",
      content: existing,
      reason: "AGENTS.md has malformed or duplicate DREAM markers",
    };
  }
  const innerStart = startIndex + dreamStartMarker.length;
  const inner = existing.slice(innerStart, endIndex);
  if (inner.includes(body)) return { action: "none", content: existing };
  const nextInner = inner.trim() === "" ? `\n${body}\n` : `${inner.trimEnd()}\n\n${body}\n`;
  return {
    action: "append-block",
    content: `${existing.slice(0, innerStart)}${nextInner}${existing.slice(endIndex)}`,
  };
};
