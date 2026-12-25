import { createHash } from "node:crypto";
import { describe, expect, test } from "vite-plus/test";
import { builtinModules } from "./discover";

describe("builtin discovery", (): void => {
  test("returns every eagerly discovered command through a factory", (): void => {
    const commands = builtinModules.map((factory) => factory());
    const names = commands.map(({ name }) => name);
    expect(names.sort()).toEqual([
      "anki",
      "check",
      "domain",
      "dream",
      "fixture",
      "migrate",
      "note",
      "plan",
      "self",
    ]);
    expect(commands.every(({ kind }) => kind === "group" || kind === "command")).toBe(true);
  });

  test("keeps the complete shipped command contract stable", (): void => {
    const commands = builtinModules.map((factory) => factory());
    const contract = JSON.stringify(commands);
    expect(createHash("sha256").update(contract).digest("hex")).toBe(
      "3d5bd35a3fd8b55811f8a7a895ee02da1587da6e87807b6b33f9c290dee8f6f1",
    );
  });
});
