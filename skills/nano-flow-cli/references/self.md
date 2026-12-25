# Self 路由

`nnf self` 管理全局指令、受管 skill 与 CLI 自更新。命令与 option 以现场 `nnf self --help` 为准。

## 全局指令

```bash
nnf self instructions check --agent dsh
nnf self instructions install --agent codex
nnf self instructions update --agent claude-code
nnf self instructions uninstall --agent dsh
nnf self instructions install --file ./AGENTS.md
```

- `--agent <dsh|codex|claude-code>` 与 `--file <path>` 必须且只能给一个；`--file` 相对 cwd 解析。
- 唯一源文件是包内 `prompts/nano-flow.md`。`install` 与 `update` 行为一致：目标无标记块时追加，已有标记块时用源文件全文整块覆盖；块内人工或 Kaizen 修改也会被覆盖，块外内容逐字节保留；重复执行 `changed=false`。
- `uninstall` 只移除标记块，未安装时幂等。写入走同目录临时文件加原子 rename。
- 标记：`<!-- nano-flow:instructions:start -->` 与 `<!-- nano-flow:instructions:end -->`。
- 目标文件是符号链接时，`install` / `update` / `uninstall`（含 `--dry-run`）拒绝并报 `Refusing to modify symbolic link: <target>`，不替换软链；`check` 仍只读。
- `check` 是只读查询，返回 `{ agent, status, target, reason? }`；`status` 取 `not_installed`、`current`、`outdated`、`invalid`（`reason` 仅 `invalid` 出现）。标记缺损、重复或顺序颠倒时为 `invalid`（退出码 0）；此时写命令退出码 1、返回 `Refusing to modify <target>` 且文件不变。
- `install` / `update` / `uninstall` 是写操作，支持 `--dry-run` 只预览；输出 `{ success: true, changes: [{ target, agent, action, from, to, changed }] }`。

| `--agent`     | 全局指令文件                                |
| ------------- | ------------------------------------------- |
| `dsh`         | `${DSH_AGENTS_HOME:-~/.agents}/AGENTS.md`   |
| `codex`       | `${CODEX_HOME:-~/.codex}/AGENTS.md`         |
| `claude-code` | `${CLAUDE_CONFIG_DIR:-~/.claude}/CLAUDE.md` |

## 受管 skill

```bash
nnf self skill list --agent dsh
nnf self skill check --name nano-flow-cli --agent dsh
nnf self skill install --name nano-flow-cli --agent dsh
nnf self skill install --all --agent claude-code
nnf self skill update --name nano-flow-cli --agent dsh
nnf self skill uninstall --name nano-flow-cli --agent dsh
```

- `list` / `check` 是只读查询；`install` / `update` / `uninstall` 是写操作，支持 `--dry-run` 只预览。`install` 与 `uninstall` 用 `--name <skill>` 或 `--all` 二选一，`update` 用 `--name <skill>`。
- 目标选择：`--target <dir>` 与 `--agent <dsh|codex|claude-code>` 互斥；都省略时为当前工作区 `.agents/skills`，`--target` 相对 cwd 解析。
- 包内 `skills/` 下全部带 `SKILL.md` 且目录名等于 frontmatter `name` 的目录都作为受管 skill 分发。
- 受管标记 `.nano-flow-managed.json` 记录 `name`、`version`（CLI 包版本）、`contentHash`（文件树哈希）；受管判定要求 `name` 与技能名一致。
- 首次安装遇到同名非受管目录（缺标记、标记损坏或 name 不符）一律拒绝，`--force` 也不覆盖；错误带 `Refusing to replace unmanaged skill directory` 与可操作 `hint`。受管目录有本地修改时需显式 `--force` 才安装、更新或卸载；已安装为当前版本时重复安装幂等，未安装时卸载幂等；整批操作失败会回滚。

| `--agent`     | 技能根目录                                   |
| ------------- | -------------------------------------------- |
| `dsh`         | `${DSH_AGENTS_HOME:-~/.agents}/skills`       |
| `codex`       | `~/.agents/skills`（不读 `DSH_AGENTS_HOME`） |
| `claude-code` | `${CLAUDE_CONFIG_DIR:-~/.claude}/skills`     |

- 同名技能优先级由宿主发现规则决定：DSH 同来源内一层形态 `.agents/skills/<skill>/SKILL.md` 胜过嵌套 skill，跨来源为 project > custom > user > bundled；其他宿主优先级未在仓库验证，不作承诺。`nnf` 只管理带自己标记的目录，不静默覆盖未受管目录。

## CLI 自更新

`nnf self update` 默认更新到最新稳定版并同步已安装的受管 skills；`--version <semver-or-tag>` 选择版本，`--target` / `--agent` 指定 skill 根目录，`--dry-run` 查看完整计划；失败会回滚。包尚未发布到 npm，真实远端升级待首次发布后验收。

完成标准：写操作返回成功后，用 `nnf self instructions check` 或 `nnf self skill check --name <skill>` 验证状态；批量 skill 操作用 `nnf self skill list` 验证全部目标。
