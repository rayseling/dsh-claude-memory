# Agent Note: 会话级按来源 memory 开关

Status: implemented

## Problem

插件支持 `claude`、`codex`、`agy` 三个只读来源,其中 Codex 为全局跨项目摘要,AGY 与 Claude 之间可能存在同步副本。需要每会话独立、按来源控制的持久开关:默认全关、普通续聊与压缩后保持、关闭不删除已展示内容,同时兼容旧版 `enabledByDefault` 配置、旧日志记录与 `/memory on` 习惯。

## Decision

`/memory [claude|codex|agy|all] on|off | status` 控制当前会话各来源开关;未显式切换的来源取 `readByDefault`(默认 `{ claude: false, codex: false, agy: false }`)。

- **配置兼容**：保留 `enabledByDefault`,仅在 `readByDefault.claude` 未显式提供时生效(Schemastery 中 `readByDefault.claude` 不设 `.default(false)`,运行时按 `readByDefault?.claude ?? enabledByDefault ?? false` 解析,从而区分“省略”与“显式 `false`”)。
- **fail-safe 命令语义**：空参数或 `status` 查看全部来源;`/memory on` 仅开启 `claude`(避免升级后习惯性操作意外引入跨项目 Codex 记忆);`/memory off` 立即关闭全部来源;`/memory all on|off` 显式批量开关;`/memory <source> on|off` 切换单个来源。
- **投影与原子记录**：`claudeMemoryMode`(`stateVersion: 3`)与 [`claudeMemory`](../architecture/2026-10-12-dedup-state-in-session-projection.md) 分离,状态为 `{ read: Record<string, boolean> }`,只保存显式切换过的来源并保留未知键。每次有变动的命令操作只调用一次 `appendPluginRecord(session, 'plugin:claude-memory/mode', { read: patch })`(带 `ignorable: true`),保证批量开关原子提交且仅返回一个 `sourceEventSeq`;无变动不追加记录。折叠同时兼容历史 `{ enabled }`(映射为 `claude`)与 `{ source, enabled }`;surface replacement 与压缩不碰它。
- **执行时机**：`agent/pre-step` 在 `step === 1` 先检查子代理、`cwd` 与各来源开关;关闭的来源不 stat、不读、不注入、不撤回,也不删除已展示的 snapshot。异步读取完成后再次读取开关,剔除中途被关闭的来源。
- **命令归属**：命令用稳定 `definitionId: 'dsh-claude-memory'` 注册;缺少 `appendPluginRecord` 或命令名冲突时仅记警告,注入继续。

## Client half

[src/client.js](../../../../src/client.js) 为无构建 `__ModuleLoader__.load` 闭包,在 `conversation.input.right`(`order: 0`)注册 `MemoryMenu`。

- 服务端 wire view 为 `{ sources: [{ id, enabled }] }`,按解析后的 3 位布尔向量复用冻结对象引用(最多 8 份),满足宿主 `Object.is` 去重契约;`useProjection('claudeMemoryMode')` 缺失或不含数组 `sources`(旧服务端)以及子代理会话下静默返回 `null`。
- 触发按钮全关显示 `记忆：关 ▾`,开启时显示 `记忆：{enabled}/{total} ▾`(数字仅表示允许读取的来源数,避免工具栏过宽)。
- 下拉菜单按 view 渲染 `menuitemcheckbox` 行并展示作用范围副标题(Claude Code `当前项目记忆`、Codex `全局记忆 · 跨项目`、Antigravity `项目及全局规则`),底部提供 `全部开启` / `全部关闭`(分别调用 `/memory all on` / `/memory all off`)。支持点击外部与 `Esc` 关闭;切换会话或 `sources` 变化时清空 `busy`/`error`。执行前经 `remote.commands.list` 校验 `definitionId`。

## Alternatives considered

- **直接废弃 `enabledByDefault` 并让 `/memory on` 打开全部来源。** 语义更短,但会让升级后的旧配置失效,也会让老用户执行 `/memory on` 时意外把跨项目 Codex 记忆写入会话日志。
- **批量开关时每个来源各写一条模式记录。** 若中途写入失败会产生部分开启/关闭状态;合并为单条 `{ read: patch }` 原子提交更简单可靠。
- **在 UI 按钮或菜单里同时探测当前目录是否有记忆文件。** 体验更细,但需要额外 wire 通道或客户端侧状态同步,留作后续增强。

## Consequences

- **收益**：用户可在单会话内按需组合三个来源,批量开关原子生效,旧配置与旧日志平滑保留对 Claude Code 的选择。
- **代价**：`claudeMemoryMode` 升至 `stateVersion: 3`,旧 checkpoint 丢弃并从日志重算;wire view 形态从 `{ enabled }` 变为 `{ sources }`,新客户端面对旧服务端会隐藏菜单,未刷新的 0.6.0 页面面对新服务端则会把 `{ sources }` 误判为开启并一直显示“开”(需重启后刷新浏览器);shipped headless/ACP 无命令 adapter 时仍只能依赖 `readByDefault` / `enabledByDefault`;`peerDependencies` 中的预发布范围按 semver 只匹配同 `major.minor.patch` 的预发布版,后续新 minor/patch 预发布可能被 pnpm 判为不满足,正式版不受影响。
