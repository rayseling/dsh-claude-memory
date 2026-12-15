---
kind: upgrade-guide
description: "0.7.0 新增 codex 与 agy 只读来源,两个投影升至 stateVersion 3,wire view 与 /memory 输出变更为多来源形态"
---

# 多来源记忆开关与独立快照（0.6.0 → 0.7.0）

## 变更

0.7.0 在保留 Claude Code（`claude`）只读索引的同时,新增 Codex（`codex`）全局摘要与 Antigravity（`agy`）规则两个只读来源,新配置默认全关（已有 `enabledByDefault` 保持兼容）。以下外部可观察表面发生变化：

- **配置**：新增 `readByDefault`（`{ claude, codex, agy }`）以及 `codexHome`、`codexMaxBytes`、`agyHome`、`agyMaxFileBytes`、`agyMaxTotalBytes`（最小 `1024`）、`agyIncludeGlobal`。旧键 `enabledByDefault` 继续兼容并仅作用于 `claude`（当 `readByDefault.claude` 显式配置时以新键为准）。
- **命令**：新增 `/memory <claude|codex|agy|all> on|off`。`/memory on` 仅开启 `claude`, `/memory off` 关闭全部来源;回显改为 `Memory: claude <on|off>, codex <on|off>, agy <on|off>`（无变动时前缀 `Memory unchanged:`）。模式记录改为单条 `{ read: patch }`,旧日志中的 `{ enabled }` 与 `{ source, enabled }` 仍正常折叠。
- **投影与客户端**：`claudeMemory` 与 `claudeMemoryMode` 的 `stateVersion` 均从 `2` 升至 `3`;`claudeMemoryMode` 的 wire view 从 `{ enabled }` 变为 `{ sources: [{ id, enabled }] }`,composer 按钮改为多选下拉菜单。新客户端面对旧服务端会静默隐藏菜单。
- **注入消息**：每个启用来源独立注入一条 `user/message` snapshot（`sections[0].name` 为来源 id）,截断文案与完整文案分离。

## 迁移

1. 若 `cordis.patch.yml` 仅使用 `enabledByDefault: true`,可保持不变;需开启 `codex` 或 `agy` 时在 `id: claude-memory` 下改用 `readByDefault`：

   ```yaml
   config:
     readByDefault:
       claude: true
       codex: false
       agy: false
   ```

2. 若有脚本消费 `claudeMemoryMode` wire view 或匹配 `/memory` 回显,改为读取 `sources` 数组与新的 `Memory: ...` 格式。
3. 重启 profile（web：`launchctl kickstart -k gui/$(id -u)/local.dsh.web`）。旧投影 checkpoint 会自动从日志重算;在任一会话运行 `/memory status`,确认输出列出三个来源且与配置一致,composer 模型选择旁显示 `记忆：关 ▾`。
