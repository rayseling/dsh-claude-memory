# Agent Note: 只注入索引、条目按需读,插件对记忆只读

Status: implemented

## Problem

记忆目录里除了索引 `MEMORY.md` 还有若干条目文件。注入多少、谁维护它们,决定了上下文占用和与 Claude Code 行为的一致性。

## Decision

与上游各自加载方式对齐:Claude Code 只注入 `MEMORY.md` 索引(上限 200 行 / 25,000 UTF-16 code unit,先到为准);Codex 只注入全局 `memory_summary.md`(默认上限 10,000 UTF-8 bytes);Antigravity 内联 `always_on` 与独立规则文件、`model_decision` / `glob` 只输出按需索引行(单文件 24,000 B、整条快照 32,000 B,详见[多来源设计](2026-12-15-multi-source-memory.md))。截断永远落在完整字符边界;条目文件不预加载,提示语要求模型只在相关时 `cat`。

插件对 `~/.claude`、`~/.codex`、`~/.gemini` 与仓库内 AGY 规则永远只读:不创建、不修改、不删除任何文件;注入文本也要求模型不这么做,并声明外部记忆不覆盖当前用户指令与宿主约束。

## Alternatives considered

- **加检索层(memsearch 一类),按问题相关度挑条目注入。** 看起来比裸索引精准。Claude Code 本身没有检索,索引里的一行钩子就是检索;加一层会让两边行为分叉,也引入新依赖。
- **预加载条目文件。** 省去模型一次 `cat`。条目总量无上限,会撑爆上下文,Claude Code 也不这么做。
- **让插件写记忆或做摘要。** 两个宿主共用一份记忆时双写会冲突;单一写者(Claude Code)最简单。

## Consequences

- 收益:上下文占用有硬上限,行为与 Claude Code 可逐条对照。
- 代价:Claude Code 改了上限或截断规则,这里要同步改默认值(走 `Config`,默认值就是 Claude Code 的值)。
- 不做的事:不写记忆、不做摘要、不做检索;UI 只做模型选择旁的来源开关菜单。
