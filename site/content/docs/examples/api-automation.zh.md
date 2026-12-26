---
title: "在脚本中调用 Agent"
description: "用 API Key 查询资源，通过 SignalR 执行 Agent，并读取会话与执行记录。"
weight: 40
lastmod: 2026-12-26
translationKey: docs/examples/api-automation
---

这个示例用一段 Node.js 脚本选择 Agent、发送任务并接收流式回复。它适合接入内部系统，或在 CI 中运行 Agent。

只需要让脚本触发任务、不必等待结果时，发布事件更简单，见本页最后一节。

## 准备

1. 在 Web 的 **Settings → Server access** 中创建 API Key。
2. 安装 Node.js，并在空目录中安装 SignalR 客户端：

   ```bash
   npm init -y
   npm install @microsoft/signalr
   ```

3. 设置环境变量。不要把 API Key 写进代码或提交到仓库：

   ```bash
   export AGW_URL=http://localhost:30816
   export AGW_TOKEN=agw_your_token
   ```

## 1. 查找 Project 与 Agent

```bash
curl -s "$AGW_URL/api/projects" -H "Authorization: Bearer $AGW_TOKEN" \
  | jq '.data[] | {id, name}'

curl -s "$AGW_URL/api/agents" -H "Authorization: Bearer $AGW_TOKEN" \
  | jq '.data[] | {id, name}'
```

管理 API 的响应都包含 `code`、`title` 和 `data`。`code` 为 `0` 表示成功，其他值见[错误码]({{< relref "/docs/reference/error-codes" >}})。

执行前可以确认目标支持的权限模式：

```bash
curl -s "$AGW_URL/api/agents/permission-capabilities?type=0&id=<Agent ID>" \
  -H "Authorization: Bearer $AGW_TOKEN"
```

## 2. 执行并接收回复

把以下内容保存为 `run-agent.mjs`：

```javascript
import { HubConnectionBuilder, HttpTransportType } from "@microsoft/signalr";
import { randomUUID } from "node:crypto";

const baseUrl = process.env.AGW_URL;
const token = process.env.AGW_TOKEN;
const [projectId, agentId, prompt] = process.argv.slice(2);
const conversationId = randomUUID();

const connection = new HubConnectionBuilder()
  .withUrl(`${baseUrl}/api/hubs/exec`, {
    accessTokenFactory: () => token,
    skipNegotiation: true,
    transport: HttpTransportType.WebSockets,
  })
  .build();

const finished = new Promise((resolve) => {
  connection.on("ReceiveMessage", (message) => {
    const control = message.additionalProperties?.type;
    if (control === "agw-turn-finished") resolve(message.additionalProperties.status);
    if (control) return;
    for (const content of message.contents ?? []) {
      if (content.type === "TextContent") process.stdout.write(content.content ?? "");
      if (content.type === "ErrorContent") console.error(content.content);
    }
  });
});

await connection.start();
await connection.invoke("DispatchCommand", {
  type: "SettingCommand",
  projectId,
  conversationId,
  permissionMode: "fullAccess",
});
await connection.invoke("SubscribeConversation", { resume: null });
await connection.invoke("DispatchCommand", {
  type: "ExecCommand",
  conversationId,
  turnId: randomUUID(),
  agentType: 0,
  agentId,
  stream: true,
  input: { contents: [{ type: "TextContent", content: prompt }] },
});

console.log(`\nTurn status: ${await finished}`);
await connection.stop();
```

运行：

```bash
node run-agent.mjs <Project ID> <Agent ID> "用一句话说明什么是工作目录"
```

终端会逐步输出回复，最后显示 `Turn status: completed`。

脚本依次完成以下操作：

| 步骤 | 说明 |
| --- | --- |
| `SettingCommand` | 把连接绑定到 Project 与会话。`conversationId` 由客户端生成，首次执行时才保存 |
| `SubscribeConversation` | 订阅会话，之后才能收到执行消息 |
| `ExecCommand` | 启动回合。`agentType` 为 `0` 表示 Agent，`1` 表示 Agentflow |
| `agw-turn-finished` | 回合结束，`status` 为 `completed`、`interrupted` 或 `failed` |

## 3. 继续同一个会话

再次执行时使用相同的 `conversationId` 和新的 `turnId`，Agent 就能接着之前的内容回答。上一回合结束前，不能在同一会话中启动新回合，否则返回错误码 `4090021`。

`turnId` 也用于安全重试：网络中断后用相同的 `turnId` 重新发送，会接回原来的回合，不会重复执行。

## 用于正式环境时

- **断线恢复**：连接中断不会停止执行。重新连接后再次发送 `SettingCommand`，并在 `SubscribeConversation` 中传入上次的 `turnId` 与 `cursor`，继续接收之后的消息。
- **人工交互**：无人值守脚本使用 `fullAccess`。收到 `interaction-request` 消息时，需要用 `HumanResponseCommand` 回答，或用 `InterruptCommand` 停止。
- **权限范围**：API Key 能访问创建者的全部资源。为自动化单独创建一个 API Key，不再使用时撤销。
- **分离部署**：`/api/hubs/exec` 由 Data Plane 提供，其他接口由 Control Plane 提供，应使用统一的入口地址。

完整的命令、消息顺序与恢复规则见[执行协议说明](https://github.com/zxyao145/agw/blob/main/docs/ws-flow.md)。

## 只触发任务，不等待结果

发布一个事件，由订阅决定运行哪个 Agent：

```bash
curl -s "$AGW_URL/api/events/publish" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "events": [{
      "id": "build-1024",
      "type": "ci.build.failed",
      "subject": "main",
      "summary": "主分支构建失败",
      "data": { "log": "https://ci.example.com/builds/1024" }
    }]
  }'
```

每次最多发布 20 个事件。`id` 相同的事件只处理一次，重复发布时响应中的 `duplicate` 为 `true`。以 `agw.` 开头的类型由系统保留。订阅的配置方法见[事件中心与通知]({{< relref "/docs/guides/events" >}})。
