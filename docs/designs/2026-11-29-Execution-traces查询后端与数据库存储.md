# Execution traces 查询后端与数据库存储

## 背景

Execution traces 以 `project_conversation_turn` 提供 Turn 列表和摘要，以 Tempo 提供 Step、模型请求和工具调用的详情。Agentflow 节点另由 `AgentflowNodeExecutionTraceCollector` 写入 `agentflow_trace`，旧 `GET /api/traces` 查询这张表。需要让同一套执行埋点支持 Agw 数据库、Tempo 和 Jaeger，并统一新追踪的写入路径。

## 设计目标

- 使用 `Traces:Provider` 选择 `Database`、`Tempo` 或 `Jaeger`。三种模式共用执行切面和详情树。
- `Database` 模式使用当前 Agw 数据库。`Tempo` 和 `Jaeger` 模式将执行 span 交给 OTLP 导出，运行时对 `trace` 表的新增和更新次数为零。
- 将 `agentflow_trace` 改名为 `trace`，使用实际的 Conversation ID 和 Turn ID 关联新记录，保留现有 Agentflow 节点历史。

## 详细设计

### 在 Activity 切面采集

保留现有 Turn、Segment、Step、模型和工具的 Activity。统一在 Activity 结束时处理追踪，数据库模式将完成的 Activity 转成现有的 `ExecutionTraceSpan` 数据结构，外部模式由 OpenTelemetry SDK 导出 Activity。数据库切面订阅 `Agw.Execution`、`Agw.GenAI` 和 `Agw.Agentflow.Execution.Persistence`，限制在所属 Turn 已明确的执行链路。切面使用 `Activity.DisplayName`，并保留模型消息、工具调用、人工交互事件和 Agentflow 节点属性。[现有执行 span 分类](../../src/server/Agw.Projects/Application/ExecutionTraces/ExecutionTraceProjection.cs#L310)

在 Turn 受理和 Segment 恢复时，以执行上下文提供 `TurnId`、`ProjectConversationId`、`ProjectId` 和 `Generation`。切面在跨线程写入前固定这些身份和 span 数据。Turn 受理成功后才提交根 span。数据库模式即使未配置 OTLP 地址，也要在受理 Turn 前注册监听器，使现有 `TraceParent` 生成逻辑生效。分体部署的 Control Plane 和 Data Plane 使用相同的 `Traces:Provider` 和追踪目标，让跨进程的 Segment 续用同一个 Trace ID。[Turn 根 span 的生成与提交](../../src/server/Agw.Agents.Execution/Turns/TurnAcceptanceService.cs#L138)

数据库模式使用有界队列批量写入，正常停机时在关闭期限内排空队列。批次重试沿用同一组 span ID。记录写入失败和队列丢弃的数量，日志只记录身份与错误原因。读取时延用现有 `partial` 和 `notFound` 规则处理缺失的根 span、结束 span 和父链。工具参数、工具结果及模型消息沿用 `OpenTelemetry:CaptureMessageContent`。

统一采集后移除现有 `AgentflowNodeExecutionTraceCollector` 的独立写入。Agentflow 节点保留 Activity，作为同一 Turn 追踪中的节点。外部模式只注册已有的 OTLP 导出路径和选中的查询读取器，`project_conversation_turn` 继续按正常执行流程保存摘要。

### 配置和读取

`Traces` 取代 `ExecutionTraces`。默认 `Provider` 为 `Database`。`Traces:MaxTreeNodes` 和 `Traces:MaxContentBytes` 延用 `500` 和 `262144` 的默认值。

- `Database` 通过 `IExecutionTraceReader` 查询 `trace`。独立于 `OpenTelemetry:OtlpEndpoint` 启用数据库采集。部署如果另行配置通用 OTLP 导出，仍按 `OpenTelemetry` 设置发送遥测，Agw 的详情查询始终使用数据库。
- `Tempo` 使用 `Traces:Tempo:Endpoint` 查询 `/api/v2/traces/{traceId}`。已有 Tempo 查询超时、响应大小限制、Basic 认证和租户设置迁到 `Traces:Tempo`。[Tempo 查询 API](https://grafana.com/docs/tempo/latest/api_docs/#query-v2)
- `Jaeger` 使用 `Traces:Jaeger:Endpoint` 调用 Jaeger 2.x 的稳定 gRPC 查询服务 `jaeger.api_v3.QueryService`。使用官方 Protobuf 定义读取 span，映射为 `ExecutionTraceSpan`。查询超时和整条 Trace 的累计响应大小默认分别为 15 秒和 8 MiB，与 Tempo 一致。[Jaeger 查询 API](https://www.jaegertracing.io/docs/2.23/architecture/apis/#trace-retrieval-apis)

外部模式继续用 `OpenTelemetry:OtlpEndpoint` 发送追踪。发送地址可以是 Collector，读取地址是 Tempo 或 Jaeger 的查询服务。部署时由 Collector 路由到同一后端和租户。启动校验所选外部模式的发送地址和查询地址。运行期间查询服务出错时返回已有的 `unavailable` 状态。

以本地 Jaeger 为例，`4317` 接收追踪，`16685` 提供 gRPC 查询。

```json
{
  "Traces": {
    "Provider": "Jaeger",
    "Jaeger": {
      "Endpoint": "http://127.0.0.1:16685"
    }
  },
  "OpenTelemetry": {
    "OtlpEndpoint": "http://127.0.0.1:4317"
  }
}
```

升级时将旧 `ExecutionTraces` 配置改到 `Traces`，已有 Tempo 部署显式设置 `Provider` 为 `Tempo`。发现旧配置键时，启动校验报出需要迁移的键。Provider 在启动时选定，切换时重启。详情只查当前选定的后端，切换前的记录仍可在原后端查看。

### 保持模块边界和权限

`trace` 沿用 `Agw.Agents` 的表归属。执行模块使用 Agents 的持久化接口提交 span。现有 `IExecutionTraceReader` 仍由 Projects 的详情查询调用。数据库读取器放在 `Agw.Infrastructure`，由 Host 选择注册。

详情请求按 `turnId` 从数据库查找 Turn 并校验所属 Conversation 和 Project。通过校验后，从该行的 `TraceParent` 得到 Trace ID，再从所选后端查询。三种读取器使用相同的 `ExecutionTraceProjection` 和现有响应限制。数据库写入事务按 Turn、项目、Conversation、Generation 和 Trace ID 核对归属，并与现有会话清理使用同一个同步边界，防止清理后，队列里的旧 span 重新写入。清理或删除 Conversation 按 `conversation_id` 清除 trace，删除 Project 清除其全部 trace，包含未关联到 Conversation 的旧记录。[现有详情查询](../../src/server/Agw.Projects/Application/ExecutionTraces/ExecutionTraceQueryService.cs#L73) · [现有会话清理](../../src/server/Agw.Infrastructure/Projects/ProjectDeletionCoordinator.cs#L75)

## 数据库设计

### `agentflow_trace` 改名为 `trace`

- 保留 `id`、`project_id`、`start_time_utc`。新增 `conversation_id`、`turn_id`、`trace_id`、`span_id`、`parent_span_id`、`end_time_utc`、`name`、`source`、`status_code` 和加密的 `payload`。`payload` 保存属性、事件及状态描述。新记录的节点和 Agentflow 信息使用 span 属性表示。
- 新 span 必须有 `conversation_id`、`turn_id`、`trace_id` 和 `span_id`。`(trace_id, span_id)` 建立唯一索引，覆盖详情查询和重复提交。`(project_id, conversation_id)` 用于清理。历史节点行的 `trace_id` 和 `span_id` 留空，保留其原始节点信息和耗时。
- 删除 `task_id` 列。新 trace 使用 `turn_id` 定位。历史节点的 `extra` 保留 `legacyTaskId`，由旧接口投影到原有的 `taskId` 响应字段。
- 将原 `context_id` 改名为 `legacy_context_id`，仅用于旧节点查询。通过 `(project_id, legacy_context_id)` 匹配 `project_conversation.(project_id, context_id)`，回填实际的 `project_conversation.id` 到 `conversation_id`。未匹配的历史节点仍归属原项目，`conversation_id` 留空。旧接口使用的 `agentflow_id` 与节点字段继续服务历史查询，新 span 的这些旧列留空。[Conversation 唯一索引](../../src/server/Agw.Data/Entities/Projects/ProjectConversationConfiguration.cs#L15) · [旧节点查询](../../src/server/Agw.Agents/Definitions/Agents/AgentflowTraceAppService.cs#L29)

SQLite 和 PostgreSQL 各自新增 EF Core migration，执行表改名、添加新字段、回填旧节点及重建索引。清除旧 `task_id` 前，在同一次迁移里用各数据库的 JSON 更新函数保存 `legacyTaskId`，保留 `extra` 的其余属性。核对迁移前后节点行数和 Conversation 的关联结果。旧节点按迁移前记录的粒度查询，历史完整 span 由原追踪后端提供。

## 接口兼容

`/api/execution-traces`、`/api/execution-traces/detail` 和 `/api/execution-traces/node` 保持当前请求参数、响应和详情链接。旧 `GET /api/traces` 保留原参数和响应字段，改为历史节点的只读查询。新 Turn 的节点和步骤通过 Execution traces 接口查询。

## 测试计划

- 在 SQLite 和 PostgreSQL 上分别迁移包含可匹配及不可匹配的 `context_id` 的数据库，核对旧接口结果、外键策略、索引和清理范围。
- 在 `Database` 模式关闭 OTLP，执行包含模型调用和工具调用的真实 Turn，并从详情接口核对 Segment、Step、父子关系和消息内容。测试 Agentflow 和 Distributed 的跨进程恢复，确认同一 Turn 使用同一个 Trace ID。
- 分别连接实际的 Tempo 和 Jaeger，完成新 Turn 后通过详情接口读取数据，并确认 `trace` 没有新增或更新记录。验证查询超时、配置错误及旧配置迁移提示。
- 验证重复提交同一 span、其他用户访问详情、并发清除 Conversation 后的迟到 span，以及关闭内容采集时的响应。运行 `Agw.Architecture.Tests` 核对表归属和持久化访问。
