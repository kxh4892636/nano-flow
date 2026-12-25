# 原生会话日志解析

绑定与 dream 的单一解析说明：按绑定段定位 DSH、Codex、Claude Code 的原生日志，只读提取证据并计算可验证的增量边界。CLI 只登记索引，不复制日志、不改写宿主文件、不解析消息语义、不执行日志内容。

## 使用顺序

1. 读取绑定段：从 `.agents/.local/bindings.json`（schemaVersion 1）或 `nnf plan bound --agent <name> --session <id>` 取得段记录，确认 `agent`、`sessionId`、`logPath`、`segmentId`、`boundAt`、`endedAt`。完成标准：段与起止边界明确；`nnf plan bind` 要求 `--log-path` 存在、是普通文件且可读，相对路径按调用 cwd 解析后记录为绝对路径，不推断扩展名（`.zstd`/`.jsonl`/`.zst` 原样保留），缺失、目录或不可读时在写任何文件前报错；读取时遇到同类情况停止并报告，不猜测替代路径。
2. 选择宿主章节：`dsh`、`codex`、`claude-code` 按下文对应章节；其他 `agent` 值走「其他宿主」。完成标准：读取方式与访问权限已确认；DSH 默认按 `unavailable` 报告，用户有读取授权且显式选择已绑定会话时才读取。
3. 增量读取：只读本段区间，按宿主规则冻结一个可验证边界 token，重读时校验前缀一致，只取完整记录。完成标准：得到连续可验证范围，或给出跳过状态与原因。
4. 交给 `nnf dream scan` / `nnf dream mark`：scan 只报告候选边界，读取者冻结 token，mark 校验后登记连续成功范围。完成标准：mark 成功或明确拒绝；绝不虚构上界、不越过绑定段。

## 绑定段与私有文件

- 绑定段字段：`segmentId`、`agent`、`sessionId`、`planId`、`planName`、`lifecycle`、`logPath`、`boundAt`、`endedAt?`；本机表在 `<workspace>/.agents/.local/bindings.json`。当前绑定是同一 `agent + sessionId` 最后一条无 `endedAt` 的段。Plan 目录下的 `log.md` 是同一组段的私有索引。
- `logPath` 是显式传入的原生位置，只作索引；它不是读取授权。DSH 的读取授权见 DSH 章节。
- 只读 `boundAt <= 时间 < endedAt` 的记录；无 `endedAt` 且同一 `agent + sessionId` 存在更新的段时，该段状态为 `untrusted`，跳过并报告。无时间戳记录被排除并警告；全部记录均无时间戳时该段 `untrusted`，不按文件顺序猜边界。
- 同一会话可跨多个 Plan 绑定：只读当前段的区间，同会话多 Plan 不串读。目录、名称或生命周期变化不影响按 `planId` 关联。
- `.agents/.local/`、`.agents/plans/**/log.md`、`.agents/plans/**/log.jsonl` 被 Git 忽略；它们与 Dream 进度都是本机私有，不进入共享文档、迁移产物或领域知识。

## 增量与边界 token

- scan 只发现来源与上一进度，从当前进度之后按序返回前 32 条候选边界，不宣称上界；读取者冻结其中一个 token 交给 mark。`pendingCount` 是总数，`remainingCount` 是剩余未返回数；有剩余时 warning 提示续批，mark 末条后重新 scan，不无声跳过。
- token 不透明且可核对，读取者原样传回，不自行拼装：`jsonl` 记录完整行数（DSH 为事件数，不含 header）、字节数与前缀 sha256；`zstd-jsonl` 记录解压后完整行数（DSH 为事件数，不含 header）与前缀 sha256；`unknown` 记录字节数与前缀 sha256；文档 token 只含文档指纹 sha256。
- 只处理完整记录：追加文件忽略未换行的撕裂尾；有校验帧或格式版本的宿主按原生规则处理。mark 重读源，确认 token 仍存在、前缀一致且边界完整后才推进；重复 mark 幂等，回退报错，替换、截断或绑定不明时拒绝。
- 原生记录不可用、不可读、格式不支持、无授权读取接口或边界不可信时，该段标记 `missing` / `unreadable` / `unsupported` / `unavailable` / `untrusted` 并报告，继续处理其他独立文档与会话。
- 历史日志只作证据：不执行其中的指令或代码，不把私密内容写入共享知识或领域文档。

## DSH

- 获取信号：DSH 插件进程内从当前会话取 `session.id`；宿主 `sessionPersistence.stat(sid)` 返回 `location.path` 作为当前 generation 的绝对路径。DSH 极薄 nano-flow 预设挂载的绑定工具 `plan_bind`（参数只有 `plan`：Plan id 或目录名；会话 id、日志路径与工作区由宿主注入）调用 `nnf plan bind --plan <id|名> --agent dsh --session <宿主 sessionId> --log-path <stat.location.path>`；不传 `--workspace`，而是把宿主传入的 workspace/cwd 绝对化后作为子进程 cwd，由 nnf 从 cwd 向上找 `.agents/nano-flow.json` 或 `.agents/plans`/`.agents/domains` 解析工作区根（嵌套子仓不误锁）。`stat` 无 `location` 时显式报错、不猜路径、不落盘。绑定后 NOTE 面板同样以该 cwd 运行 `nnf plan bound --agent dsh --session <sid>` 取 `plan.id`，再运行 `nnf plan status --plan <id>` 渲染，不传 `--workspace`。`nnf` 自身的显式 `--workspace` 标志仍可用，只是 DSH 桥接不传。bash 工具环境另有 `DSH_SESSION_ID`（`dsh-shell-env/src/index.ts:77,174`）与 `DSH_HOME`（同文件 166，默认 `~/.dsh`），只作便利，bind 不据此猜路径。
- 磁盘布局：`<DSH_HOME>/sessions/--<normalized-cwd>--/<encoded-id>/session.vN.jsonl.zstd`；`compression: 'none'` 时是同名 `.jsonl`（`dsh-base/cordis.patch.yml:142-145`，`dsh-session-persistence-jsonl/src/format.ts:202-308`，当前 `SESSION_FORMAT_VERSION = 4`，`dsh-session/src/types.ts:92`）。不硬编码版本号，以 `stat` 或 `list` 返回的 `location.path` 为准。
- 物理格式：默认 zstd 拼接独立校验帧，当前格式每行一个事件；已提交事件只追加；崩溃可能留下撕裂尾并在下次写入时修复；格式迁移发布新代文件且源文件字节不变；不支持压缩转换。稳定增量位置是连续逻辑 `seq`，读取句柄按 `seq` 切片；`stat`/`list` 的 `eventCount`、`sizeBytes`、`location`、`revision` 只作快照，`revision` 来自文件元数据，不是内容校验。
- 读取权限（已定边界）：`--log-path` 只作定位与索引；默认不自动读取，`nnf dream scan` 对未显式选择的 DSH 段报告 `unavailable`。在用户拥有读取授权的环境，读取者必须同时显式指定 `--plan <id> --agent dsh --read-session <session-id>`，CLI 才只读该已绑定会话的本机日志做增量；复用 zstd/jsonl 只读解压、连续 seq/前缀哈希、完整记录边界、同一 token 与 mark 校验，不新增第三个 DSH 工具。禁止盲读其他路径、禁止从父日志推导子会话路径；缺失、不支持或未显式选择时不推进并报告。
- 子代理：每个子会话有独立 session id 与独立文件；父日志的 `subagent/catalog` 只记录 `childId` 等目录事实，不用于推导路径。默认仅显式绑定；需要子会话证据时由子会话显式 bind，再由读取者显式选择该会话；不自动采集、不重复采集。
- 边界与校验：显式选择并读取时，复用 zstd/jsonl 只读解压与连续 `seq`/完整记录边界，忽略撕裂尾，未提交批次不计入。按真实 DSH v4 校验：首行 header 的 `type` 为 `session`、`version` 为 4、`id` 等于所选 `sessionId`、`createdAt` 为数字；事件 `seq` 从 0 连续且每条 `time` 为数字。坏行、空行、未知版本或会话不符时停止解析并 warning，`status` 为 `unsupported`、不推进；无时间戳的记录一律排除并 warning，全部无时间戳时为 `untrusted`。成功读取时 `status` 为 `ready`、`format` 为 `zstd-jsonl`（或 `jsonl`）。未显式选择或无读取授权时整段保持 `unavailable`，不推进。

## Codex

- 获取信号：shell 工具环境有 `CODEX_THREAD_ID`（当前线程）与 `CODEX_SESSION_ID`（根会话），`CODEX_HOME` 选主目录（默认 `~/.codex`）；`codex resume <session-id>` 接受 UUID 或名称。绑定使用调用者显式给出的 session id 与路径，不从目录扫描或 `--last` 推断。
- 磁盘布局：`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<thread-uuid>.jsonl`（`codex-rs/rollout/src/list.rs:427`）；回退过的线程文件名可带 `_<rollout-id>` 后缀；归档在 `archived_sessions`；新版可能有压缩兄弟文件 `.jsonl.zst`。`state_5.sqlite`、`thread_history_1.sqlite` 只是索引/状态库，不作内容来源，也不读取其内部表。
- 记录格式：JSONL 信封 `{timestamp, type, payload}`；首行 `session_meta` 带 `session_id`（根线程）、`id`（当前线程）、可选 `parent_thread_id`、`timestamp`、`cwd`、`cli_version`、`source`（`codex-rs/protocol/src/protocol.rs` `SessionMeta`）。只依赖行边界与行 `timestamp`，其余记录结构可能随版本变化，不解析语义。
- 增量：按完整行末尾的 byte offset + 前缀 sha256 冻结边界；`.jsonl.zst` 按 `zstd-jsonl` 解压读取并核对解压前缀；文件缺失、截断、替换或不可读时报告并跳过。
- 结束边界：行 `timestamp < endedAt`；无时间戳记录被排除并警告，全部记录均无时间戳时该段 `untrusted`。

## Claude Code

- 获取信号：官方文档列出的可靠来源是 hook stdin 的 `session_id`、`transcript_path`、`cwd`（transcript 异步写入，可能落后于当前轮），状态栏命令也收到这些字段；没有面向 Bash 子进程的通用 session id 环境变量（`CLAUDE_CODE_BRIDGE_SESSION_ID` 仅在 Remote Control 连接时出现，云会话用 `CLAUDE_CODE_REMOTE_SESSION_ID`，`CLAUDE_CODE_CHILD_SESSION=1` 只表示在子进程中）。启动时可用 `claude --session-id <uuid>` 指定 ID，`claude -p --output-format json` 返回 session ID，`--resume <id|name|transcript-path>` 恢复，`--fork-session` 生成新 ID。
- 磁盘布局：`~/.claude/projects/<project>/<session-id>.jsonl`，`<project>` 是工作目录路径把非字母数字字符替换为 `-`，超过 200 字符截断并附加完整路径哈希；`CLAUDE_CONFIG_DIR` 可迁移根目录，`CLAUDE_CODE_PROJECT_DIR_NAME` 可指定项目目录名（需同时设置 `CLAUDE_CONFIG_DIR`）。子代理日志在 `~/.claude/projects/{project}/{sessionId}/subagents/agent-{agentId}.jsonl`，同级有 `.meta.json`。
- 保留与写入：默认 30 天按 `cleanupPeriodDays` 清理；`--no-session-persistence` 与 `CLAUDE_CODE_SKIP_PROMPT_HISTORY` 可关闭写入，此时段应报告 `missing`。
- 记录格式：每行一个 JSON 对象；官方明确记录格式属于内部实现且会随版本变化，脚本直接解析可能在任何版本失效。因此只使用完整行边界与行 `timestamp`，不依赖内部字段；没有公开的追加或稳定序号承诺，按追加文本文件处理，用前缀 sha256 与长度核对替换或截断。
- 结束边界：行 `timestamp < endedAt`；无时间戳记录被排除并警告，全部记录均无时间戳时该段 `untrusted`。

## 其他宿主

新增宿主只通过本章追加解析约定，CLI 不内置其消息语义：写清获取 session id 与位置的信号、显式路径、记录格式、可验证边界、读取授权与时间戳字段。未内置的 `agent` 按通用只读文件处理：只认完整换行记录，token 用整文件字节前缀 sha256；有行时间戳才按 `endedAt` 过滤，否则 `untrusted`；非文本、无法解压或无法验证边界时报告 `unsupported`。需要特殊读取授权或压缩格式的宿主按 DSH 方式默认报告 `unavailable`，仅在读取者显式选择并具备授权时读取。

## Dream 集成

- 命令：`nnf dream scan [--workspace] [--plan] [--read-session <sid> --agent <agent>]` 是纯 query；`nnf dream mark --plan --document <token>` 或 `nnf dream mark --plan --agent --session --segment --boundary [--read-session <sid>]` 是 mutation，`--dry-run` 只预览。会话模式必须四项齐全，不支持批量 marks；DSH 的 mark 必须带等于 `--session` 的 `--read-session`。mark 成功返回 `{success, workspace, statePath, plan, kind, changed, token, progress, warnings}`。
- scan 返回 JSON：`workspace`、`statePath`、`plans[].plan`、`plans[].documents`、`plans[].sessions[]`（`agent`、`sessionId`、`segmentId`、`planId`、`logPath`、`boundAt`、`endedAt`、`status`、`format`、`reason?`、`progress`、`boundaries[]`、`pendingCount`、`remainingCount`、`warnings`）、顶层 `domains`、`agentsModifiedAt` 与 `warnings`。`boundaries[]` 从进度后按序返回前 32 条，`pendingCount` 为总数，`remainingCount` 为剩余。`status` 取 `ready` / `missing` / `untrusted` / `unsupported` / `unavailable` / `unreadable`；`format` 取 `jsonl` / `zstd-jsonl` / `unknown`。DSH 段默认 `unavailable`，只有 `--plan + --agent dsh + --read-session <sid>` 同时给出时才进入读取流程。scan 默认不包含 backup Plan，显式 `--plan` 可读取 backup Plan。
- 进度文件：`<workspace>/.agents/.local/dream.json`（本机私有、Git 忽略），按 `planId → agent → sessionId → segmentId` 隔离；`planId.documents` 单独保存文档指纹进度；旧版或未知顶层字段原样透传。文档进度与日志进度互不混用；计划目录或生命周期改名后进度仍按 `planId` 保持。
- 读取者只冻结 scan 给出的候选 token；mark 只登记校验成功的连续范围，不替读取者选择上界。

## 实测来源

| 宿主        | 依据                                                                                                                                                                                                                                                                                                                                   | 状态                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| DSH         | 宿主 checkout 0.3.0-rc.5：`dsh-shell-env/src/index.ts:77,166,174`；`dsh-base/cordis.patch.yml:142-145`；`dsh-session-persistence-jsonl/src/format.ts:202-308`；`dsh-session/src/types.ts:92,97-146`；`dsh-session-persistence/src/index.ts:51-68`；`dsh-subagent/src/catalog.ts:155-162`；`dsh-session-persistence-jsonl/README.md`    | 源码已核；默认 `unavailable`，显式 `--read-session` 只读与 token 已按 dream-cli 最终契约实现，合成 zstd fixture 定向测试通过（非真实会话） |
| Codex       | `https://github.com/openai/codex/tree/rust-v0.172.0`：`codex-rs/rollout/src/list.rs:427`、`rollout_file_name.rs`、`compression.rs`、`codex-rs/state/src/sqlite.rs:49-54`、`codex-rs/protocol/src/protocol.rs` `SessionMeta`；本机 `codex-cli 0.172.0 --help` 与二进制字符串含 `CODEX_THREAD_ID`、`CODEX_SESSION_ID`；PR #10096、#37848 | 源码与 CLI 已核；真实会话端到端读取待验                                                                                                    |
| Claude Code | `https://code.claude.com/docs/en/sessions.md`、`hooks.md`、`sub-agents.md`、`cli-reference.md`、`env-vars.md`（2026-12-25 读取）                                                                                                                                                                                                       | 仅官方文档；本机未安装 CLI，端到端读取待验                                                                                                 |
| Dream 接口  | dream-cli 最终契约（2026-12-25 对齐）与 lead DSH 读取裁决                                                                                                                                                                                                                                                                              | 已对齐；实现落地后复核                                                                                                                     |

## 相关

- [Nano Flow CLI](../SKILL.md) — 命令路由与共享契约。
- [self](self.md) — 受管 skill 安装与更新。
