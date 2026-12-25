import path from "node:path";
import { describe, expect, test } from "vite-plus/test";
import type { InvocationContext } from "../../cli/types";
import { resolveSkillTargetRoot } from "./skill-target";

const context = (
  cwd = "/workspace",
  env: Readonly<Record<string, string | undefined>> = { HOME: "/home/user" },
): InvocationContext => ({
  cwd,
  env,
  signal: new AbortController().signal,
  stdin: { readLine: async (): Promise<null> => null },
  debug: false,
  dryRun: false,
});

describe("skill target resolution", (): void => {
  test("defaults to the workspace .agents/skills directory", (): void => {
    expect(resolveSkillTargetRoot({}, context())).toBe(path.resolve("/workspace/.agents/skills"));
  });

  test("resolves an explicit --target against cwd", (): void => {
    expect(resolveSkillTargetRoot({ target: "custom/skills" }, context())).toBe(
      path.resolve("/workspace/custom/skills"),
    );
    expect(resolveSkillTargetRoot({ target: "/abs/skills" }, context())).toBe(
      path.resolve("/abs/skills"),
    );
  });

  test("shares ~/.agents/skills between dsh and codex and limits DSH_AGENTS_HOME to dsh", (): void => {
    const shared = path.resolve("/home/user/.agents/skills");
    expect(resolveSkillTargetRoot({ agent: "dsh" }, context())).toBe(shared);
    expect(resolveSkillTargetRoot({ agent: "codex" }, context())).toBe(shared);
    const overridden = context("/workspace", {
      DSH_AGENTS_HOME: "/data/agents",
      HOME: "/home/user",
    });
    expect(resolveSkillTargetRoot({ agent: "dsh" }, overridden)).toBe(
      path.resolve("/data/agents/skills"),
    );
    expect(resolveSkillTargetRoot({ agent: "codex" }, overridden)).toBe(shared);
    const emptyOverride = context("/workspace", { DSH_AGENTS_HOME: "", HOME: "/home/user" });
    expect(resolveSkillTargetRoot({ agent: "dsh" }, emptyOverride)).toBe(shared);
  });

  test("resolves claude-code to ~/.claude/skills with CLAUDE_CONFIG_DIR override", (): void => {
    expect(resolveSkillTargetRoot({ agent: "claude-code" }, context())).toBe(
      path.resolve("/home/user/.claude/skills"),
    );
    const overridden = context("/workspace", {
      CLAUDE_CONFIG_DIR: "/config/claude",
      HOME: "/home/user",
    });
    expect(resolveSkillTargetRoot({ agent: "claude-code" }, overridden)).toBe(
      path.resolve("/config/claude/skills"),
    );
  });

  test("uses USERPROFILE when HOME is absent", (): void => {
    const windows = context("/workspace", { USERPROFILE: "C:/Users/user" });
    expect(resolveSkillTargetRoot({ agent: "dsh" }, windows)).toBe(
      path.resolve("C:/Users/user/.agents/skills"),
    );
  });

  test("rejects --target with --agent and unknown agents", (): void => {
    expect(() => resolveSkillTargetRoot({ target: "x", agent: "dsh" }, context())).toThrow(
      "either --target or --agent",
    );
    expect(() => resolveSkillTargetRoot({ agent: "unknown" }, context())).toThrow(
      "Unknown skill agent: unknown. Use one of: dsh, codex, claude-code",
    );
  });
});
