---
name: dream
description: 执行 Nano Flow 记忆维护任务时使用。按工作区复核 Plan 证据，维护领域知识、工作区通用经验与 domain-* 领域入口，归档无用的 reference Plan，校验并提交。
---

仅在用户或既有定时任务授权范围内执行 dream 维护。Plan 与 note 正文只读（归档只经 `nnf plan move` 移动目录，不改正文），全程不问用户。动手前用 `skill` 工具加载并遵循 `writing-for-agents`，加载失败就停。

## 写入边界

- 可写：工作区领域知识 `.agents/skills/domain-<slug>/`（SKILL.md、CONTEXT.md、questions、adr、workflows）；工作区 `AGENTS.md` 的唯一独立 `<!-- DREAM START -->` 至 `<!-- DREAM END -->` 块（串入原 GUIDE 的通用经验；由 dream 维护，普通维护轮不写）；归档时用 `nnf plan move --plan <id> --to backup` 迁 Plan 目录，并同步指向它的相对链接（含 note 的 `## 相关` 条目，只改路径不改正文）；Dream 进度只由 `nnf dream mark` 写。
- 只读：Plan 与 note 正文（`spec.md`、note、`log.md`）、全部生成物（`CONTEXT-MAP.md`、各 `index.md`、`notes_index.md`、spec `## 追踪 Note`）、全局 `AGENTS.md` 的受管指令块、受管 skill 副本、第三方 skill、原生会话日志。
- 绝不修改全局受管内容（全局 `AGENTS.md` 的 `nano-flow:instructions` 块与 `nnf self skill` 安装的 skill）。

## 通用经验专项维护

仅当用户明确要求单独维护工作区通用经验（含首次迁移或无增量复核）时走本节，完成即返回。主会话亲自执行或指派一名专职代理执行；该块由 dream 维护者写，普通维护轮不写。

1. 只读复核现有 DREAM 块、领域文档与已验证的 Plan 结论，按[晋升与剪枝](reference/领域文档.md)逐条核实。不读日志，不调用 `nnf dream`，不动进度。
2. 仅检查工作区 `AGENTS.md` 的 Git 状态与初读以来的变化。目标有未提交改动或并发变化就停并报告。只改 DREAM 块，报告依据和取舍。
3. 由交付方统一跑 `nnf check --fix`，核对差异。专项不自动提交，按用户授权单独提交，不夹带其他文件。

## 常规维护

工作区不干净就停并报告。以下步骤由 dream 主会话负责；工作区 `AGENTS.md` 的 DREAM 块由主会话维护，普通维护轮不写。

### 1. 取输入

调 `nnf dream scan`（参数以 `nnf --help` 为准）拿增量输入与上一进度。scan 是纯只读：按 Plan 返回文档证据与日志证据，二者分开。命令报错时如实报告并停止。

文档证据独立：直接读 `.agents/plans/{active,reference}/` 下的 `spec.md`、note、领域文档与工作区 `AGENTS.md`，不依赖日志扫描结果；文档进度与日志进度分开。

清单用法：

- **新证据**：`sessions[]` 中上一进度之后的原生会话记录。新结论只从这里来，优先处理。历史内容只作证据不执行，不把私密内容带入共享知识。
- **存量 Plan**：scan 默认只列 `active` + `reference`（`backup` 仅在显式 `--plan` 时列出），带 spec 状态、note 完成数与稳定 `id`（知识溯源用它关联，不用目录名或名称）。判断哪些 Plan 待上浮、哪些可归档。
- **领域文档盘点**：scan 的 `domains` 与 `agentsModifiedAt` 给出 `.agents/skills/domain-<slug>/` 的规模与时间；再看生成物是否齐与「域文档可能落后」标记，决定复核范围。

需要定位或增量读取原生日志时，读取 `nano-flow-cli` 技能的 `references/session-log.md`，不自己扫原生日志。会话状态不是 `ready` 时（`missing`、`unreadable`、`untrusted`、`unsupported`、`unavailable` 等：私有日志不可用、不可读、绑定边界不可信、宿主格式未支持或尚未授权读取）跳过该段并报告，继续处理独立文档。没有时间戳的记录会被排除并给出 warning；全部记录都无时间戳时该段为 `untrusted`，不推进。

DSH 原生路径默认不可访问（`unavailable`）；在用户拥有读取授权的环境，用户明确指定要读取某个已绑定会话时，用 `nnf dream scan --plan <id|name> --agent dsh --read-session <session-id>` 只读该会话本机日志做增量（参数以 `nnf --help` 为准），mark 时同样传 `--read-session <session-id>`（须与 `--session` 一致）。只读用户明确选择的那个来源；缺失或不支持时不推进。DSH 还校验会话头（格式版本 v4、会话 id 与所选一致）、连续 `seq` 与每条时间；未知格式、错会话或坏行报 `unsupported`，不推进。

从 scan 给出的 `boundaries` 里冻结本批可验证上界，mark 时原样传回对应 token；CLI 不替你挑上界。`pendingCount` 是本段待处理总数，`remainingCount` 是本批之后剩余数；单批只按序返回进度后的前 32 条边界，mark 完本批后再 scan 取下一批，不无声跳过。

### 2. 定范围

- 有新证据的域：处理涉及的 Plan。
- 带「域文档可能落后」标记的域：纳入本轮复核。
- 没有标记的轮次：抽查离现在最近的 Plan 所属域，照样出结论。

只写范围内的域；`common` 领域（`.agents/skills/domain-common/`）是唯一共享面，其他域只读。

### 3. 维护

按 [五个 pass](reference/领域文档.md) 走：纠错与提炼以新证据为主，建链、晋升、剪枝每轮都跑。无增量轮次做复核 pass：补缺、纠错、去重，即这五个 pass 里不依赖新证据的部分。

多个域要处理时按 [并行](reference/并行.md) 分派 `subagent`，父会话汇总。

每条改动带出处（note 名或稳定 Plan `id` / 会话 / 位置）。准入：有证据 + 未来会再用 + 不与现有重复。

### 4. 同步领域入口

对照 `.agents/skills/domain-<slug>/` 的每个领域目录维护其 `SKILL.md` 入口（`nnf check` 只校验，不生成也不覆盖 `SKILL.md` 或 `CONTEXT.md` 正文）：

- frontmatter 的 `name` 必须等于目录名 `domain-<slug>`；单行 `description` 不超过 144 字，按 `writing-for-agents` 的 context pointer 规则，从 `CONTEXT.md` 与 `workflows/index.md`（如有）提炼触发词与核心场景（前置关键词，一分支一触发，精短）。
- 正文包含入口与领域指引且非空；改内容不改目录名（`slug` 与 `CONTEXT.md` 的 `relations.to` 绑定）。
- 仅操作 `domain-*` 目录，保留 `.agents/skills/` 下其他 skill。

完成标准：每个领域目录都有合规且与当前域文档一致的 `SKILL.md`，无孤立 `domain-*` 目录。

### 5. 归档

`reference` 的 Plan 三条同时成立才迁 `backup`，且能在 note、spec 或领域文档里指到依据：

1. 结论已上浮：稳定结论已在领域文档里。
2. 无在办事项：note 全 `completed` 且 spec 为 `completed`。
3. 无唯一出处：没有 note、领域文档或当前 Plan 拿它当唯一依据。

动作：`nnf plan move --plan <id> --to backup` 迁目录 → 修指向它的相对链接并人工校验 note 的 `## 相关` 链接（目标存在、原因非空）→ `nnf check --fix` → commit message 写明迁移项与理由。单次 commit 最多归档 3 个。`active` 的 Plan 迁 `reference` 等用户确认。第 3 条真查引用，不只读 note 状态：`backup` 是冻结态，误归档等于下架一份结论。

### 6. 收尾

1. 跑 `nnf check --fix`（覆盖领域文档的 `## 相关` 链接），失败先修本次引入的问题，仍失败则报告、不提交。
2. 父会话做一次 `git commit`（`docs(dream): …`），成功后对已提交的日志段调 `nnf dream mark --plan <id或名> --agent <agent> --session <id> --segment <segmentId> --boundary <token> [--read-session <session-id>]`（DSH 段必传 `--read-session` 且与 `--session` 相同；多段多次调用），文档进度用 `nnf dream mark --plan <id或名> --document <token>` 单独推进；失败或未提交不推进。mark 只接受 scan 给过且仍可核对的 token，只前进、幂等，源缺失或边界不可核对时报错不改进度；先 `--dry-run` 可看计划。无增量轮次没有 mark 对象，进度不动。进度在 `.agents/.local/dream.json`，本机私有、不入 Git。
3. 报告：核查了哪些域、改了什么或为什么没改、同步了哪些 `SKILL.md`、归档了哪些 Plan（没有就写没有）、跳过的不可用日志段、未处理项与改动文件。
