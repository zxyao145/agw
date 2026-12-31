# @agw/execution-core

Platform-neutral 执行消息处理核心，供 Web / Desktop（通过 `@agw/chat`）与 Mobile 共享。

## 职责

包含与平台和传输实现无关的纯函数、运行时常量与定时策略，**不建立任何网络连接**。公共类型由 `@agw/execution-types` 提供，本包继续通过入口导出这些类型：

- 消息身份与流式合并（`src/message.ts`）
- 工具调用 / 结果的配对与分组（`src/tool-group.ts`）
- SignalR command 构建、message 级终态判断与共享重连间隔（`src/protocol.ts`）
- generation-aware 50ms 流式消息合批（`src/batcher.ts`）
- 通信事件订阅条件的校验与匹配（`src/chat-events.ts`）

传输与执行状态统一由 `@agw/chat-runtime` 的 `execution-hub.ts`、`execution-session.ts` 和 `execution-session-manager.ts` 管理，使用官方 `@microsoft/signalr`。Web/Desktop 通过 `@agw/chat` 展示；Mobile 通过 `@agw/chat-native` 适配，不在应用内维护第二套执行传输。

## 核心规则

### 消息身份（单一来源）

流式消息按**四元组**判同，避免不同轮次复用 `item_0` 等 ID 时串联：

```
streamingScopeId + messageId + role + author
```

- `scopeMessagesByUserTurn`：历史按 user 消息切 scope，user 之前用独立 fallback scope。
- `scopeStreamingMessage`：给单条消息打 scope（clone，不污染原对象）。
- `mergeStreamingMessages` 优先匹配末条消息。每批更新首次查找其他消息时从后向前搜索，再次查找时建立身份索引。文本追加到匹配的内容块，其他内容保持到达顺序。
- `getMessageStreamingScopeId`：优先读 `additionalProperties.streamingScopeId`（服务端持久化），再回退顶层字段。

### 工具配对

- `createMessageFragments`：把一条消息按 content 逐条拆成 `normal / result / function-call / function-result`，支持混合 content。
- `processMessages`：先按 `streamingScopeId + callId` 建立 call 组；result 优先命中同 scope，回放或恢复导致 scope 不一致时按 `callId` 关联到前序最后一个匹配的 call 组。完成配对后只按 call 的原始顺序输出，因此支持并发 call、乱序 result，并保留跨轮复用 callId 的隔离。

## 泛型：无损保留调用方类型

`message.ts` 与 `tool-group.ts` 的核心函数均为泛型，接收并返回调用方自己的消息类型：

- Web / Desktop：`AiMessage`（`author?: string`）
- Mobile：`AgwMessage`（`author?: string | null`）

因此本包**不 import `@agw/api`**，也不依赖任何客户端的类型定义。

## 消费方式

### pnpm Workspace

```jsonc
// 依赖声明
"dependencies": { "@agw/execution-core": "workspace:*" }
```

```ts
import { mergeStreamingMessages, processMessages } from "@agw/execution-core";
```

Web/Desktop 通过 `@agw/chat` 间接消费本包；`@agw/mobile` 作为同一 pnpm Workspace 的成员直接声明 `workspace:*` 依赖。Metro、Jest 和 TypeScript 都通过正常的 workspace package 解析，不维护源码 alias 或独立 lockfile。详见 [`mobile/README.md`](../../mobile/README.md) 的共享代码边界。

## 测试

```sh
pnpm --filter @agw/execution-core test
```
