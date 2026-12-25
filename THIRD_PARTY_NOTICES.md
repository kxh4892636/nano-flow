# Third-party notices

## anki-mcp-server

The `nnf anki` implementation is adapted from the tool layer of
[ankimcp/anki-mcp-server](https://github.com/ankimcp/anki-mcp-server), version 0.24.1 at commit
`8b82692`.

The adapted design includes the AnkiConnect client and action mappings, input and response
validation, and the media safety controls for MIME allowlisting, import-directory boundaries,
URL host/IP checks against server-side request forgery, and filename/path traversal prevention.
Nano Flow removes the NestJS and MCP transport layers while preserving those behavioral and safety
contracts in `packages/nano-flow/src/builtins/anki`.

anki-mcp-server is licensed under the MIT License, Copyright (c) 2026 Anatoly Tarnavsky. The full
license notice is included in [LICENSE](LICENSE).

## Bundled skills

Nano Flow bundles the following third-party skills under `skills/`. Each skill directory keeps its
upstream `LICENSE` and `SOURCE.md`; the latter records the source repository, subpath, pinned
commit, license, and any local differences. First-party skills (for example `nano-flow-cli`,
`kxh-flow`, `code-spec`, `learning`, `pretty-doc`, `dream`, `kaizen`, and `compress-notes`) are
covered by the package `LICENSE`.

### diagram-design

- Source: [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design), path
  `skills/diagram-design`, commit `aadb0331b392a43329d6bae45f5976e22a519a24` (2026-12-22).
- License: MIT, Copyright (c) 2025 Cathryn Lavery. Full text in
  [skills/diagram-design/LICENSE](skills/diagram-design/LICENSE).
- Bundled third-party content: icon and font material from Tabler Icons, Simple Icons,
  log-z/logos, Devicon, Instrument Serif, and one-off sources is recorded in
  [skills/diagram-design/THIRD_PARTY_LICENSES.md](skills/diagram-design/THIRD_PARTY_LICENSES.md).

### hallmark

- Source: [Nutlope/hallmark](https://github.com/Nutlope/hallmark), path `skills/hallmark`, commit
  `04977e15f3dfd6ee4b74c887dac3eb52665d6c92` (2026-11-11).
- License: MIT, Copyright (c) 2026 Hallmark contributors. Full text in
  [skills/hallmark/LICENSE](skills/hallmark/LICENSE).
- Local difference: removed the five `node:test` test files that conflict with the repository test
  runner; test fixtures under `scripts/fixtures/` are retained.

### in-your-own-words

- Source: [cursor/plugins](https://github.com/cursor/plugins), path
  `pstack/skills/in-your-own-words`, commit
  `8b41f6814e682e6c9614ab8537724a0dc72bdc3a` (2026-12-10).
- License: MIT, Copyright (c) 2026 Lauren Tan. Full text in
  [skills/in-your-own-words/LICENSE](skills/in-your-own-words/LICENSE).

### ponytail

- Source: [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), path
  `skills/ponytail`, commit `ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10` (2026-11-22).
- License: MIT, Copyright (c) 2026 DietrichGebert. Full text in
  [skills/ponytail/LICENSE](skills/ponytail/LICENSE).
- Local difference: removed the unsupported frontmatter fields `argument-hint` and `license`.

### ponytail-audit

- Source: [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), path
  `skills/ponytail-audit`, commit `ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10` (2026-11-22).
- License: MIT, Copyright (c) 2026 DietrichGebert. Full text in
  [skills/ponytail-audit/LICENSE](skills/ponytail-audit/LICENSE).
- Local difference: retained `disable-model-invocation: true` and `agents/openai.yaml` to limit the
  skill to manual invocation.

### ponytail-review

- Source: [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), path
  `skills/ponytail-review`, commit `c01848810e995f356b91dfcf5d1d24fa8c5dda67` (2026-12-14).
- License: MIT, Copyright (c) 2026 DietrichGebert. Full text in
  [skills/ponytail-review/LICENSE](skills/ponytail-review/LICENSE).

### reframe

- Source: [cursor/plugins](https://github.com/cursor/plugins), path `pstack/skills/reframe`, commit
  `8b41f6814e682e6c9614ab8537724a0dc72bdc3a` (2026-12-10).
- License: MIT, Copyright (c) 2026 Lauren Tan. Full text in
  [skills/reframe/LICENSE](skills/reframe/LICENSE).

### sharpen

- Source: [cursor/plugins](https://github.com/cursor/plugins), path `pstack/skills/sharpen`, commit
  `8b41f6814e682e6c9614ab8537724a0dc72bdc3a` (2026-12-10).
- License: MIT, Copyright (c) 2026 Lauren Tan. Full text in
  [skills/sharpen/LICENSE](skills/sharpen/LICENSE).

### show-me

- Source: [humanlayer/skills](https://github.com/humanlayer/skills), path
  `plugins/show-me/skills/show-me`, commit
  `4d69d20f6e9b57b4fcf0d501ccfb1be961f0f329` (2026-11-01).
- License: MIT, Copyright (c) 2026 HumanLayer. Full text in
  [skills/show-me/LICENSE](skills/show-me/LICENSE).

### writing-for-agents

- Source: [mattpocock/skills](https://github.com/mattpocock/skills), path
  `skills/productivity/writing-for-agents`, commit
  `255351f0a1d3a3a1b6fcf87200c1110f5e8c5777` (2026-11-29).
- License: MIT, Copyright (c) 2026 Matt Pocock. Full text in
  [skills/writing-for-agents/LICENSE](skills/writing-for-agents/LICENSE).
