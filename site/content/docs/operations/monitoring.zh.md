---
title: "监控与链路追踪"
description: "检查服务状态，导出 OpenTelemetry 数据，并选择追踪数据的保存位置。"
weight: 38
lastmod: 2026-12-26
translationKey: docs/operations/monitoring
---

本页面向维护 Server 的管理员，介绍健康检查、日志、OpenTelemetry 导出与追踪后端。只想查看某次任务的执行过程，直接使用[用量与执行追踪]({{< relref "/docs/guides/observability" >}})，它无需任何额外配置。

## 健康检查

| 地址 | 返回 200 时表示 | 用途 |
| --- | --- | --- |
| `/api/health/live` | 进程正在运行 | 判断是否需要重启 |
| `/api/health/ready` | 已完成初始化，并能连接数据库 | 判断是否可以接收请求 |

两个地址都不需要认证。未就绪时 `ready` 返回 503。首次部署时，在完成 Setup 之前它会一直返回 503，不要因此反复重启容器。

Docker Compose 示例：

```yaml
services:
  agw:
    image: ghcr.io/zxyao145/agw:<version>
    ports:
      - "127.0.0.1:30816:8080"
    volumes:
      - agw-data:/data
```

由外部监控系统或反向代理定期请求 `http://127.0.0.1:30816/api/health/ready`。

## 需要关注的内容

| 内容 | 查看位置 | 为什么重要 |
| --- | --- | --- |
| `ready` 状态 | 健康检查 | 数据库断开时，新请求会失败 |
| 错误日志 | `<AgwLogDir>/agw-error-*.log` | 记录未处理的失败 |
| `Parked` 投递 | **Events → Deliveries** | 已达到重试上限，需要人工处理 |
| **Waiting records** | **Events** | 长时间存在表示事件没有正常派发 |
| 磁盘空间 | 数据目录与日志目录 | 会话、追踪、事件与日志会持续增长 |

日志文件的保留规则见[配置与认证]({{< relref "/docs/operations/configuration" >}})。

## 导出 OpenTelemetry

设置接收端地址后，Server 通过 OTLP 导出链路追踪、指标和日志：

```bash
OpenTelemetry__OtlpEndpoint=http://collector:4317
```

留空时不导出。每个回合对应一条完整的链路，从接收请求开始，到回合结束为止；分布式执行切换到其他节点后仍属于同一条链路。

| Span | 表示 |
| --- | --- |
| `turn` | 整个回合 |
| `invoke_agent {agent}`、`invoke_workflow {agentflow}` | Agent 或 Agentflow 的一段执行 |
| `step {n}`、`superstep {n}` | 执行步骤 |
| `chat {model}` | 一次模型请求 |
| `execute_tool {tool}` | 一次工具调用 |

常用的查询属性：

| 属性 | 用途 |
| --- | --- |
| `agw.turn.id` | 查找一个回合 |
| `gen_ai.conversation.id` | 查找一个会话的全部回合 |
| `agw.project.id` | 按 Project 筛选 |
| `gen_ai.agent.name` | 按 Agent 筛选 |
| `gen_ai.tool.name` | 按工具筛选 |

### 是否导出对话内容

`OpenTelemetry:CaptureMessageContent` 默认为 `true`，导出的数据包含提示词、模型回复、工具参数与结果，AGW 不做脱敏。监控系统可以被更多人访问时，设为 `false`：

```bash
OpenTelemetry__CaptureMessageContent=false
```

长对话会产生较大的数据。接收端拒绝过大的消息时，提高它的接收上限，或关闭内容导出。

## 选择追踪数据的保存位置

`Traces:Provider` 决定 Trace 页面从哪里读取详情：

| 值 | 保存位置 | 适合 |
| --- | --- | --- |
| `Database`（默认） | AGW 数据库，内容加密保存 | 大多数部署 |
| `Tempo` | Grafana Tempo | 已使用 Tempo，或执行量较大 |
| `Jaeger` | Jaeger 2.x | 已使用 Jaeger |

使用外部后端时，AGW 数据库只保存每个回合的概要。必须同时配置导出地址和查询地址，并让两者指向同一个后端与租户。

Tempo：

```json
{
  "OpenTelemetry": { "OtlpEndpoint": "http://collector:4317" },
  "Traces": {
    "Provider": "Tempo",
    "Tempo": { "Endpoint": "http://tempo:3200" }
  }
}
```

Jaeger（查询使用 gRPC，默认端口为 `16685`）：

```json
{
  "OpenTelemetry": { "OtlpEndpoint": "http://jaeger:4317" },
  "Traces": {
    "Provider": "Jaeger",
    "Jaeger": { "Endpoint": "http://jaeger:16685" }
  }
}
```

| 配置项 | 默认值 | 用途 |
| --- | --- | --- |
| `Traces:MaxTreeNodes` | `500` | 详情页最多显示的步骤数 |
| `Traces:MaxContentBytes` | `262144` | 单次详情返回的内容上限 |
| `Traces:Tempo:Username` / `Password` | 空 | Tempo 的 Basic 认证，两项需同时设置 |
| `Traces:Tempo:TenantId` | 空 | 多租户 Tempo 的 `X-Scope-OrgID` |
| `Traces:{Tempo,Jaeger}:TimeoutSeconds` | `15` | 查询超时，范围为 1–120 秒 |
| `Traces:{Tempo,Jaeger}:MaxResponseBytes` | `8388608` | 查询响应的大小上限 |

修改后重启全部 Host；分离部署时，Control Plane 与 Data Plane 使用相同的设置。已有的追踪仍留在原来的后端，切换后在 Trace 页面中无法查看其详情。

## 验证

1. 在 Chat 中运行一个会调用工具的小任务。
2. 在 **Overview → Trace** 中打开它，确认能看到步骤与内容。
3. 复制 Trace ID，在监控系统中搜索同一条链路。

页面能列出执行但无法打开详情时，检查查询地址、网络和租户；监控系统中没有数据时，检查 `OtlpEndpoint` 与接收端日志。

## 实现与参考

- [Trace configuration](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Host/Hosting/ExecutionTraceConfiguration.cs)
- [Span and attribute names](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Shared/Diagnostics/AgwTelemetry.cs)
- [Deployment](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
