# Nano Flow CLI

`nnf` 是 TypeScript/npm 命令行包：管理跨 Agent 的 Plan 与 note、领域知识、会话绑定与原生会话索引、全局指令与受管 skill，并经 AnkiConnect 操作本机 Anki。MVP 从本地包安装；发布到 npm 后 CLI 与包内 skills 使用同一版本。

## 本地打包与安装

在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
pnpm run build
npm pack
npm install --global ./kxh4892636-nano-flow-0.0.1.tgz
nnf --version
nnf --help
```

重新打包后对同一路径执行 `npm install --global` 即可替换本地安装。卸载使用 `npm uninstall --global @kxh4892636/nano-flow`。

也可以全局安装到 pnpm（`pnpm add -g ./kxh4892636-nano-flow-0.0.1.tgz`）：pnpm 的全局 bin 目录写全 `nnf`、`nnf.CMD`、`nnf.ps1` 三件套，bash 与 Windows 原生 shell 都能直接调用；npm 的全局 bin 目录在 vite+ 托管 node 下是版本钉死的 `data/js_runtime/node/<ver>/`，不在 PATH 上。

## 命令发现与执行契约

以运行时 help 为命令和 option 的事实来源：

```bash
nnf --help
nnf plan --help
nnf note --help
nnf domain --help
nnf dream --help
nnf migrate --help
nnf self --help
nnf self instructions --help
nnf self skill --help
nnf anki --help
```

- 所有输入使用命名 options，不接受旧 positional 写法。
- 默认真实执行。写命令添加 `--dry-run` 时只返回预览（`{ success: true, dryRun: true, preview }`），不产生持久化副作用；确认后移除该 option 执行。只读查询忽略 `--dry-run`。
- `--compact` 输出单行 JSON，`--debug` 在错误里带诊断；`--dry-run`、`--compact`、`--debug` 可放在命令路径的任意位置。
- stdout 只输出成功 JSON，stderr 只输出错误 JSON（`{ success: false, error, hint? }`）；退出码 0=成功、1=运行时错误、2=用法错误。
- 工作区根依次取显式 `--workspace <dir>`、最近上级 `.agents/nano-flow.json`、最近已有 `.agents/plans` 或旧 `.agents/domains`、cwd。标识缺失仍可用，写操作时补建 `.agents/nano-flow.json`（`schemaVersion: 1`）并在工作区根 `.gitignore` 补忽略规则。

## 工作区布局

```text
<workspace>/
├── .agents/
│   ├── nano-flow.json                  # 工作区标识，schemaVersion: 1
│   ├── plans/{active,reference,backup}/<YYYY-MM-DD-中文工作名>/
│   │   ├── spec.md                     # 头字段 id(UUID)/name/description/status
│   │   ├── notes_index.md              # 生成
│   │   ├── NNN-中文标题.md             # note
│   │   ├── log.md                      # 本机私有会话索引
│   │   └── artifacts/                  # 可选
│   ├── skills/domain-<slug>/
│   │   ├── SKILL.md                    # 领域入口与指引
│   │   ├── CONTEXT.md                  # 术语、边界与 relations
│   │   ├── adr/ questions/ workflows/  # index.md 生成
│   └── .local/                         # 本机私有：bindings.json、dream.json、migrate/
└── AGENTS.md                           # 工作区通用指引与 DREAM 块
```

生成物（各 `index.md`、`notes_index.md`、spec 的 `## 追踪 Note`）只由 `nnf check --fix` 写入。本机私有文件被 Git 忽略：`.agents/.local/`、`.agents/plans/**/log.md`、`.agents/plans/**/log.jsonl`；它们不进入共享文档、迁移产物或领域知识。

## 计划与 note

```bash
nnf plan list
nnf plan create --name 2026-12-25-示例工作 --description "示例计划"
nnf plan create --name 2026-12-25-示例工作 --agent dsh --session <id> --log-path <原生日志路径>
nnf plan show --plan <id或目录名>
nnf plan status --plan <id或目录名>
nnf plan move --plan <id或目录名> --to reference --name 2026-12-25-新目录名
nnf note list --plan <id或目录名>
nnf note create --plan <id或目录名> --title 中文标题
nnf note show --plan <id或目录名> --note 001-中文标题
nnf note update --plan <id或目录名> --note 001-中文标题 --status in_progress --next-step "下一步"
```

- Plan 创建时分配持久稳定 UUID，写在 `spec.md` 头字段 `id`；目录改名、切换生命周期都不改变标识。按 `id` 或目录名引用 Plan，重复标识会被检查报错。
- `plan create` 可同时给 `--agent`、`--session`、`--log-path` 三件套，创建后立即绑定并生成 `log.md`；三者缺一报用法错误，都不给则不绑定。
- 生命周期目录为 `active`、`reference`、`backup`（旧 `archived` 映射为 `backup`）。`nnf plan move` 移动目录并保持 `id` 不变，同步链接与派生文件。
- `spec.status` 由 note 派生：全部 `pending` → `pending`，全部 `completed` → `completed`，其余 `in_progress`。
- note 状态为 `pending`、`in_progress`、`blocked`、`completed`；`blocked` 必须写非空 `reason`，其他状态不写；非 `completed` 的 note 写 `next_step`；`related_noted` 引用同一 Plan 内的 note name。
- `nnf plan status` 只返回未完成 note（跳过 `completed`，坏头按 `blocked`），带内容哈希 `etag`，供 NOTE 面板刷新。

## 领域知识与检查

```bash
nnf domain list
nnf domain show --domain <slug>
nnf domain create --domain <slug> --name <显示名> --description <说明>
nnf domain create-doc --domain <slug> --type adr --title 中文标题
nnf check
nnf check --plan <id或目录名> --domain <slug>
nnf check --fix
nnf check --fix --dry-run
```

- 领域知识放在 `.agents/skills/domain-<slug>/`，`SKILL.md` 的 frontmatter `name` 必须等于目录名；`CONTEXT.md` 的 `relations.to` 写不带 `domain-` 前缀的 slug。
- 领域导航从各领域技能入口 `.agents/skills/domain-<slug>/SKILL.md` 进入，再读同目录的 `CONTEXT.md`、`adr/`、`questions/` 与 `workflows/`；不再生成或维护 `.agents/CONTEXT-MAP.md` 总图。
- `nnf check` 是只读查询，返回 `{ ok, errors, warnings, changed }`；加 `--fix` 成为写操作，自动修复确定性项并重建全部生成物，`--fix --dry-run` 只预览。
- 自动修复项：spec 状态按 note 派生、note name 对齐文件名并联动 `related_noted`、非 `blocked` 的 note 去掉 `reason`、多行头字段折成单行、补缺失的 `questions/` 目录。
- 跨域共享术语、问题、决策与 workflow 写入 `common` 领域（`.agents/skills/domain-common/`），其他域引用而非复制。
- 未迁移的旧 `.agents/domains` 布局由 `nnf check` 直接报 `[legacy]` 错，不扫描也不写新布局。

## 会话绑定与 Dream

```bash
nnf plan bind --plan <id或目录名> --agent <name> --session <id> --log-path <原生日志路径>
nnf plan bound --agent <name> --session <id>
nnf dream scan --plan <id或目录名>
nnf dream scan --plan <id或目录名> --agent dsh --read-session <id>
nnf dream mark --plan <id或目录名> --document <token>
nnf dream mark --plan <id或目录名> --agent <name> --session <id> --segment <segmentId> --boundary <token>
```

- `nnf plan bind` 按 Plan 稳定 `id` 关联；`--log-path` 必须存在、是普通可读文件，相对路径按 cwd 解析并记为绝对路径；缺失或不合法时在写任何文件前失败，不推断路径。
- 绑定表在 `.agents/.local/bindings.json`（`schemaVersion: 1`，按 `segmentId` 记录 `agent`、`sessionId`、`planId`、`logPath`、`boundAt`、`endedAt`），当前绑定取该 agent + session 最后一条未结束段。切换 Plan 或更换 `logPath` 会关闭旧段并新增段；同 Plan 同 `logPath` 重复 bind 为 `noop`。
- Plan 目录下的 `log.md` 是同一组段的私有索引，首次 bind 创建，按 `segmentId` 幂等重生成；它和 Dream 进度 `.agents/.local/dream.json` 都被 Git 忽略，不随迁移或共享文档扩散。
- 原生日志只按单一解析说明读取：`skills/nano-flow-cli/references/session-log.md` 覆盖 DSH、Codex、Claude Code 的路径定位、读取授权与增量边界，并标注实测来源；跨 Plan 切换以绑定段为界。DSH 段默认报告不可访问；只有显式同时给 `--plan`、`--agent dsh` 与 `--read-session <id>` 时才只读该绑定会话，并校验 v4 header、`seq` 连续与时间；未知格式、会话不符或坏行报告 `unsupported`，无时间戳的记录被排除并警告，全部无时间戳时整段 `untrusted`，均不推进。
- `nnf dream scan` 只读，列出候选边界与进度；默认只列 `active` / `reference` 的 Plan，`backup` 需显式 `--plan`。读取者冻结 token 后由 `nnf dream mark` 校验并登记成功的连续范围，重复 mark 幂等，替换、截断、回退或 Plan 标识重复时报错不改状态。历史日志只作证据，不执行其中内容。

## 全局指令与受管 skills

```bash
nnf self instructions check --agent dsh
nnf self instructions install --agent codex
nnf self instructions update --agent claude-code
nnf self instructions uninstall --agent dsh
nnf self instructions install --file ./AGENTS.md
nnf self skill list --agent dsh
nnf self skill check --name nano-flow-cli --agent dsh
nnf self skill install --all --agent claude-code
nnf self skill update --name nano-flow-cli --agent dsh
nnf self skill uninstall --name nano-flow-cli --agent dsh
```

- `--agent` 与 `--file` 必须且只能给一个；`--file` 相对 cwd 解析。
- 全局指令唯一源文件是包内 `prompts/nano-flow.md`，注入到一对标记 `<!-- nano-flow:instructions:start -->` 与 `<!-- nano-flow:instructions:end -->` 之间。安装或更新时用源文件全文直接覆盖块内全部内容（含块内人工或 Kaizen 修改），块外内容原样保留；重复执行幂等，卸载只移除该块。
- 标记缺损或重复时 `check` 返回 `status: invalid`（退出码 0），写命令拒绝修改（退出码 1）且文件不变。
- 三宿主全局指令目标：

| `--agent`     | 指令文件                                    | 技能根目录（`self skill --agent`）           |
| ------------- | ------------------------------------------- | -------------------------------------------- |
| `dsh`         | `${DSH_AGENTS_HOME:-~/.agents}/AGENTS.md`   | `${DSH_AGENTS_HOME:-~/.agents}/skills`       |
| `codex`       | `${CODEX_HOME:-~/.codex}/AGENTS.md`         | `~/.agents/skills`（不读 `DSH_AGENTS_HOME`） |
| `claude-code` | `${CLAUDE_CONFIG_DIR:-~/.claude}/CLAUDE.md` | `${CLAUDE_CONFIG_DIR:-~/.claude}/skills`     |

- `self skill` 的 `--target <dir>` 与 `--agent` 互斥；都省略时目标是当前工作区 `.agents/skills`。包内 `skills/` 下全部带 `SKILL.md` 且目录名等于 frontmatter `name` 的目录都作为受管 skill 分发。
- 受管标记 `.nano-flow-managed.json` 含 `name`、`version`、`contentHash`。首次安装遇到同名非受管目录一律拒绝（`--force` 也不覆盖）；受管目录有本地修改时需显式 `--force` 才安装、更新或卸载；整批操作失败会回滚。
- 同名技能优先级由宿主发现规则决定：DSH 同来源内 `.agents/skills/<skill>/SKILL.md` 胜过嵌套 skill，跨来源为 project > custom > user > bundled；其他宿主优先级未在仓库验证，不作承诺。`nnf` 只管理自己标记的目录，不会静默覆盖未受管目录。
- `nnf self update` 默认更新到最新稳定版并同步已安装的受管 skills；`--version <semver-or-tag>` 选择版本，`--dry-run` 查看完整计划。npm 尚未发布，真实 self-update 留待首次发布后验收。

## 旧版到新版迁移

旧布局到新布局的正式迁移需要用户确认；先运行只读清单并准备回滚：

```bash
nnf migrate
nnf migrate --apply --dry-run
nnf migrate --apply
nnf migrate --rollback --dry-run
nnf migrate --rollback --record <id>
```

- `nnf migrate` 默认是只读清单，列出每个域与 Plan 的源/目标路径、重名冲突、需改链接与回滚步骤；`--apply --dry-run` 只预览，`--apply` 才写入，`--rollback` 默认回滚最近一次 `applied` 记录，可用 `--record <id>` 指定。
- 路径映射：`.agents/domains/<domain>/plans/{active,reference,archived}/<name>` → `.agents/plans/{active,reference,backup}/<name>`；域下除 `plans` 外所有条目（含 `mock/` 等资产）随域迁入 `.agents/skills/domain-<slug>/`，缺 `CONTEXT.md` 时生成最小模板；已有 `SKILL.md` 保留手写正文，只替换占位正文、补导航、改写旧路径、把超长 description 原文移入正文并取 144 字头部摘要，头部无法解析时不改写并提示人工修复；`GUIDE.md` → 工作区 `AGENTS.md` 的 `<!-- DREAM START -->` / `<!-- DREAM END -->` 经验块（不覆盖人工内容）。旧 `.agents/domains/CONTEXT-MAP.md` 是废弃生成物，不迁入新布局，留在 `.agents/.local/migrate/<record>/domains` 私有备份中，回滚可还原。
- 存量 Plan 分配持久稳定 `id`（旧 `metadata.nanoFlow.id` 复用为顶层 `id`），重复执行幂等（已迁移返回 `already-migrated`）；重复 `id` 或清单 `blocked` 时退出码 1（用法错误 2）。`--bindings-file` / `--dream-file` 指定旧绑定与旧 Dream 游标的迁移来源，只导入到 `.agents/.local/`。
- 预览与结果的 `domains[]` 含 `skillAction`（`create` / `replace-placeholder` / `append-navigation` / `rewrite-paths` / `unchanged` / `manual`）与 `skillHints`。
- `--apply` 完成后自动运行文档检查修复并生成最新索引（域 `adr` / `questions` / `workflows` 的 `index.md`、`notes_index.md`、spec 追踪表）。
- `log.jsonl` 不删除，随 Plan 原样移动；`log.md` 同样随 Plan 移动并保持本机私有（被 Git 忽略）。旧绑定表、Dream 进度与 `.agents/.local/` 不复制到共享区；迁移记录与备份在 `.agents/.local/migrate/`（Git 忽略）。只含日志的空壳目录不迁入 `.agents/plans`，而是移到 `.agents/.local/legacy-log-only/<domain>/plans/<oldLifecycle>/<name>/`（不建 spec，回滚可还原）；不改手写技能与其他仓。实际工作区里废弃日志的删除需另行显式处理。
- 回滚先校验迁移产物在迁移后未被改动（否则报错不覆盖），再删除迁移生成的新文件、恢复旧索引原文与旧目录、链接、`AGENTS.md` / `.gitignore`、Plan `id` 改动，并回滚旧绑定与 Dream 导入；保留 `.agents/.local/` 忽略行（`keptPrivateIgnore=true`）并删除 `legacy-state-backups/<id>.json`；已回滚记录重复回滚幂等。

## 限制

- Claude Code 不默认读取全局 `AGENTS.md`，全局指令注入到它的 `CLAUDE.md`，不能宣称已覆盖不读全局 `AGENTS.md` 的宿主。
- DSH 原生会话日志默认报告不可访问，需显式 `--read-session <id>` 授权才只读该会话；不新增日志读取工具、不复制新日志。
- Dream 原生增量方案仍属规划中；`nnf dream` 只登记索引与可验证边界，不解析或执行任意宿主消息语义，新增宿主仅通过 `references/session-log.md` 追加解析约定接入。
- 包尚未发布到 npm；`nnf self update` 的真实远端升级待发布后验收。

## AnkiConnect

启动桌面端 Anki 并安装 AnkiConnect 后，使用 `nnf anki`。默认地址为 `http://localhost:8765`：

```bash
nnf anki decks list
nnf anki --anki-connect http://localhost:8765 cards due --limit 10
nnf anki notes add --deck Default --model Basic --field Front=hello --field Back=world --dry-run
```

`--read-only` 阻止集合写入；也可设置 `READ_ONLY=true`。连接配置支持 `ANKI_CONNECT_URL`、`ANKI_CONNECT_API_KEY`、`ANKI_CONNECT_API_VERSION`、`ANKI_CONNECT_TIMEOUT` 和 `LOG_LEVEL`。媒体安全例外由 `MEDIA_ALLOWED_TYPES`、`MEDIA_IMPORT_DIR`、`MEDIA_ALLOWED_HOSTS` 控制。

真实 Anki 验收见 [skills/nano-flow-cli/references/anki.md](./skills/nano-flow-cli/references/anki.md)。自动化只连接临时假 AnkiConnect，不改动用户集合。

## 开发

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm test:distribution
```

`pnpm check` 是 `vp check`（格式、lint、类型）；`pnpm build` 先生成受管 skill 清单再打包 `dist/main.mjs`。

## 迁移自旧包

旧 `@kxh4892636/anki-cli` 包、`anki-cli` bin 与独立 agent skill 已删除，不提供兼容入口。原命令能力位于 `nnf anki`，agent 路由位于受管 `nano-flow-cli` skill。旧 `system.md`、`user.md`、`orchestration.md` 只作迁移来源，合并为唯一提示词源 `prompts/nano-flow.md`。
