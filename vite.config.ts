import { defineConfig, type Plugin } from "vite-plus";

const stripScriptShebang = (): Plugin => ({
  name: "nf-strip-script-shebang",
  enforce: "pre",
  transform: (source: string, id: string): null | string => {
    if (!id.includes("/skills/") || !id.endsWith(".mjs") || !source.startsWith("#!")) return null;
    return source.replace(/^#![^\n]*\n/u, "");
  },
});

// 随包第三方 skill 原样分发，不参与格式化与 lint。
const VENDOR_SKILL_IGNORES = [
  "skills/diagram-design/**",
  "skills/hallmark/**",
  "skills/in-your-own-words/**",
  "skills/ponytail*/**",
  "skills/reframe/**",
  "skills/sharpen/**",
  "skills/show-me/**",
  "skills/writing-for-agents/**",
];

export default defineConfig({
  plugins: [stripScriptShebang()],
  lint: {
    ignorePatterns: VENDOR_SKILL_IGNORES,
  },
  fmt: {
    ignorePatterns: VENDOR_SKILL_IGNORES,
  },
  test: {
    include: ["src/**/*.spec.ts", "skills/**/scripts/*.test.mjs", "test/**/*.spec.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "skills/**/scripts/*.mjs"],
      exclude: [
        "src/**/*.spec.ts",
        "src/**/*.d.ts",
        "src/**/testing/**",
        "src/**/generated-skill-manifest.ts",
        "skills/**/scripts/*.test.mjs",
      ],
      excludeAfterRemap: true,
      reporter: ["text", "json", "html"],
      thresholds: {
        statements: 90,
        branches: 90,
        functions: 90,
        lines: 90,
      },
    },
  },
});
