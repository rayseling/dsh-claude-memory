# dsh-claude-memory

DeepSeek Harness 的只读跨 Agent 记忆插件:按会话开关在每轮第一步注入 **Claude Code**、**Codex** 与 **Antigravity (AGY)** 维护的持久记忆或规则索引,详情文件由模型按需 `cat` 读取。

Read-only cross-agent memory reader for DeepSeek Harness covering Claude Code, Codex, and Antigravity, with per-source session toggles and on-demand detail loading.

## 支持的来源

| 来源 | 作用域 | 读取位置 | 截断上限 |
| --- | --- | --- | --- |
| `claude` | 当前项目 | `<claudeHome>/projects/<slug>/memory/MEMORY.md`（git 根 → worktree 主仓库 → `cwd`） | 200 行 / 25,000 UTF-16 单位 |
| `codex` | **全局 · 跨项目** | `<codexHome>/memories_v2/memory_summary.md`（回退 `memories/memory_summary.md`） | 10,000 UTF-8 字节 |
| `agy` | 项目及全局 | 全局 `{AGENTS,GEMINI}.md`、`config/{AGENTS,GEMINI}.md`、`config/rules/*.md`；工作区 `GEMINI.md`、`.agents/{AGENTS,GEMINI}.md`、`.{agents,agent}/rules/*.md`（跳过 `<dir>/AGENTS.md`） | 单文件 24,000 B；总计 32,000 B |

- **AGY 渐进披露与去重**：`always_on` 与独立文件内联正文；`model_decision` 与 `glob` 输出按需索引行（`glob` 保留匹配条件）；`manual` 与非法 `trigger` 跳过。已内联 `GEMINI.md` 中通过 Markdown 链接覆盖的 `model_decision` 规则不重复列出；`GEMINI.md` 截断或降级时自动补回未覆盖索引。超限时优先将大文件降级为指针。拒绝符号链接（含根内链接,仅静默跳过指向同目录 `AGENTS.md`/`CLAUDE.md` 的链接）,不跟随链接读外部文件。
- **独立快照与撤回**：每个启用来源各自注入一条 `user/message`（`kind: 'plugin:claude-memory'`、`form: 'snapshot'`、`sections[0].name` 为来源 id）,紧跟本轮用户消息之后。去重、更新、错误隔离与撤回互不干扰；截断文案与完整文案分离；读失败或截断前缀全为空白仅警告、不撤回。
- **按来源开关**：默认全部关闭。命令 `/memory [claude|codex|agy|all] on|off | status`（`/memory on` 仅开 `claude`, `/memory off` 全关）,每次变更写入一条原子 `{ read }` 记录,关闭不删除已展示内容。Web composer 模型选择旁提供 `记忆：关 ▾` / `记忆：n/3 ▾` 多选菜单（标明 Codex 为跨项目）。
- **只读与边界**：不写任何外部文件、不读 SQLite、不纳入 Skills 与原始聊天日志。子代理默认不注入；无 `header.cwd` 不注入。详见 [多来源设计](.agents/notes/implemented/feature/2026-12-15-multi-source-memory.md)。

## 安装

在 profile 目录以 `link:` 安装,并将 `"dsh-claude-memory"` 加入 `package.json` 的 `dsh.profile.bundles`,然后重启 profile:

```sh
cd ~/.dsh/profiles/web
pnpm add link:/path/to/dsh-claude-memory
```

## 配置

在 profile 的 `cordis.patch.yml` 按 id `claude-memory` 覆盖:

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `claudeHome` | `~/.claude` | Claude Code 配置目录 |
| `maxLines` / `maxChars` | `200` / `25000` | Claude 索引上限 |
| `codexHome` | `~/.codex` | Codex 配置目录 |
| `codexMaxBytes` | `10000` | Codex 摘要 UTF-8 字节上限 |
| `agyHome` | `~/.gemini` | Antigravity 配置目录 |
| `agyMaxFileBytes` / `agyMaxTotalBytes` | `24000` / `32000` | AGY 单文件与总快照字节上限 |
| `agyIncludeGlobal` | `true` | 是否包含 `agyHome` 下全局规则 |
| `includeSubagents` | `false` | 是否注入子代理会话 |
| `readByDefault` | `{ claude: false, codex: false, agy: false }` | 各来源默认开关（兼容旧键 `enabledByDefault`,仅作用于 `claude`） |

## 升级注意

- 0.2.0 起 `maxBytes` 改名 `maxChars`（UTF-16 单位）；0.3.0 起 `/memory` 需 `appendPluginRecord`。
- 0.4.0 起默认关（[指南](docs/upgrade-guide/v0.3.0/memory-default-off/guide.md)）；0.5.0 起需 dsh ≥ 0.2.2-alpha.2；0.6.0 起需 dsh ≥ 0.2.3-alpha.4。
- 0.7.0 起新增 `codex`/`agy` 来源、投影升至 `stateVersion: 3`、wire view 改为 `{ sources }`（[指南](docs/upgrade-guide/v0.6.0/multi-source-memory/guide.md)）。

## 开发

```sh
npm test   # node --test（需本地 node_modules 解析 peer 依赖）
node .agents/skills/dsh-gate-every-rule/scripts/run-gates.ts
```
