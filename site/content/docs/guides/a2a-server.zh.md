---
title: "通过 A2A 对外提供 Agent"
description: "让其他 Agent 系统发现并调用 AGW 中的 Agent，了解认证、任务生命周期与限制。"
weight: 35
lastmod: 2026-12-26
translationKey: docs/guides/a2a-server
---

A2A（Agent2Agent）是 Agent 系统之间互相调用的协议。AGW 可以作为 A2A 服务端，把你创建的 Agent 提供给其他系统：对方先读取 Agent Card 了解有哪些 Agent，再发送消息创建任务，并接收流式结果。

需要反过来在 AGW 中调用远程 A2A Agent 时，参见[接入外部 Agent]({{< relref "/docs/guides/external-agents" >}})。

## 准备工作

- 一个能在 Chat 中正常运行的 Agent。A2A 执行无人值守，任务中不能依赖人工审批或回答。
- 一个 API Key：在 Web 的 **Settings → Server access** 中创建。所有 A2A 地址都需要认证，调用方只能看到并运行 API Key 所属用户的 Agent。
- 分离部署中，把 `/a2a/*` 和 `/.well-known/agents.json` 转发到 Data Plane，参见[分离部署]({{< relref "/docs/operations/split" >}})。

## 地址

`{agentName}` 是 Agent 的 **Name**（创建表单中的 Name (Optional) 字段），区别于用于展示的 Display Name。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /.well-known/agents.json` | 列出当前用户的全部 Agent |
| `GET /a2a/{agentName}/.well-known/agent-card.json` | 读取一个 Agent 的 Agent Card |
| `POST /a2a/{agentName}` | JSON-RPC 2.0 入口 |

请求头 `A2A-Version` 可以省略；填写时支持 `0.3` 和 `1.0`。

## 发现 Agent

```bash
export AGW_URL=http://localhost:30816
export AGW_TOKEN=agw_your_token

curl -s "$AGW_URL/.well-known/agents.json" \
  -H "Authorization: Bearer $AGW_TOKEN"
```

返回值是 Agent Card 数组。每张 Card 包含 `name`、`description`、`version` 和 `capabilities`，其中 `capabilities.streaming` 为 `true`。Card 不包含接口地址，调用时按上表的路径拼接。`description` 取自 Agent **Instructions** 的前 200 个字符，对外提供前应检查这段内容是否适合公开。

## 发送消息

```bash
curl -s "$AGW_URL/a2a/doc-reviewer" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": "1",
    "method": "SendMessage",
    "params": {
      "message": {
        "role": "ROLE_USER",
        "messageId": "msg-1",
        "parts": [{ "text": "审查这句话是否有歧义：保存后立即生效。" }]
      }
    }
  }'
```

`SendMessage` 在任务结束后返回，`result.task.status.state` 为 `TASK_STATE_COMPLETED` 表示成功，`artifacts` 中依次包含 Agent 的回复、工具活动和 Token 用量，最后一项文本通常是完整回复。需要边执行边接收时，使用 `SendStreamingMessage`，响应是 SSE 流；使用 `curl` 时加上 `-N`。

设置 `params.configuration.returnImmediately` 为 `true` 时，请求会立即返回任务，执行在后台继续，之后用 `GetTask` 查询。

## 支持的方法

| 方法 | 作用 |
| --- | --- |
| `SendMessage` | 发送消息并等待结果 |
| `SendStreamingMessage` | 发送消息并以 SSE 接收过程 |
| `GetTask` | 查询一个任务 |
| `ListTasks` | 分页列出任务，`pageSize` 为 1–100 |
| `CancelTask` | 取消正在执行的任务 |
| `SubscribeToTask` | 重新订阅尚未结束的任务 |

推送通知相关方法返回“不支持”错误，未知方法返回 JSON-RPC 错误 `-32601`。

## 任务与上下文

- 首次发送消息时省略 `taskId`，Server 会生成任务 ID。任务 ID 是 GUID。
- 使用相同的 `contextId` 可以让后续消息延续同一段对话。
- 已完成、失败或取消的任务不能继续接收消息，也不能重新订阅；需要继续时用同一个 `contextId` 创建新任务。
- A2A 任务在名为 `a2a` 的内建 Project 中运行。Agent 需要读写文件时，应检查该 Project 的工作目录与工具配置。对话记录也保存在这个 Project 中，可以在 Chat 中查看。

## 排查

| 现象 | 检查 |
| --- | --- |
| 返回 401 | API Key 是否正确，请求头是否经过代理后仍然存在 |
| 提示 `AgentHandler not found` 或 `No agent handler configured` | 路径中使用的是否为 Agent 的 Name，Agent 是否属于 API Key 的所有者 |
| 任务失败 | 在 **Overview → Trace** 中按 Project `a2a` 查找该次执行 |
| 任务因需要确认而失败 | 移除需要审批或提问的步骤，或改为在 Chat 中运行 |
| 流式内容最后才一次性出现 | 关闭反向代理对 `/a2a/` 的响应缓冲 |

## 实现与参考

- [A2A routes](https://github.com/zxyao145/agw/blob/main/src/server/Agw.A2A/Extensions/A2ARoutesBuilderExtensions.cs)
- [JSON-RPC methods](https://github.com/zxyao145/agw/blob/main/src/server/Agw.A2A/AgwA2AJsonRpcProcessor.cs)
- [A2A protocol](https://a2a-protocol.org/)
