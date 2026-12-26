---
title: "管理 API"
description: "认证方式、统一响应格式，以及按功能分组的接口路径。"
weight: 20
lastmod: 2026-12-26
translationKey: docs/reference/http-api
---

管理 API 用于查询和修改 Agent、Project、Job 等资源。本页帮助你找到所需接口；请求与响应的完整字段以运行实例的 OpenAPI 为准。启动 Agent 并接收流式回复使用 SignalR，参见[在脚本中调用 Agent]({{< relref "/docs/examples/api-automation" >}})。

## 认证

自动化程序使用 API Key：

```http
Authorization: Bearer agw_<your-token>
```

请求以 API Key 创建者的身份执行，只能访问该用户的资源。访问其他用户的资源时，返回结果与资源不存在相同。

浏览器使用登录 Cookie。此时 POST、PUT、DELETE 请求还需要从 `GET /api/auth/antiforgery` 取得 `requestToken`，并放入 `X-CSRF-TOKEN` 请求头。使用 API Key 的请求不需要。

管理 API Key 和修改管理员密码需要在 Web 中登录后操作，不能使用 API Key 完成。

## 响应格式

```json
{ "code": 0, "title": "OK", "data": {} }
```

| 字段 | 含义 |
| --- | --- |
| `code` | `0` 表示成功，其他值为 7 位错误码 |
| `title` | 结果说明，失败时为错误信息 |
| `data` | 业务数据，失败或没有数据时可能不存在 |
| `errors` | 参数校验失败时，按字段列出的原因 |

失败时 HTTP 状态码与错误码的前三位一致，参见[错误码]({{< relref "/docs/reference/error-codes" >}})。时间字段使用带时区的 RFC 3339 格式。

分页接口使用 `pageIndex`（从 1 开始）和 `pageSize`，返回 `items`、`total`、`pageIndex` 与 `pageSize`。

## 服务状态

| 接口 | 用途 | 需要认证 |
| --- | --- | --- |
| `GET /api/health/live` | 进程是否在运行 | 否 |
| `GET /api/health/ready` | 是否已初始化并能连接数据库；未就绪时返回 503 | 否 |
| `GET /api/server-info` | Server 版本、API 主版本与初始化状态 | 否 |

## 按功能查找接口

| 功能 | 路径 |
| --- | --- |
| Agent | `/api/agents`、`/api/agents/paged` |
| Agent 能力查询 | `/api/agents/permission-capabilities`、`/api/agents/input-capabilities` |
| Agentflow | `/api/agentflows`，修订版本 `/revisions`，发布 `/published`，校验 `/validate` |
| Project | `/api/projects` |
| 会话 | `/api/projects/{projectId}/conversations`，消息 `/{conversationId}/messages` |
| 模型提供商 | `/api/providers`、`/api/models`、`/api/model-providers` |
| Job | `/api/jobs/list`、`/create`、`/update`、`/enable`、`/delete`、`/runs/list` |
| 事件 | `/api/events/publish`、`/list`、`/chain` |
| 事件来源 | `/api/events/sources/list`、`/create`、`/update`、`/enable`、`/rotate-secret`、`/test` |
| 订阅与投递 | `/api/events/subscriptions/*`、`/api/events/deliveries/*` |
| Webhook 接收 | `POST /api/events/webhooks/receive?sourceId=`，由来源的密钥或签名认证 |
| 通知 | `/api/notifications/list`、`/read`、`/answer`，实时推送 `/stream`（SSE） |
| Skill | `/api/skills`、`/api/skills/paged` |
| 工具目录 | `/api/tools/catalog`、`/api/tools/detail` |
| MCP 服务 | `/api/mcp-tool-servers`，连接测试 `/connect` |
| 集成 | `/api/integrations/plugins`、`/api/integrations/connections` |
| 用户记忆 | `/api/user-memories/paged` |
| 文件与 Git | `/api/files/*`、`/api/files/repositories/*` |
| 执行追踪 | `/api/execution-traces`、`/detail`、`/node` |
| 用量统计 | `/api/dashboard/stats` |
| Server 扩展 | `/api/extensions` |

执行追踪列表的 `pageSize` 只接受 10、20 或 50。

## 查看完整定义

在 Development 环境中启动 Standalone 或 Control Plane，可以访问 OpenAPI 文档与 Scalar 参考页。生产环境不提供这些页面。从源码运行的方法见[开发环境]({{< relref "/docs/development/setup" >}})。

AGW 在 1.0 之前可能调整接口。升级 Server 后，应重新核对自动化程序使用的字段。

## 示例

创建一个 Project：

```bash
curl -s "$AGW_URL/api/projects" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"demo","workspace":"/work/demo"}'
```

查看最近失败的投递（`state` 为 `6` 表示 `Parked`）：

```bash
curl -s "$AGW_URL/api/events/deliveries/list?state=6" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  | jq '.data.items[] | {id, attempt, lastError}'
```

## 实现与参考

- [API client types](https://github.com/zxyao145/agw/tree/main/src/clients/packages/api)
- [Authentication](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Auth/README.md)
