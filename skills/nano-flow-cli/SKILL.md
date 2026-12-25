---
name: nano-flow-cli
description: 使用 nnf 管理 Plan、note、领域知识与跨 Agent 会话绑定，安装全局指令与受管 skills，或通过 AnkiConnect 操作本机 Anki 时使用。
---

# Nano Flow CLI

按任务只读对应路由：

- Plan、note、领域知识、文档检查、会话绑定、Dream 增量与旧工作区迁移：[flow](references/flow.md)。
- 全局指令注入、受管 skill 安装与 CLI 自更新：[self](references/self.md)。
- 本机 Anki 操作：[Anki](references/anki.md)。
- 定位或增量读取 DSH / Codex / Claude Code 原生日志：[原生会话日志解析](references/session-log.md)。

## 共享契约

- 命令与 option 以现场 `nnf --help` 及各级 `--help` 为准，输入只用命名 option。
- 默认真实执行；写命令先加 `--dry-run` 核对计划，确认后移除执行。`--compact` 输出单行 JSON，`--debug` 在错误里带诊断；三者可放在命令路径任意位置。
- stdout 返回成功 JSON，stderr 返回错误 JSON；退出码 0=成功、1=运行时错误、2=用法错误。失败按 `hint` 修正前置。
- 工作区根依次取 `--workspace <dir>`、最近上级 `.agents/nano-flow.json`、最近已有 `.agents/plans` 或旧 `.agents/domains`、cwd；写操作在缺失时补建标识与忽略规则。
