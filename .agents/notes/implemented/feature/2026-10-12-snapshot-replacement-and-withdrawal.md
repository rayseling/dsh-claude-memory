# Agent Note: snapshot 的替代语义、摘要去重与撤回

Status: implemented

## Problem

`form: 'snapshot'` 只是给消费者的语义,宿主不会删旧消息:新 snapshot 注入后,旧的仍留在模型上下文里。索引在会话中途可能变化、消失或读不到,每种情况模型看到的都必须是"现状"。

## Decision

- **按来源独立 snapshot**：`claude`、`codex`、`agy` 各自拥有独立的 `user/message` snapshot（以 `source.sections[0].name` 标识），替代、去重、读错隔离与撤回严格限定在自身来源内。
- **区分完整与截断文案**：未截断时声明完整替代对应来源此前展示的快照、缺失条目视为不存在；截断、降级或裁剪索引行时只声明替代可见部分，明确不能据此判定未展示条目已不存在，并提示直接读原文件。
- 摘要(digest)相同不注入;不同就注入对应来源的新 snapshot 覆盖。
- 记忆消失要撤回:展示过的来源全部文件缺失(stat 得 ENOENT/ENOTDIR)或完整读取后为空,注入一条该来源的撤回 snapshot;它同样带 digest,只进一次。
- 读不到或截断空白前缀不算消失:读失败、非 absence 的 stat 错误,以及**截断后可见部分全为空白**(真实内容可能在读取上限之后)都说明不了文件已清空,统一记每会话一次警告、保留旧状态、绝不撤回(截断空白按 `(size, mtimeMs)` 缓存以避免重复读盘,I/O 失败不缓存)。

## Alternatives considered

- **依赖宿主删除旧 snapshot。** 最省事。宿主没有这个行为,`form` 只是语义标记。
- **冷缓存时对比加一次抖动,再决定是否撤回。** 想避免瞬时读失败触发撤回。0.2.0 这么做过,反而造出了假撤回;改为按错误类型判别后不需要抖动。

## Consequences

- 收益:模型上下文里任何时刻都有一份自称"当前完整"的索引;索引被删后模型不会继续引用旧条目。
- 代价:每次索引内容变化都多一条 `user/message` 进日志;读失败场景只能警告,模型会继续用上一份已展示的索引。
- 事件形态见[注入消息事件](../architecture/2026-10-12-snapshot-user-message-event.md);"已展示"的判定来自[会话投影](../architecture/2026-10-12-dedup-state-in-session-projection.md)。
