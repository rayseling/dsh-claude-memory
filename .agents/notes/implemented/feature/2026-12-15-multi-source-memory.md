# Agent Note: 只读接入 Codex 与 Antigravity，按来源拆模块与独立快照

Status: implemented

## Problem

在 DeepSeek Harness 中工作时，除 Claude Code 的项目级 `MEMORY.md` 外，Codex（全局跨项目记忆摘要）与 Antigravity（AGY，工作区及全局 Rules）也保存了长期经验与约束。直接把三者全量注入会带来三重风险：AGY 的 `GEMINI.md` 与 `.agents/rules/*.md` 索引重复（且可能与 Claude Code 同步副本重叠）、Codex 摘要跨项目进入会话日志、以及读取仓库内规则文件时可能遭遇越界符号链接。

## Decision

保持单插件、纯 ESM、无构建、只读、零新增运行时依赖与 6 个宿主接口，并保留包名 `dsh-claude-memory`、插件 id `claude-memory` 与已落盘事件/投影标识不变。共享文件系统辅助与有界读取留在 `src/locate.js`（同时 re-export 原 Claude 导出以兼容 `./locate` 子路径），三个来源拆为 `src/sources/{claude,codex,agy}.js`，统一返回 `text | missing | blank | error` 四态。

- **Codex（`codex`）**：只读 Markdown，不读 SQLite 或原始会话。按 `memories_v2/memory_summary.md` → `memories/memory_summary.md` 定位；`memories_v2` 命中即停（为空也不回退旧 v1）。按 `codexMaxBytes`（默认 `10_000` UTF-8 bytes）在字符与行尾边界截断。UI 与提示语均标明全局跨项目属性，以及 `external_agent_import` 可能滞后于 Claude Code。
- **Antigravity（`agy`）**：官方 `/learn` 落盘为 Rules 与 Skills；本插件只读 Rules，跳过 Skills、历史会话库、旧版 `knowledge/`、`rules.json` 与 `@` 外部文件包含语法。
  - **发现与顺序**：先全局（`<agyHome>/{AGENTS,GEMINI}.md`、`config/{AGENTS,GEMINI}.md`、`config/rules/*.md`，受 `agyIncludeGlobal` 控制），再工作区（最近 `.git` 根向下到 `cwd`，非 git 目录仅扫 `cwd`：`GEMINI.md`、`.agents/{AGENTS,GEMINI}.md`、`.agents/rules/*.md`、`.agent/rules/*.md`）。跳过 `<dir>/AGENTS.md` 及指向同目录 `AGENTS.md`/`CLAUDE.md` 的符号链接，避免与 `dsh-agent-instructions` 重复。同级文件按字节序路径排序，不依赖 locale。linked worktree 在**完成当前工作区规则分类后**判断是否回退主仓库：仅当无有效规则、无空白文件且无读/校验错误时回退；空白文件视为显式清空，不回退主仓库。
  - **安全边界**：发现阶段先对候选路径与中间目录（`.agents`、`.agent`、`config`、`rules`）调用 `lstat` **直接拒绝符号链接**（包括指向同一仓库内部的链接，防止 `GEMINI.md -> .env`、`.agents/GEMINI.md -> ../.env` 或 `.git/config` 泄露本地未跟踪文件；仅对指向同目录已跳过 `AGENTS.md`/`CLAUDE.md` 的独立文件符号链接静默跳过，其余记警告一次），再解析 `realpath` 校验落在允许根（工作区根/主仓库根或 `agyHome`）内、后缀为 `.md` 且工作区路径不落在 `.git/` 下，并核对 `(dev, ino)` 与 `lstat` 一致。同目录 `AGENTS.md`/`CLAUDE.md` 仅用于去重，遇到符号链接环或不可读错误时记录警告并忽略，不拖垮有效 AGY 规则加载。linked worktree 主仓库推导拒绝符号链接 `.git`，要求规范 `gitdir` 直接位于 `<commondir>/worktrees/` 下且 `<gitdir>/gitdir` 反向指回当前 `.git` 文件，并拒绝 `core.bare = true` 或 `core.worktree` 指向其它目录的仓库。实际读取一律打开已校验的 `realPath`（带 `O_NOFOLLOW`），在 `fstat` 确认 `isFile()` 与 `(dev, ino)` 身份一致后再读，并在读后复核 `realpath` 仍在根内；规则目录同样在 `readdir` 前后校验 `O_DIRECTORY | O_NOFOLLOW` 与 `(dev, ino)` 并按 `realDir` 扫描。身份校验失败或 `ELOOP` 记警告并返回 `error`，绝不撤回。缓存键同时区分 `GEMINI.md` 与普通独立/规则文件，命中时校验 `(dev, ino, size, mtimeMs)`。Markdown 链接仅与已发现规则的路径比对，绝不打开或 `stat` 链接目标。
  - **渐进披露与去重**：有界 UTF-8 读取（`readIndex` / `readBoundedUtf8` / `readVerifiedBoundedUtf8`）统一剥离单个前导 UTF-8 BOM（`\uFEFF`），使完整读取与截断读取的解码一致；独立文件 fail-open 视作 `always_on`；`rules/*.md` 解析轻量 YAML frontmatter（同样剥离单个前导 `\uFEFF`，双引号标量解码 `\n`/`\r`/`\t`/`\"`/`\\` 并保留未知转义的反斜杠，拒绝不支持的块标量 `|`/`>` 头），明确区分“完整块内格式无效”（跳过）与“被单文件上限截断导致未闭合”（记警告并返回 `error`，不撤回）。`manual` 跳过，`always_on` 内联正文，`model_decision` 与 `glob` 输出按需索引行（`glob` 保留匹配模式）。解析**实际内联**的 `GEMINI.md` 中的 Markdown 链接（支持标签内一层嵌套方括号，过滤 `` ` ``/`~` 围栏代码块与行内代码跨度同时保留含行内代码的链接标签，忽略图片与 URI），抑制已被覆盖的 `model_decision` 索引行；`always_on` 与 `glob` 不被抑制。
  - **预算控制**：单文件上限 `agyMaxFileBytes`（默认 `24_000` UTF-8 bytes）；整条渲染消息（含包装提示语、路径、正文与索引）上限 `agyMaxTotalBytes`（默认 `32_000`，最小 `1_024` UTF-8 bytes）。超限时首轮贪心降级净减少字节最多的内联文件（同降幅按路径字节序升序），跳过降级后反致膨胀的候选（如 `description` 长于正文或展开大量链接）；`GEMINI.md` 被降级或截断时重新基于保留文本计算链接覆盖，未覆盖的 `model_decision` 自动补回索引。仍超限时裁剪索引行（先二分保留最长前缀，再继续扫描跳过超长行以保留后续短行），并在必要时进入次轮按内联字节降序降级剩余内联文件再裁剪索引（覆盖降级后整体暂增但裁剪可装入的 `GEMINI.md`）；若顺序降级仍无法装入，兜底按路径顺序逐一尝试仅保留单条内联文件并降级其余内联文件。若连完整包装加 1 条可见规则都放不下，返回 `error` 并警告，**禁止**直接截断 `<system-reminder>` 标签或注入空壳。撤回消息同样受 `agyMaxTotalBytes` 约束，过长时省略 `scopeLabel`。
- **独立快照与撤回**：每个启用来源各自注入一条 `user/message` snapshot（`sections[0].name` 记来源 id），去重、更新、错误隔离与撤回互不干扰；截断前缀全为空白时记警告并返回 `error`，绝不撤回。细节见 [去重投影](../architecture/2026-10-12-dedup-state-in-session-projection.md)、[替代与撤回](2026-10-12-snapshot-replacement-and-withdrawal.md) 与 [会话级开关](2026-10-26-session-memory-toggle.md)。
- **外部记忆优先级**：三来源提示语均声明外部记忆仅作参考上下文，不覆盖当前用户指令与宿主约束。

## Alternatives considered

- **拆成三个独立插件（claude / codex / agy）。** 各自边界极窄，但会争夺 `/memory` 命令名并在 composer 工具栏塞入三个按钮，且重复投影与命令脚手架。
- **把三个来源全部塞进 `src/locate.js`。** 省去目录与 re-export，但 frontmatter 解析、边界校验、链接去重与预算循环会让单文件迅速膨胀且难以独立维护。
- **合并为单条 snapshot 消息。** 每次只写一条事件，但关闭单个来源、单来源读盘失败或单来源小改都会连累其余来源并破坏“关闭不撤回已展示内容”的契约。
- **读取 Codex SQLite 或按 `cwd` 猜测过滤 `memory_summary.md`。** SQLite 属于 Codex 内部流水线状态而非其注入面，且引入原生/新依赖；启发式切分摘要易漏掉跨项目偏好，不如原生透传并在 UI 显式标注“全局记忆 · 跨项目”。
- **对跨 Claude / Codex / AGY 内容做语义去重。** 能进一步压缩 token，但需要额外启发式或模型调用，容易误删较新或有细微差异的条目；第一版保持确定性链接去重 + 默认全关 + 独立开关。

## Consequences

- **收益**：一个插件覆盖三类外部 agent 的持久记忆，且新增来源只需追加 `src/sources/<id>.js`；AGY 确定性去重与 32 KB 硬预算防止重复索引膨胀；独立快照避免单源变动重复消耗 token；`realpath` 边界防止陌生仓库借符号链接泄露外部文件。
- **代价**：`claudeMemory` 与 `claudeMemoryMode` 投影均升至 `stateVersion: 3`（旧 checkpoint 丢弃并从日志重算）；`GEMINI.md` 与 `Claude Code MEMORY.md` 若由用户同步并同时开启，仍会并存两份（由用户按需勾选其一）。
- **重访触发条件**：当项目开始使用 `rules.json` 或 `@` 外部文件包含时再补 manifest/展开；当用户频繁在无规则目录下打开开关造成困惑时再在 UI 区分“已开启”与“实际可用”；当单工作区 `always_on` 文件增至数十至数百篇（每篇 1,200 B、32 KB 预算下，同步渲染实测 40 篇约 4 ms、80 篇约 29 ms、120 篇约 92 ms、160 篇约 275 ms、200 篇约 628 ms，受首轮探测最坏立方级复杂度影响）或常驻进程访问数千仓库时，再优化降级循环的重复拼接并给 `cache` 增加上限淘汰。

## Testing

- `npm test`：覆盖 `locate`、`sources`（含 `O_NOFOLLOW`/`(dev, ino)` 校验、截断 frontmatter 与闭合畸形块区分、极小总预算返回 `null` 与撤回预算、分类后 worktree 回退、围栏/行内代码过滤）、`plugin`（含选择性压缩重注、重开不重注、读错恢复、批量写入失败原子性、真实 `SessionProjectionRegistry` 恢复）与 `client`（菜单交互、旧 view 隐藏）。
- `node .agents/skills/dsh-gate-every-rule/scripts/run-gates.ts`：7 项门禁全过。
