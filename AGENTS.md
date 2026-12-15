# AGENTS.md

dsh-claude-memory 是 DeepSeek Harness(dsh) 的只读跨 Agent 记忆插件:在会话第一步按开关注入 Claude Code、Codex 与 Antigravity 的持久记忆索引。用法、配置、安装见 [README.md](README.md);这里只放必须遵守的规则和决策索引。

## 设计决策

理由、被否方案与后果在 `.agents/notes/implemented/`,改代码前先读,事实变了就地更新:

- 架构:[宿主注入](.agents/notes/implemented/architecture/2026-10-12-host-injection-not-model-discipline.md) · [`user/message` snapshot 事件](.agents/notes/implemented/architecture/2026-10-12-snapshot-user-message-event.md) · [会话投影去重](.agents/notes/implemented/architecture/2026-10-12-dedup-state-in-session-projection.md)
- 行为:[多来源接入与边界](.agents/notes/implemented/feature/2026-12-15-multi-source-memory.md) · [只读与按需加载](.agents/notes/implemented/feature/2026-10-12-index-only-read-only.md) · [替代语义与撤回](.agents/notes/implemented/feature/2026-10-12-snapshot-replacement-and-withdrawal.md) · [目录定位顺序](.agents/notes/implemented/feature/2026-10-12-memory-directory-location.md) · [子代理默认不注入](.agents/notes/implemented/feature/2026-10-12-subagents-not-injected-by-default.md)
- 开关:[按来源会话级开关](.agents/notes/implemented/feature/2026-10-26-session-memory-toggle.md)
- 修复:[无锚点放尾部](.agents/notes/implemented/bug-fix/2026-10-12-insert-at-tail-without-anchor.md)

## 代码约定

- 纯 ESM JS,无构建。`src/locate.js` 放共享异步 `node:fs` 辅助与有界读取(并 re-export 原 Claude 导出保 `./locate` 兼容);`src/sources/{claude,codex,agy}.js` 各实现单一来源,统一返回 `text | missing | blank | error`,均不 import 宿主包;`src/index.js` 只做挂载、投影、命令与注入。
- 宿主接口只用六个:`agent/pre-step`(必须 `await next()`)、`session.header.cwd/origin`、`ctx.sessionProjections.register`→句柄 `stateOf`、`createUserMessage`、可选 `ctx.commands.register`、`appendPluginRecord('plugin:claude-memory/mode')`。不碰同步读历史接口。
- 配置走 `@deepseek-ai/schemastery` 的 `Config`;`readByDefault.claude` 不设 `.default(false)`,运行时再回退到兼容键 `enabledByDefault` 与 `false`。
- `dsh.client` 指向手写 `src/client.js`(无构建,`__ModuleLoader__.load` 闭包);缺失或语法错误会让 `dsh web` 起不来,改完重启 `profile:web`。
- 测试用 `node --test`,不启动 dsh:`test/locate.test.js`、`test/sources.test.js` 用临时目录,`test/plugin.test.js` 驱动假 ctx/agent 与真实 Session/投影,`test/client.test.js` 验证前端闭包与导出。本地依赖需在 gitignored 的 `node_modules` 解析 `~/.dsh/profiles/node_modules` 以及 `deepseek-harness/packages/core/session-{store,data}`。

## 安装与验证

- profile 用 `link:` 装,并将包名加入 `dsh.profile.bundles`。在 profile 目录跑 `pnpm add link:…`;经 `deepseek-harness` 的 `pnpm dsh plugin` 转发会因继承 pnpm store 失败。
- 改源码不用重装,重启 web 用 `launchctl kickstart -k gui/$(id -u)/local.dsh.web`;headless 经 `pnpm dsh --profile headless "…"` 即时生效。
- 验证看 `zstd -dc ~/.dsh/sessions/<cwd-slug>/<session>/session.v4.jsonl.zstd` 中对应来源的 `plugin:claude-memory` `user/message`(紧跟用户消息之后)。
- `pnpm dsh web --dump-config | grep claude-memory` 可确认行已挂进 web 的 cordis 树。

## 不做的事

- 不写记忆、不读 SQLite、不摘要、不检索、不自建 dsh 记忆库;UI 只做模型选择旁的来源开关菜单。
- 不碰 dsh 主仓库;宿主接口变了只改这里。

## 开工规矩(skills)

- 非平凡改动按 [write-notes-like-deepseek](.agents/skills/write-notes-like-deepseek/SKILL.md) 同步 Agent Note。
- 每个 clone 跑一次 `git config core.hooksPath .githooks`([说明](.agents/notes/implemented/process/2026-10-12-git-hooks-and-ci-without-lefthook.md))。
- 推送前按 [dsh-pre-push-checks](.agents/skills/dsh-pre-push-checks/SKILL.md) 跑覆盖改动的检查;`node .agents/skills/dsh-gate-every-rule/scripts/run-gates.ts` 跑全部门禁。
- 改了 `cordis.patch.yml`、`Config`、投影/wire 或注入文案,同批按 [dsh-create-upgrade-guide](.agents/skills/dsh-create-upgrade-guide/SKILL.md) 写升级指南。
- 错误处理按 [dsh-error-handling](.agents/skills/dsh-error-handling/SKILL.md);注入文本按 [dsh-agent-experience](.agents/skills/dsh-agent-experience/SKILL.md);文档按 [dsh-prose-standard](.agents/skills/dsh-prose-standard/SKILL.md),清理推导痕迹用 [dsh-trim-cot-leakage](.agents/skills/dsh-trim-cot-leakage/SKILL.md)。
- 字数上限在 `.agents/doc-budgets.json`,只降不升([dsh-layer-instructions](.agents/skills/dsh-layer-instructions/SKILL.md))。
