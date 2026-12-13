# Execution 执行子系统

`Agw.Agents.Execution.csproj` 是 Agents 逻辑模块的执行实现程序集，单向引用 `Agw.Agents`。Host 分别调用 `AddAgents` 与 `AddAgentExecution`；定义管理通过 Contracts 中的 `IAgentflowMermaidProvider` 查询 Mermaid。启动清单的纯数据结构与持久化接口留在 Agents，运行时映射留在此工程。程序集职责见 [项目架构](../../../docs/2.Architecture.md)。

`Execution` 负责把客户端命令转换为 Agent 或 Agentflow 的一次次执行 turn，并管理连接状态、运行时复用、中断、HumanGate、用户信息交互、消息输出和资源释放。SignalR、A2A 和 Events 投递都使用这里的 Agent 和 Agentflow 执行服务。

Connection 生命周期、Command Handler 接入与状态所有权见 [执行协议](../../../docs/ws-flow.md)。

这里区分以下对象及其生命周期：

| 对象 | 生命周期 | 主要职责 |
| --- | --- | --- |
| `ExecutionHub` | 一次 SignalR Hub 调用 | 接收命令并把 `AgwException` 转为 `HubException` |
| `ExecutionConnection` | 一条 SignalR 实时连接 | 串行分派命令、管理 attached 状态和 connection 级 DI scope |
| `ExecutionConnectionContext` | 同一条 SignalR 连接 | 维护 settings、task、workspace、target 和 runtime 失效规则 |
| `IExecutionStarter` 实现 | 同一条 SignalR 连接 | 统一接受启动；InProcess 实现持有可复用 Runtime，Durable 实现委托 Session |
| `DurableExecutionAttachment` | 连接正在跟随的持久 Turn | 记录 turnId 和权限状态，处理回答、中断和 Steer |
| `RuntimeBase` | 同一执行目标的多轮对话 | 持有当前 `ActiveTurn`，负责中断、等待空闲和释放 |
| `ActiveTurn` | 一次 `ExecCommand` | 跟踪执行任务、取消源和 HumanGate 响应入口 |

`Microsoft.Agents.AI.AgentSession` 只存在于 `AgentRuntime` 内部，不承担 SignalR connection 或 turn 的职责。

InProcess 连接的控制查询与后台 Runtime 使用独立的 DI scope，避免查询 checkpoint 或切换权限时与执行中的数据库操作共享 DbContext。Runtime scope 随连接保留以支持多轮复用；连接先等待并释放 Runtime，再释放其 scope。

## Agentflow Runtime 协作边界

`IAgentflowRuntimeService` 保持稳定入口。`AgentflowRuntimeService` 解析执行目标与 Project，通过 Execution Context Factory 准备会话，委托 Workflow Factory 构建 Workflow，再调用对应 Runner，并在执行结束或枚举器释放时释放 Workflow Lease。

| 组件 | 职责 | 生命周期 |
| --- | --- | --- |
| `AgentflowRuntimeService` | 目标解析、Runner 分派、顶层资源编排 | Scoped；接口与具体类型解析为同一实例 |
| `AgentflowWorkflowFactory` | 当前用户可见的图与嵌套 Workflow、Agent 资源及不可变节点元数据；Mermaid 使用同一构建路径 | Scoped；每次构建返回独立 Lease |
| `AgentflowExecutionContextFactory` | Conversation 解析、Provider / Agent Session Scope、Handoff 加载和初始消息准备 | Scoped；不保留单次执行状态 |
| `InProcessAgentflowRunner` | 流式/非流式事件消费、交互审批、Checkpoint Continue | Scoped；执行状态是方法局部变量 |
| `DurableAgentflowSegmentRunner` | 首段与恢复、持久化回答匹配、pending/consumed、Checkpoint 捕获、Segment Result | Scoped；每个分段独立持有可变状态 |
| `AgentflowCheckpointSupport` | Checkpoint 启动/恢复、Marker 映射、记录、Continue 与日志 | Scoped；不保存执行状态 |
| `AgentflowMessageMapper` | Framework 内容事件、HumanGate 和失败结果的协议映射；新控制消息 ID 由调用方提供 | 无服务依赖的确定性静态映射 |

构建图、HumanGate 元数据和 Checkpoint 节点名共用一次 revision 查询。Lease 携带这些元数据的不可变快照，Runner 使用该次构建的快照；下一次执行重新构建，不建立跨执行缓存。执行过程的 `agentflow-node-status` 消息随 Turn 输出并参与 Durable 回放，不写入对话历史。

页面重新载入后，客户端通过 `GetAgentflowNodeStatuses(projectId, conversationId, turnId)` 恢复运行中 Agentflow Turn 的节点状态。Distributed 传入待恢复的 Turn ID，InProcess 传入 `null`。快照包含 Turn 使用的 revision，并按 Turn 内序号返回节点状态事件。

### 节点 Agent 执行实例

Agent 节点的每次激活都会创建独立的 `AgentExecution`，由普通 Agent Turn 共用的 `AgentExecutionRunner` 执行。`executionId` 标识实例，`nodePath` 保存完整编码路径，`activationIndex` 表示该路径在本 Turn 中的激活次序。InProcess 的 `AgentExecutionRegistry` 管理活动实例与 Steer；Distributed 将实例输入、应用模式、checkpoint 和最终响应保存在 `execution_instance`。

实例等待回答时，节点 wrapper 向 Workflow 发出 `agw_execution_wait:{executionId:N}` 请求。`AgentflowTurnExecutor` 保留该请求并继续读取 Workflow 事件，同一 Superstep 的其他分支可以继续运行。InProcess 在回答后继续原实例；Distributed 保存等待状态并结束当前 segment，Worker 在回答已保存后恢复该实例。实例完成后的 `FinalResponse` 才会传给下游节点。

每个实例发送 `agent-execution-status`，包含 `executionId`、`nodeId`、`nodePath`、`nodeName`、`activationIndex`、`agentId`、`status`、`steerable`、`permissionMode` 与 `interactionIds`。`waiting` 的 `interactionIds` 属于该实例。`GetAgentflowNodeStatuses` 快照的 `executions` 按 `executionId` 返回每个实例的最新状态；HumanGate 与计划审核仍用顶层节点状态消息。

节点路径段中的 `%` 编码为 `%25`，`/` 编码为 `%2F`，各级路径段以 `/` 连接。节点会话键为 `{rootAgentflowId:N}:{SHA-256(UTF-8 nodePath) 的小写十六进制}`；历史范围为 `agentflow:{rootAgentflowId:N}:node:{same hash}`。Agent session、provider session 和模型历史都按完整节点路径隔离。InProcess runtime 按节点会话键保留已完成实例的运行时。

`SetModeCommand` 为节点目标提供 `agentflowId`、`nodePath` 与可选 `agentflowRevision`；未应用的选择按对话保存，节点首次运行时应用。`SetPermissionModeCommand` 为节点目标提供 `agentflowId`、`nodePath` 与 `agentId`，空 `permissionMode` 清除该节点选择。执行设置中的 `nodePermissionModes` 保存各节点选择；节点实例启动时按流程、路径与 Agent ID 读取自己的权限模式，未选择时继承 Turn 模式。运行中的实例和 pending 请求保留启动时的权限快照。

Magentic manager 使用块选项 `managerModelProviderId` 与 `managerInstructions` 创建。manager 不属于成员执行实例；每个成员节点各自拥有 `executionId`，可以提问、审批与接收 Steer。

嵌套 Workflow 的 HumanGate、计划审核与 `CheckpointMarker` 请求在返回根 Workflow 时保留 `Agw.FlowRequest` 来源，其中包含请求节点的 `nodePath` 与端口 ID。客户端的 workflow-gate 请求使用顶层 `nodeId`，并通过 `nodePath` 标识实际关卡；checkpoint 消息也写入 `nodePath`。

A2A Task 进入 `input-required` 后，执行实例发出 `inputKind = "reply"`，回答载荷为完整的 `AgwUserInput`。恢复时，实例读取远端 Task 历史与状态，使用预先保存的回复 `MessageId` 核对该回复是否已到达；远端没有足够信息确认时，执行返回明确错误。

### 命名 checkpoint 与外部 Agent 会话

命名 checkpoint 保存每个节点实例的 `executionId`、`activationIndex`、输入、checkpoint 或最终响应，以及节点历史范围与边界；Codex 节点还保存原生 provider Turn 的数量。恢复计划按固定的 Agentflow revision 遍历 Agent 节点，并检查节点历史在存档边界之后是否有新内容。

受影响的 Claude Code、Pi 与 ACP 节点会清除对应 provider session binding；A2A 节点会清除对应的 Agent session 状态。Codex 节点按存档记录的 Turn 数量与未结束实例的 `executionId` 找到第一个需要排除的原生 Turn，以该 Turn 的 `turnId` 调用 `thread/fork` 并排除该 Turn 及之后内容。新 thread 的 provider binding 保留存档前的 Turn 列表。若节点在存档边界仍有未结束实例，也会排除该实例的原生 Turn。

历史裁剪、A2A session 清除、provider binding 清除或 Codex thread 重绑定在同一 checkpoint mutation 中提交。InProcess 会释放受影响的节点 runtime；分支使用节点历史范围恢复上下文，并以新的 provider session 启动后续运行。

### Agentflow revision 快照

Turn 受理时，`TurnAcceptanceWriter` 在 Serializable 事务内固定根 Agentflow revision，并沿 Workflow as Agent 节点与 Block 成员展开已发布的嵌套 revision。完整快照写入 Turn 的 `extra` 和 Durable manifest；runtime 编译、后续分段、重试与 checkpoint 恢复都使用同一份快照。相同 `turnId` 的重发沿用已保存快照。旧 Durable manifest 缺少依赖快照时按冲突结束。

Agentflow checkpoint 记录其根 `AgentflowRevision` 和 `RuntimeVersion`。可恢复判断还会校验来源 Turn 与 Durable manifest 的根 revision 和依赖列表一致，并确认快照中的定义及其 Agent 仍可读取。恢复分支复制来源快照，继续使用原根与嵌套 revision。

Runtime 拥有 Workflow Lease，Runner 拥有当前 `StreamingRun`；Durable Runner 还拥有该段的人工交互作用域。释放顺序为 Run、人工交互作用域、Workflow Lease。Factory 构建失败时清理已经创建的 Agent 和嵌套 Lease，清理异常不能覆盖构建异常。

流式执行保持既有 Error/Finished 顺序；非流式执行保持原有输出集合与非交互审批错误。Durable Runner 逐条等待 sink 写入，返回分段状态；pending 与 terminal 控制消息仍由持久化提交后的协调层发布。节点间统一以完整 turn 交接：Direct、FanOut、Switch 等待源节点完成，FanIn 等待所有前驱的完成批次；并发块等待所有参与者完成。工具和人工等待期间不释放下游输入。详见 [Agentflow 执行约定](../../../docs/designs/2.Agentflow.md#node-completion-and-downstream-activation)。Checkpoint 恢复会还原未完成 turn 的消息和待处理请求；只有首次执行发送启动 `TurnToken`，恢复时不能再次发送。Worker 故障后的整个 segment 重试仍为至少一次执行，不增加跨故障的恰好一次保证。

InProcess 的每次显式恢复都携带当前 occurrence 的 Marker；Durable 只在新恢复分支的首段（`SegmentIndex == 1` 且 Manifest 含恢复 occurrence）自动继续这些 Marker，后续 HITL 分段保留自己的等待边界。两者的恢复条件对应不同的输入协议。

JSON 配置解析及 HumanGate 默认 mode / prompt 是确定性转换。随机 ID 分配和可能生成输入 ID 的会话准备位于执行边界，Mapper 不分配 ID。非流式字符串入口继续使用原有 ChatMessage 语义。

Checkpoint 和 Agent Session 的持久化仍经过既有 Application Port / Infrastructure Adapter。Factory 中的 Repository 查询仅访问 Agents 所有的数据；程序集拆分保持既有持久化边界与格式，定义读取仍属于 Agents 逻辑模块。

## 历史与事件批量写入

Host 模板的 `ConversationHistory` 使用 `Interval`，首条待写消息后每 10 秒批量提交；省略间隔配置时，`ConversationHistoryOptions` 兜底为 5 秒；也支持 `TurnEnd` 和 `Immediate`。每个执行作用域默认最多缓冲 16 MiB 的序列化内容，达到阈值会提前提交。模型读取合并数据库和本作用域的待写历史，普通历史 API 返回已提交内容。

`HistoryRecordingAgent` 暂存原始输入，将每个 Turn 的记忆上下文注入临时副本，并通过 `IAgentMessageAdapter<AgentResponseUpdate>` 将普通模型、Claude、Codex、Pi 的输出交给 `HistoryRecording` 归并。`AgwChatHistoryProvider` 按模型调用读取历史、校准回复并推进 Step；Projects 的 `ConversationHistoryStore` 负责消息写入、缓冲、owner/Generation 校验和数据库提交。每次 Agent 运行的记录按 SDK session 隔离。

`HistoryRecording` 将流式输出累计为完整消息快照；相同 `MessageId` 的后续内容写入同一行。模型读取时合并已提交历史与当前作用域的待写消息，并按消息用途和工具调用配对规则整理请求。`TurnHistory` 在执行结束、取消或失败时完成其创建的历史缓冲。

外层 Agent/Agentflow 回合与 durable segment 拥有写入作用域，嵌套节点复用当前作用域。流式入口通过 `RunStreaming` 在每次 `MoveNextAsync` 和 `DisposeAsync` 恢复历史及会话代次上下文；普通 Task 执行使用 `BeginScope`。仅在异步迭代器内部设置 AsyncLocal 不能跨 yield 保持该上下文。回合正常结束、取消、异常和枚举器释放都会尝试提交剩余历史。SDK session state 保存与 checkpoint 的历史序号计算先获取历史刷新屏障，阻止并发追加越过恢复边界；然后沿用 Project → History/Session 的锁顺序。历史提交仍验证原始 owner 和 Generation；失效作用域不能重新创建被删除的 Conversation。

进程内执行由 `TurnBroadcast` 分配 turnSequence，并把同一消息 50 ms 内相邻的流式文本增量合并成一条；其他消息或计时到期时先发布合并结果，所有写入方的消息保持写入顺序。

分布式普通事件由 segment sink 按 `Execution:Distributed:EventStream:WriteIntervalMilliseconds`（默认 250）或 `WriteBatchSize`（默认 100）提交，间隔为 0 时逐条写入。同一批次内相邻的流式文本增量合并成一条事件；批次第一次提交时不查询已提交事件，重试时才查询并沿用原事件 ID 与载荷。普通事件先排空，再保存分段结果并发布 pending/terminal；状态轮询在发出控制消息前重新排空尾部事件。作废 attempt 的待写事件被丢弃，回放故障继续沿用现有降级行为。

配置、恢复边界和异常退出影响见 [执行持久化说明](Persistence/README.md)。

## 领取权与会话重置

`TryBeginSegmentAsync` 返回持久化后的领取 `StateVersion`。worker 用该版本调用 `SaveSegmentResultAsync`，同时依靠 EF 并发条件拒绝迟到结果；读取最新记录不能替换原领取凭据。`IApplicationLockLease.HandleLostToken` 与 host、状态监测取消信号传到分段执行器，失去领取权后不发布该 attempt 的 terminal marker。外部工具已经发生的副作用仍可能在故障恢复中重复。

`ProjectConversation.Generation` 初始为 0，清空时在事务内递增，同时删除历史、trace、checkpoint、ProjectConversationBinding 和 AgentSessionState，保留 ID、ContextId、标题和用量。InProcess 执行与清空共享 conversation execution lease；Durable 的 Queued、Running、WaitingForHuman 状态阻止清空。下一轮重新读取代次，释放旧 runtime 和解析任务缓存；Resume 指向已清空会话时创建新代次的任务。

任务快照和 durable manifest 携带代次。`ConversationSessionContext` 通过执行的异步上下文传递不可变代次，SDK history provider 把它保存在 session state，外部 SDK 回调显式捕获 `ProjectProviderSessionReference.Generation`。这些写入使用原代次；不能在迟到回调中读取当前值作为凭据。`SaveConversationChangesAsync` 在同一事务中按 Project → Conversation 锁顺序验证存活根、owner 和代次，再提交子记录。旧 manifest 缺少代次时按 0 读取；序列化省略默认 0，保留既有幂等比较。

部署与隔离 PostgreSQL 验证见 [执行持久化说明](Persistence/README.md)。

## 断线后的客户端执行状态

模型输出的重试、网络错误和诊断消息不代表执行结束；客户端只在 `turn-finished` 或恢复查询确认空闲后解除发送阻塞。SignalR 关闭或启动响应丢失时保留未确认的执行状态。

每次 `SettingCommand` 成功后，客户端调用 `SubscribeConversation`。新建会话从活动 Turn 的第一条消息开始回放。SignalR 重连时，会话使用内存中的 `turnId` 和 `cursor` 继续接收消息。有 cursor 时先读取对应 Turn 的 Agentflow 节点状态。订阅结果返回 `activeTurnId`、`throughSequence` 和 `pendingInteractionIds`，客户端据此清除回放中已经回答的交互。

Web 与 Desktop 的输入队列只在收到 `turn-finished`、状态为 `completed`、且消息的 `turnId` 等于该条目发送时使用的 `turnId` 时发送下一条。连接关闭、或重连后没有活动执行而该条目尚未收到 `turn-start` 时，结果无法确认：条目带着原 `turnId` 回到队首并锁定编辑，队列暂停；重发沿用同一 `turnId`，服务端按 turnId 只受理一次。

每个 Host 为同一用户的同一对话建立 SignalR group，按 Turn 顺序交付消息。进程内读取 `TurnBroadcast` 缓冲，分布式执行读取已提交事件，由后台服务发现其他 Host 受理的 Turn。通过写入检查的订阅连接可以停止、回答或向支持 Steer 的 Turn 发送输入。一个对话同一时间只受理一个活动 Turn；并发启动返回 `ExecutionBusy`（4090021），重复提交同一 `turnId` 会回放已有 Turn。

## 两套执行提供者

实时执行在进程启动时通过 `Execution:Provider` 选择实现，同一套部署中的所有 Host 必须使用相同配置。独立部署中，Data Plane 映射 SignalR 和 A2A 并运行执行 worker。Control Plane 的 Events worker 通过 `IBackgroundExecutionFacade` 提交投递执行。Standalone 同时提供两个 Host 的职责。

| 能力 | `InProcess`（默认） | `Distributed`（集群） |
| --- | --- | --- |
| 运行位置 | 当前 Agw 进程 | 任意获得 execution 分布式锁的 Agw Server |
| HITL 等待状态 | `InProcessInteractionSession` 内存 | PostgreSQL pending + response 快照 |
| Agentflow 恢复点 | 当前 workflow run | PostgreSQL 中的加密 JSON checkpoint |
| 消息传输 | 从 `TurnBroadcast` 读取并发到对话 group | 从 `IExecutionEventStream` 读取并发到各 Host 的对话 group |
| 进程重启 | 活动 turn 失效；Host 接受连接前由 `InProcessTurnRecovery` 记为 `Interrupted` | 从持久状态继续 |
| K8s 滚动更新 | 正在等待/运行的 turn 可能中断 | PostgreSQL advisory lock 释放后由新 Pod 至少一次恢复 |
| 基础设施 | SQLite/PostgreSQL 均可 | PostgreSQL + PostgreSQL DistributedLock；Redis 可选 |
| 适用场景 | 本机、单实例、最低运维成本 | 多副本、滚动发布、长时间 HITL |

默认值仍为 `InProcess`，因此没有配置集群依赖的现有部署行为不变。选择 `Distributed` 时会在启动阶段校验 PostgreSQL 与 PostgreSQL DistributedLock，不会静默降级到进程内实现。消息回放默认也使用 PostgreSQL；只有显式选择 Redis provider 时才要求 Redis connection string。

`Distributed` provider 要求 `ExecCommand.stream=true`。Events 投递和 A2A 都使用 durable 执行状态机。Job 订阅以 `FullAccess` 执行普通工具调用，人工交互策略为 `Reject`。A2A 沿用调用方权限设置，遇到未处理的人工等待会失败或中断。

<a id="tracing"></a>

## 链路追踪

一个 Turn 对应一个 trace。设计与取舍见 [按 Conversation、Session、Turn、Step 组织链路追踪](../../../docs/designs/2026-11-28-Turn链路追踪.md)，部署配置见 [History and telemetry](../../../docs/4.Deployment.md#history-and-telemetry)。

Agent Turn：

```mermaid
flowchart TD
    Root["turn<br/>受理时创建"] --> Seg["invoke_agent {agent}<br/>Segment"]
    Root --> Finish["turn.finish"]
    Seg --> S1["step 1"]
    S1 --> C1["chat {model}"]
    S1 --> T1["execute_tool {tool}"]
    T1 --> Sub["invoke_agent {background agent}"]
    Seg --> S2["step 2"]
    S2 --> C2["chat {model}"]
```

Agentflow Turn：

```mermaid
flowchart TD
    Root["turn"] --> Seg["invoke_workflow {agentflow}"]
    Root --> Finish["turn.finish"]
    Seg --> SS1["superstep 1"]
    SS1 --> N1["invoke_agent {agent}<br/>节点"]
    N1 --> NS1["step 1"]
    NS1 --> NC1["chat {model}"]
```

创建位置：

- 根 span `turn`：`TurnAcceptanceService` 受理时创建，traceparent 写入 `project_conversation_turn.trace_parent` 与 `DurableExecutionManifest.TraceParent`，经 `TurnInput.TraceParent` 传给执行器。
- Segment span：`AgentTurnExecutor.RunAsync` 与 `AgentflowTurnExecutor.RunAsync`。InProcess 与 Distributed 都经过这两个方法。
- 调用 span 与 Step span：每个 `ExecutionScope` 有一个 `ExecutionTelemetry`。`ExecutionScope.Push()` 把调用 span（Segment、节点或后台 Agent）设为 `Activity.Current`；`ExecutionScope.AdvanceStep()` 结束上一个 Step span 并启动下一个。
- chat span：MEAI `OpenTelemetryChatClient`（ActivitySource `Agw.GenAI`），`StepActivityChatClient` 让它成为当前 Step span 的子 span；`GenAIConversationActivityProcessor` 补上 `gen_ai.conversation.id`。
- 工具 span：System Agent 由 `ToolInvocationExceptionHandler` 创建，`FunctionInvocationTelemetryBoundaryChatClient` 让 FunctionInvokingChatClient 不再创建自己的工具 span；External Agent 由 `HistoryRecordingAgent` 根据输出流中的工具调用与结果创建。
- Superstep span：`AgentflowSuperstepTracker` 在顶层节点开始执行时打开，`DurableAgentflowCheckpointStore` 创建存档时结束。
- System Agent 的审批批次由 `InMemoryPendingInteractionSet` 记录。InProcess 模式下 Agentflow 与 External Agent 的请求由 `InProcessInteractionSession` 记录。Distributed 模式下 Agentflow 的等待与恢复由 `AgentflowTurnExecutor` 记录。Steer 送达由 `SteerDelivery.DeliverAsync`（System Agent）与 `AgentExecutionRunner`（External Agent）记录。
- `turn.finish`：`ConversationTurnStore.FinishAsync` 写入终态之后创建。

没有配置 `OpenTelemetry:OtlpEndpoint` 时 `Agw.Execution` 没有监听者，调用 span 为空，不创建 Step、工具与 Superstep span。

## 关键目录与入口

共享能力按职责归类，只有存在执行方式差异时才区分 `InProcess` 与 `Durable`。Agent 与 Agentflow 专属实现各自归位；类型名、协议和持久化标识保持稳定。

```text
Agw.Agents.Execution/
├── Inbound/
│   ├── SignalR/            # Hub 与连接注册
│   ├── Connections/        # 连接生命周期与状态
│   └── Facades/            # A2A 和 Events 执行入口
├── Outbound/
│   ├── IExecutionMessageSink.cs
│   ├── SignalR/            # SignalR Sink 与客户端消息回调契约
│   └── Durable/            # ExecutionStreamMessageSink 批量发送
├── Commands/               # Abstracts 和八种 command/handler 切片
├── Configuration/          # ExecutionRuntimeOptions 及相关配置类型
├── Runtimes/
│   ├── RuntimeBase.cs      # 共用运行时生命周期
│   ├── Contracts/          # IExecutionStarter、启动请求与回执
│   ├── InProcess/          # InProcessExecutionStarter、RuntimeFactory 与启动类型
│   └── Durable/            # DurableExecutionStarter、Coordinator、Client、Session、Worker、SegmentExecutor
│       └── Contracts/      # 执行请求、结果、分段输入输出及接口
├── Turns/                  # ActiveTurn、上下文、TurnPipeline、消息协议
├── HumanInteraction/
│   ├── Application/        # 类型化交互编排、纯权限规则、稳定请求关联
│   ├── Infrastructure/Maf/ # SDK 内容适配与 session 授权缓存
│   ├── HumanInteractionContextAccessor.cs
│   ├── InProcess/          # InProcessInteractionSession：登记、发布、等待、清理
│   └── Durable/            # 显式 Pending 与严格匹配的回答恢复 channel
│       └── Contracts/      # 持久交互快照与回答
├── Messaging/
│   ├── AgwMessageUtil.cs
│   └── Durable/            # EventStream 接口、PG/Redis 事件存储与回放
├── Persistence/Durable/    # ExecutionStore、JSON 和持久状态映射
├── Agents/
│   ├── Runtime/            # AgentRuntime、RuntimeService 全部 partial、接口及资源包装
│   ├── Runners/Durable/    # DurableAgentSegmentRunner
│   ├── Composition/        # 能力组合和解析后的 Agent 定义
│   ├── Context/            # 请求上下文包装
│   │   ├── Workspace/      # 工作区和项目指令
│   │   └── PlanMode/       # Plan 模式工具约束
│   ├── History/            # 流式历史和外部 Agent 历史适配
│   ├── Sessions/           # SDK Session 状态与作用域
│   ├── ExternalAgents/     # 外部 SDK 适配与交互桥接
│   ├── Tools/              # 工具执行和状态持久化
│   ├── Middleware/         # 按功能组织的执行中间件和 ChatClient 包装
│   │   ├── ToolFeedback/   # 工具告警与 Todo / Mode 状态快照
│   │   ├── Telemetry/      # 执行日志、用量统计和结构化输出指标
│   │   ├── History/        # 消息隔离、结果排序和本地压缩作用域
│   │   ├── ModelInput/     # 输入过滤和 Provider 推理内容适配
│   │   └── Approval/       # 后台 Agent 审批限制
│   └── Contracts/          # Agent 执行请求和结果
├── Agentflows/
│   ├── Runtime/            # AgentflowRuntime、RuntimeService 和接口
│   ├── Workflows/          # Factory、Compiler、Lease 和 Metadata
│   │   └── Builders/       # 多 Agent 协作块
│   ├── Context/            # 执行上下文和节点 Session 适配
│   ├── Runners/
│   │   ├── InProcess/
│   │   └── Durable/
│   ├── Checkpoints/        # 检查点存储、恢复和数据类型
│   │   └── Durable/        # DurableAgentflowCheckpointStore 和快照
│   ├── Messaging/          # 消息转换和协议映射
│   └── Observability/      # 节点追踪
├── Mapping/                # Project task 投影与启动命令映射
└── Summaries/              # 两类引擎共用摘要服务
```

`Inbound` 收纳 SignalR、连接和 Facade 入口，`Commands` 保留独立的命令切片。`Outbound` 只收纳消息发送接口、SignalR 客户端回调契约和两种 Sink；消息转换、事件存储与回放继续由 `Messaging` 负责。移动类型的命名空间跟随目录，这些目录表示职责分组。

`HumanInteraction` 集中两种执行方式的交互能力：`InProcess` 在内存中等待响应，`Durable` 将持久回答注入恢复后的 Tool；共享上下文、审批契约和权限策略只保留一份。跨模块 `IHumanInteractionChannel` 等契约继续位于 `Agw.Agents.Contracts`。

人工交互从 [HumanInteraction 场景与装配](HumanInteraction/README.md) 开始，再分别阅读 [InProcess 等待](HumanInteraction/InProcess/README.md)、[Durable 恢复](HumanInteraction/Durable/README.md)、[权限规则](HumanInteraction/Application/README.md) 和 [新增输入协议](HumanInteraction/Extending.md)。

`Runtimes/Durable` 负责协调与领取，`Persistence/Durable` 保存执行事实，`Messaging/Durable` 提供事件存储与回放。`Outbound/Durable` 中的 Sink 将分段消息批量写入事件流；`Outbound/SignalR` 中的 Sink 向客户端发送消息，两种执行方式都使用它。只有持久执行需要 Worker、事件存储和持久状态机，不为这些能力创建空的 InProcess 实现。

Agent 的进程内执行继续由 `Agents/Runtime` 中的 RuntimeService 驱动；Agentflow 的两种 Runner 分别位于其 `Runners` 子目录。Skills、模型构造和执行仍为同一个 `AgentRuntimeService` 的 partial，不因物理归类拆成新服务。

### `Agents/Middleware`

`ToolFeedbackMiddleware` 统一发送工具初始化告警、调用告警和 Todo / Mode 快照：初始化告警在响应开头，调用告警在对应结果之前，快照在结果之后；同一更新包含两类结果时先 Todo 后 Mode。Todo 只在流式中间件补充快照；启用 Todo 时，普通执行仍通过流式执行聚合结果，保留每次变更的快照。告警和快照分别保留调用识别及去重规则，追踪状态仅属于当前执行。

`AgentTelemetryMiddleware` 由普通 Agent 和外部 Agent 共用，依次记录开始日志、执行、用量和成功完成日志。流式用量在 `finally` 中结算，异常、取消或提前释放仍记录已收到的用量；统计失败不会覆盖执行结果。结构化输出指标保持独立的执行边界。历史和模型输入包装器保留原有注册位置，包括历史读写前后的两次工具结果排序。

### `Commands`

这里按 command 垂直切片：每个子目录共置 transport contract 与对应 handler，修改一种 command 时不需要跨 `Contracts/` 和 `Commands/` 两棵目录跳转。`Abstracts/` 只保存所有切片共享的 `AgentRunCommand` 和 handler 接口；dispatcher 与注册 seam 留在 `Commands/` 根目录。

`AgentRunCommand` 使用 `type` 作为 JSON discriminator，由 command 的 DI 注册提供派生类型映射。

| Command | 作用 | 是否改变 connection 状态 |
| --- | --- | --- |
| `SettingCommand` | 绑定必填的 `conversationId`，并设置 project、环境变量和默认权限策略；配置草稿对话不会创建对话。可选的 `extensionId` 是连接代表的 Desktop extension | 是；settings 变化（包括 `extensionId`）时清理旧 runtime、task 和 target |
| `ExecCommand` | 指定与连接配置一致的 conversation、Agent/Agentflow 目标和用户输入，启动一个 turn | 是；持久化 conversation/task 后创建或复用 runtime |
| `InterruptCommand` | 请求中断当前 turn | 否；只转发给当前 `ActiveTurn` |
| `SetModeCommand` | 切换支持 mode 的 Agent | 是；空闲时立即应用，活动 turn 结束后应用最后一次请求 |
| `SetPermissionModeCommand` | 选择下轮工具审批策略 | 是；更新下轮 settings，当前 turn 和待答请求保持快照；外部 runtime 按权限版本在下轮重建 |
| `HumanResponseCommand` | 提交审批或用户信息交互响应 | InProcess 转发给当前 turn；Durable 经 Session 持久化回答并推进恢复状态 |
| `ResumeCheckpointCommand` | 从一个精确的 Agentflow checkpoint occurrence 创建新执行分支 | 是；校验并裁剪 checkpoint 之后的历史，再启动恢复 turn |

`SettingCommand.Resume` 是服务端属性，带有 `[JsonIgnore]`。transport command 自身的等价性不包含 `Resume`；复制出的 `ExecutionSettings` 会包含它，因为 resume 变化需要使 connection-owned runtime 失效。

`SettingCommandMapper` 校验 `extensionId`：没有值表示宿主；其他值必须是小写的 GUID v7（`Guid.TryParseExact` 按 `D` 格式解析成功，version 为 7，variant 为 RFC 9562，并且与 `ToString("D")` 相同），否则以 `InvalidParam` 拒绝，`host`（`ConversationCreators.Host`）同样被拒绝。`ExecutionSettings.ExtensionId` 参与相等判定，`DurableExecutionMapper` 不把它写入 Durable manifest。

`ExecutionCommandDispatcher` 在构造时把内部 handler adapter 按 command CLR type 建成字典。重复注册同一命令会立即抛出 `AgwException`；运行时收到未注册命令也会失败，而不是落入默认分支。

每种命令实现独立的 `IExecutionCommandHandler<TCommand>`。handler 只把输入翻译为 `ExecutionConnectionContext` 的稳定操作，不读取 runtime、不修改状态字段，也不依赖 SignalR。新增 command 时不需要修改 dispatcher 或 `AgentRunCommand`。

`AddExecutionCommand<TCommand, THandler>(discriminator)` 是唯一注册 seam，同时注册 typed handler、dispatcher adapter 和 SignalR JSON discriminator。新增 compile-time command 只需定义 contract、实现 handler，并调用一次该扩展方法。

### `Inbound/Connections`

`ExecutionConnection` 是命令并发与资源生命周期的边界。所有 command 先经过 `_commandGate`，因此同一条 connection 不会并发执行状态变更；它本身只持有 dispatcher、context、DI scope 和 attached 状态。

`ExecutionConnectionContext` 是连接状态内核，负责：

- 当前不可变 `ExecutionSettings`；
- 已解析的 `AgentExecutionTask`；
- 已解析并规范化的 workspace；
- 当前 `ExecutionTarget`；
- 通过 `InProcessExecutionStarter` 管理可跨 turn 复用的 `RuntimeBase`；
- 当前 user、消息 sink 和 waiting-for-human 状态，并向 Starter 绑定 Host token。

集群 provider 的持久 identity 与订阅生命周期由独立的 `DurableExecutionAttachment` 持有。Context 的普通启动统一调用 `IExecutionStarter`；订阅、中断、回答与 checkpoint 控制仍使用既有 Session 或 Runtime 路径。

它通过 `ApplySettingsAsync`、`StartTurnAsync`、`InterruptTurnAsync`、`SubmitHumanDecisionAsync`、checkpoint 查询和 checkpoint 恢复提供原子操作，并以只读属性共享 project/context/workspace/agent/task/user 数据；它不公开 `RuntimeBase`、`ActiveTurn` 或状态 setter。`ExecCommand` 启动后台 turn 后会很快返回，command gate 随即释放，后续 interrupt 和 HumanGate response 才能进入。

写入操作（`StartTurnAsync`、`ResumeCheckpointAsync`、`InterruptTurnAsync`、`SubmitHumanDecisionAsync`、`SetModeAsync`、`SetPermissionModeAsync`）首先调用 `IProjectConversationAccessFacade.EnsureWritableAsync(conversationId, Settings.ExtensionId)`：宿主（没有 `extensionId`）可以写入任何对话，extension 只能写入自己创建的对话、开放对话与草稿对话，其他情况以 `ConversationReadOnly`（4030008）拒绝。检查在解析任务、截断 checkpoint 之后的历史、写入 settings 与 Durable 请求之前；`StartTurnAsync` 对每个 `ExecCommand` 都检查，缓存的 task 不会跳过它。读取操作不检查。

`Outbound` 定义 transport-neutral 的 `IExecutionMessageSink`。Connection 和 runtime 只面向该接口输出消息，`Outbound/SignalR` 与 `Outbound/Durable` 提供具体实现。

### `Runtimes`

`IExecutionStarter.StartAsync` 是连接内统一的启动入口，接收已解析的 `ExecutionStartRequest` 并返回 `ExecutionReceipt`。`Accepted` 仅表示已接受启动，不等待执行完成。`InProcessExecutionStarter` 委托 RuntimeFactory 创建或复用 Runtime；`DurableExecutionStarter` 委托 Session 登记和订阅持久执行，Worker 独立领取。接口、两类引擎与两种执行方式的关系见 [Runtimes README](Runtimes/README.md)。

`RuntimeBase` 维护“同一 runtime 同时最多一个活动 turn”的约束。它负责注册 `ActiveTurn`、等待执行结束、清除活动引用、中断转发和异步释放。

`AgentRuntime` 持有实际 `AIAgent`、SDK `AgentSession`、session key 和独立取消源。`AgentRuntimeService` 负责从持久化定义构造 Agent、加载技能和工具、创建外部 Agent，并在执行结束后保存 session state。

内置 Skill 可通过 `IAgentSkillRegistration.Tools` 携带独立具名工具。Execution 仅为已绑定 Skill 装配工具，绑定当前 Project，按工具声明处理权限和 Plan 模式；`agw-job` 的五个操作使用 `agw_job_*` 工具，原五个脚本入口退役。

Definition Agent 的 Skill provider 明确把 Skill 内容与 Project Workspace 分开：模型通过 `load_skill`、`read_skill_resource` 和 `run_skill_script` 访问 Skill，不应使用 Shell 或 Project 文件工具寻找 Skill 文件。只读的 load/read Tool 自动批准；脚本执行仍受 Tool 审批策略控制。Local Skill 只发现 `.py`、`.js` 和 `.cs` 脚本，`Agw.Skills.Execution.LocalSkillScriptRunner` 在 Skill 根目录内校验路径，以无 Shell 的 `ArgumentList` 传递字符串参数，并使用 30 秒超时。Plugin Skill 不允许执行脚本。

构建 Agent 时会获取 Local Skill 内容目录的租约，并在 Agent 释放时归还。默认使用进程内租约，更新或删除 Skill 后，同一 Host 会等相关租约归还后再清理旧目录。共享 Skill 目录的 Host 可以设置 `Skill:RollingUpdateDistributedLock=true`，通过配置的 PostgreSQL 分布式锁保护其他进程中的读取。清理旧目录时会通过配置的锁提供方短时持有独占锁。
Agent construction acquires a content lease for each Local Skill directory and returns it when the Agent is disposed. With the default in-process leases, cleanup after an update or deletion waits for the applicable leases in the same Host. Set `Skill:RollingUpdateDistributedLock=true` on Hosts that share a Skills directory to protect readers across processes through the configured PostgreSQL distributed lock. Cleanup briefly acquires an exclusive lock through the configured provider.

`AgentflowRuntime` 保存 Agentflow id、task、settings 和 `AgentflowRuntimeService`。每个 Agentflow turn 都会创建新的 `InProcessInteractionSession`，workflow 本身由 `AgentflowWorkflowCompiler` 生成。

`RuntimeFactory` 负责把已解析好的 execution/turn 输入对应到具体 runtime，并将 runtime 输出接入统一的 `TurnPipeline`。task 与 workspace 的解析由 `ExecutionConnectionContext` 统一完成。Agent runtime 只有在 project、context、generation 和 Agent definition 版本仍兼容时才会复用；settings 或 target 变化会先释放旧 runtime。

External Agent 通过 `Agent.ExternalAgentKind` 选择 Claude Code、Codex、Pi、A2A 或 ACP。同一 Engine 可以有多个独立定义，每个定义有稳定的 `Agent.Name`。Claude Code、Codex 和 Pi 从 `Agent.Extra` 解析 SDK 配置，创建时为空或空 JSON 对象会保存该 Engine 的默认配置，运行时也沿用对应的默认值。工作目录由 `Project.Workspace` 提供，环境变量按 Agent、Project、本次执行的顺序合并。Pi 的显式扩展和历史持久化超时分别配置在 `Agent.Extra` 的 `sessionOptions.extensions` 和 `historyPersistenceTimeout` 中。

Codex 的 `Agent.Extra` 保留 `codexOptions`、`threadOptions` 和 `turnOptions` 字段，由 `CodexAgentSettings` 解析并转换为 app-server 请求。已有工具环境配置映射到 `shell_environment_policy.set`；模型 Endpoint 和凭据通过当前 thread 的 provider 配置传递。`CODEX_HOME` 需要在运行 Agw 的主机配置；在 Extra 或执行环境中提供该字段会返回 `InvalidParam`。`skipGitRepoCheck=false` 和 app-server 不支持的 `onFailure` 审批配置也会明确失败。

### Project 目录快照

每轮执行入口捕获主目录、附加目录和配置指纹，保存在 `RuntimeTurnContext.WorkspaceSnapshot`，并通过 `ProjectWorkspaceContext` 传到 Agent、Agentflow、工具和后台子执行。目录设置保存后文件面板立即刷新，本轮不变，下一轮按新指纹重建 runtime；conversation ID、provider session ID 与持久化历史沿用原值。InProcess 在创建使用工作目录的 runtime 前记录目录的物理身份，目录被移走后重新创建时下一轮同样重建 runtime，外部 Agent 进程随之绑定到当前目录；persistent shell 在每次调用前核对被绑定目录，身份改变时重新创建执行器与 Docker 挂载。

Durable manifest 保存同一快照，重复注册相同 turnId、恢复 segment 和人工交互续跑均复用它。旧清单缺少快照时在 execution lease 内补齐单主目录配置并持久化，不把新增附加目录带入旧执行。依赖工作目录的 Turn 和 segment 在执行前按快照创建缺失的目录，无法创建时报告对应的目录错误。

Claude Code 的 `AddDirectories` 和 Codex 的 `ThreadOptions.AdditionalDirectories` 合并项目附加目录与 SDK 显式配置，再按规范化路径去重。Pi 通过每轮上下文获取目录清单；三种 Agent 的默认 cwd 均保持主目录。`file_access_*` 的可选 `directoryId` 绑定本轮目录，聊天文件引用在没有附加目录时使用 `@<relativePath>`，配置附加目录后使用 `@<absolutePath>`，含空格时为路径加双引号；调用相对路径文件工具时，Agent 将完整路径转换为对应目录的 `directoryId` 和相对路径，主目录省略 `directoryId`。Docker Shell 把附加目录挂载到 `/project-directories/{id}`，默认 cwd 为 `/workspace`。目录关联沿用现有权限模式，不增加逐目录授权或 OS 沙箱。

### `Turns`

turn 是一次用户输入到执行结束的完整过程。`RuntimeTurnContext` 是不可变快照，包含 settings、task、target、project/context/agent 标识、当前用户、绝对 workspace、消息 sink 和 HumanGate 状态回调。`RuntimeTurnContextAccessor` 使用 `AsyncLocal` 在执行任务内部暴露该快照，作用域在 turn 结束后恢复；connection 级可变状态不会进入 `AsyncLocal`。

`AgwUserInput` 会按原顺序转换文字、URI 和图片 DataContent。服务端只接受 JPEG、PNG、GIF、WebP；每条消息最多 5 张、单张最多 5 MB、总计最多 10 MB。客户端执行同一组前置校验，但服务端仍是最终边界。

`IRuntimeTurnContextAccessor` 只公开 `Current`。`Push` 仅在 Agents 模块内部由 `RuntimeBase` 使用，Jobs 等 runtime skill 只能读取当前 turn，不能伪造或覆盖执行上下文。

需要用户提供信息的 Tool 使用 `HumanInteractionRequiredAIFunction` 包装，并由各自的 `IHumanInteractionProtocol` 负责生成请求、校验响应和绑定 Tool 参数。`RuntimeFactory` 仅在交互式 turn 中通过 `HumanInteractionContextAccessor` 提供 channel；Jobs、后台 Agent 等无人值守执行没有 channel，遇到此类 Tool 会明确失败而不会无限等待。

在 `InProcess` 模式中，Tool 直接进入进程内 channel。`Distributed` 模式则只在 durable runtime 构造时，再套一层 MAF `ApprovalRequiredAIFunction`，把 Tool 调用截断在可 checkpoint 的 `ToolApprovalRequestContent` 边界；恢复 segment 后，持久化回答先还原为 `ToolApprovalResponseContent`，随后由预回答 channel 注入真正的 `ask_user_question` Tool。两种模式复用同一个 Tool 和交互协议，普通执行路径没有行为变化。

所有 Agw 进程内可执行的 `AIFunction` 都经过统一的函数调用异常边界。Tool 抛出 `AgwException` 时，函数结果保留其错误码和可公开消息；其他异常返回脱敏结果 `{"isError":true,"code":5000026,"message":"Tool execution failed."}`，完整异常只写入结构化日志并标记当前 Activity 为失败。调用方已经请求取消时仍传播 `OperationCanceledException`，不会将取消伪装成 Tool 结果。该边界覆盖内置 Tool、Tool Block、Connection Native/MCP、独立 MCP，以及所有 Agent 运行模式；Tool 物化/配置阶段、Hosted Tool 和外部 Agent CLI 的异常仍由各自协议处理。

`TurnPipeline` 统一输出协议：

1. 先发送 `turn-start`；
2. 转发 runtime 消息；
3. 正常结束发送 `turn-finished(status=completed)`；
4. 收到取消时发送 `turn-finished(status=interrupted)`；
5. runtime 抛错时先发送 `AgwErrorContent`，再发送 `turn-finished(status=failed)`。

当 `stream=false` 时，普通消息会缓冲到 runtime 执行结束后再发送。`interaction-request` 等人工交互控制消息不缓冲，否则客户端无法及时提交审批结果。runtime 自己产生的 `turn-finished` 会被过滤，避免重复终止消息。

### `Inbound/SignalR`

SignalR Hub 路由为 `/api/hubs/exec`，公开命令入口、执行 Provider 探测、Agentflow checkpoint 和节点状态查询，以及 InProcess 状态恢复操作：

客户端固定使用 WebSocket 并跳过 negotiate，避免负载均衡把协商和握手分配到不同 Server。Desktop 的 Bearer Token 在 WebSocket 握手中按 SignalR 约定通过 `access_token` 查询参数传递；服务端只在该 Hub 的 WebSocket 请求中接受此参数，其他 HTTP 或 WebSocket 路径仍只接受 `Authorization` Header。反向代理访问日志不得记录查询参数。

```text
DispatchCommand(AgentRunCommand)
SubscribeConversation({ resume: { turnId, cursor } | null }) -> ConversationSubscription
GetAgentflowCheckpoints(agentflowId) -> AgentflowCheckpointAvailability[]
GetAgentflowNodeStatuses(projectId, conversationId, turnId) -> AgentflowNodeStatusSnapshot | null
```

`Outbound/SignalR` 中的 `IExecutionHubClient` 定义服务端返回消息的 typed client callback：

```text
ReceiveMessage(AgwMessage)
```

`ExecutionConnectionRegistry` 是 singleton，只负责把 SignalR `connectionId` 映射到 `ExecutionConnection`，并在每次调用时校验当前认证用户 ID 与连接所有者一致。Bearer Token 使用 Token 创建者的用户 ID；durable execution、checkpoint、task session 和审计归属都使用该稳定 ID，而不是 Token 的显示名称。每条 connection 拥有独立的异步 DI scope；`SignalRExecutionMessageSink` 通过 `IHubContext` 向指定客户端发送消息，不捕获短生命周期的 Hub 实例。

## 总体架构

```mermaid
flowchart TB
    Client["Client"] -->|"SignalR command"| Hub["ExecutionHub"]
    Hub --> Registry["ExecutionConnectionRegistry"]
    Registry --> Connection["ExecutionConnection"]
    Connection --> Dispatcher["ExecutionCommandDispatcher"]

    Dispatcher --> Setting["SettingCommandHandler"]
    Dispatcher --> Exec["ExecCommandHandler"]
    Dispatcher --> Interrupt["InterruptCommandHandler"]
    Dispatcher --> Mode["SetModeCommandHandler"]
    Dispatcher --> Permission["SetPermissionModeCommandHandler"]
    Dispatcher --> Human["HumanResponseCommandHandler"]
    Connection --> Subscribe["SubscribeConversation"]
    Dispatcher --> Checkpoint["ResumeCheckpointCommandHandler"]

    Setting --> Context["ExecutionConnectionContext"]
    Exec --> Context
    Interrupt --> Context
    Mode --> Context
    Permission --> Context
    Human --> Context
    Subscribe --> Context
    Checkpoint --> Context
    Context --> ProjectService["IProjectRuntimeFacade"]
    Context --> TaskService["IProjectTaskFacade"]
    Context --> AccessService["IProjectConversationAccessFacade"]
    Context --> Starter["IExecutionStarter"]
    Starter --> InProcessStarter["InProcessExecutionStarter"]
    InProcessStarter --> Factory["RuntimeFactory"]
    Starter --> DurableStarter["DurableExecutionStarter"]
    DurableStarter --> Session["DurableExecutionAttachment"]
    Session --> Coordinator["DurableExecutionCoordinator"]
    Coordinator --> State[("持久执行状态")]
    State --> Worker["DistributedExecutionWorker"]
    Factory --> AgentRuntime["AgentRuntime"]
    Factory --> AgentflowRuntime["AgentflowRuntime"]
    AgentRuntime --> RuntimeBase["RuntimeBase"]
    AgentflowRuntime --> RuntimeBase
    RuntimeBase --> TurnPipeline["TurnPipeline"]
    TurnPipeline --> Sink["IExecutionMessageSink"]
    Sink --> SignalRSink["SignalRExecutionMessageSink"]
    SignalRSink -->|"ReceiveMessage"| Client
```

架构依赖从 transport 指向执行内核：SignalR adapter 只认识 connection 和 command；typed handler 只认识自己的 command 与 `ExecutionConnectionContext`；runtime 不依赖 Hub，只依赖 transport-neutral 的 `IExecutionMessageSink`。

## 数据处理流程

### 建立连接

1. `ExecutionHub.OnConnectedAsync` 调用 registry。
2. registry 为 connection 创建独立 `AsyncServiceScope`。
3. 从该 scope 解析 `ExecutionCommandDispatcher`、handlers 和 `ExecutionConnectionContextFactory`。
4. 创建 `SignalRExecutionMessageSink` 与 `ExecutionConnection`，然后按 connection id 保存。

### 应用 Settings

`SettingCommandHandler` 只把 transport contract 转换为不可变 `ExecutionSettings`，缺少 `conversationId` 时抛出 `InvalidParam`，然后调用 `ExecutionConnectionContext.ApplySettingsAsync`。settings 内容变化时，仍在运行的 turn 使 Context 抛出 `ExecutionBusy`（4090021），客户端据此知道设置没有生效；已经写出结束消息、只剩释放资源的进程内 turn 先等待空闲。空闲且内容变化时释放旧 runtime，并清空 resolved task、workspace 和 target。

连接只按 `conversationId` 标识对话。需要 `contextId` 的操作（checkpoint 查询与恢复）通过 `IProjectTaskFacade.FindContextIdAsync` 按项目、对话和当前用户读取已保存对话的 `ContextId`；对话尚未保存或属于其他用户时，查询返回空列表，恢复返回 `ResourceNotFound`。

Turn 权限策略的初始值由 `SettingCommand.permissionMode` 保存，Agentflow 节点选择由 `SettingCommand.nodePermissionModes` 保存。`SetPermissionModeCommand` 未带节点身份字段时修改下一 turn 的权限；带齐 `agentflowId`、`nodePath` 与 `agentId` 时修改该节点之后执行的实例，`permissionMode: null` 清除节点选择。运行中的 turn、节点实例与待处理审批都保留启动时的权限快照。权限版本随选择变化递增，因此 `A → B → A` 也会使对应范围的旧授权失效。Turn 权限变更不删除已有 checkpoint。

`GET /api/agents/permission-capabilities?type=0&id=<agentId>` 返回 `supportedPermissionModes` 与 `reason`；`type=1` 查询 Agentflow，包括嵌套图的能力交集和逐节点 `agentNodes`。每个节点条目带有 `nodePath`、`nodeName`、`agentId`、`supportedPermissionModes`、`supportsNoTools` 与 `reason`。查询及执行前校验遵守目标用户归属。`permission-status` 控制消息携带 `activePermissionMode`、`nextPermissionMode`、`permissionChangePending`、`activeNodePermissionModes` 和 `nextNodePermissionModes`，客户端据此展示本轮与后续权限，不能因选择 Full access 隐藏当前审批。

Agentflow 权限查询默认使用已发布的 revision。编辑器的 Run 面板通过正数 `agentflowRevision` 查询即将运行的根 revision，已保存的草稿也适用。

内置 Agent 与 Claude Code 支持三种权限；Codex/Pi 当前 SDK 接入仅开放 Full access，显式选择其他模式会失败。未指定权限的既有调用保留原配置。Claude Code 通过 `CanUseTool` 将原生工具审批接入统一交互，Always ask 每次决定，Allow same arguments 仅复用当前存活会话中相同用户、项目会话、Agent/节点、工作目录和参数的授权。授权不写入永久白名单或数据库，重启后重新询问。普通工具审批与 AskUserQuestion/HumanGate 分开处理。

Codex 使用 `CodexSdk.AppServer.MAF → CodexSdk.AppServer → codex app-server`。Agw 的 Runtime 持有本地 stdio 连接，并在释放时结束其创建的进程。Codex 的权限范围继续由 `ExecutionPermissionService` 控制。Pi 的 ProjectTrust 控制项目配置信任。Full access 的外部执行权限作用于运行 Agw 的主机，仍受操作系统权限约束；Files API 继续检查项目路径和用户归属。

### 执行 Agent 或 Agentflow

以下展示 InProcess 路径；Durable 经同一 `IExecutionStarter` 接口登记执行，领取与恢复流程见后文。

```mermaid
sequenceDiagram
    participant Client
    participant Hub as ExecutionHub
    participant Connection as ExecutionConnection
    participant Handler as ExecCommandHandler
    participant Context as ExecutionConnectionContext
    participant Starter as InProcessExecutionStarter
    participant Factory as RuntimeFactory
    participant Runtime as Agent or Agentflow Runtime
    participant Pipeline as TurnPipeline
    participant Sink as MessageSink

    Client->>Hub: DispatchCommand(ExecCommand)
    Hub->>Connection: DispatchAsync
    Connection->>Handler: typed command
    Handler->>Context: StartTurnAsync
    Context->>Context: validate and resolve task/workspace
    Context->>Starter: StartAsync(ExecutionStartRequest)
    Starter->>Factory: StartAsync(RuntimeStartRequest)
    Factory->>Runtime: create or reuse
    Runtime->>Runtime: register ActiveTurn
    Factory-->>Starter: RuntimeStartResult
    Starter-->>Context: ExecutionReceipt
    Context-->>Client: command accepted

    Runtime->>Pipeline: execute message stream
    Pipeline->>Sink: turn-start
    loop Runtime output
        Runtime-->>Pipeline: AgwMessage
        Pipeline-->>Sink: AgwMessage
    end
    Pipeline->>Sink: turn-finished
    Runtime->>Runtime: clear ActiveTurn
```

具体步骤如下：

1. `ExecCommandHandler` 校验 `agentId`，然后把命令交给 connection context。
2. Context 用 `ExecutionBusy` 拒绝同一条 connection 上的并发 turn；进程内 turn 已经通过广播写出结束消息时视为正在收尾，Context 等待它空闲后受理新命令，因此客户端收到 `turn-finished` 后立即发出的下一轮不会被拒绝。没有 settings 时创建内置 project 的默认快照，并绑定本命令的对话。
3. `conversationId` 必须与连接配置的对话一致，写入检查通过之后，`IProjectTaskFacade` 按当前用户和 Project 创建或读取该 conversation：已有对话沿用保存的 `ContextId`，新对话在首次受理时生成 UUIDv7 `ContextId`；同一次提交中写入初始 task record，提交完成后才通过 `IProjectRuntimeFacade` 解析 workspace 并进入 runtime。后续 turn 复用已解析的 conversation/task。解析请求带 `RequesterExtensionId`（`Settings.ExtensionId`）：新对话的创建方 `ExtensionId` 记为请求方（宿主为 `host`），与这一轮之后是否受理成功无关；extension 在开放对话（创建方为 `host`、generation 为 0、没有已受理的 Turn）中解析任务时，`IConversationCreatorStore` 在对话行锁内重新判断并把创建方记为该 extension，后来的 extension 读到已确定的创建方而被拒绝。
4. `contextId` 继续用于 Agent session、provider session、trace、usage 和 checkpoint。客户端不再发送它；A2A 和 Events 后台执行 Facade 通过受理流程创建或定位对话，并校验 `contextId` 与对话一致。
5. target 改变时释放旧 runtime；同一 Agent target 在每个新 turn 开始前查询当前用户的 definition 更新时间，只有项目、context、generation 和 definition 版本均匹配才复用。definition 版本包含 `background-agents` Tool Block 所允许的子 Agent definition，子 Agent 修改后父 runtime 同样重建。definition 修改后整体重建 runtime，使模型、provider、凭证、环境变量及 Extra 同步更新；保留 conversation 和外部 provider session 绑定，沿用恢复流程。当前运行或等待人工响应的 turn 不受影响，SignalR 连接无需断开。重建失败时清除已释放的 runtime 引用，后续请求可重试。
6. Context 从当前 connection 状态创建 `ExecutionStartRequest`；`InProcessExecutionStarter` 结合绑定的用户、message sink 和回调生成 `RuntimeTurnContext`，再调用 RuntimeFactory。
7. `RuntimeFactory` 为依赖本地目录的执行检查 workspace，并创建 `AgentRuntime` 或 `AgentflowRuntime`。
8. `RuntimeBase.StartTurn` 先注册 `ActiveTurn`，再启动实际执行，避免 turn 已运行但尚未对 interrupt 可见的竞态。
9. 后台任务进入 `RuntimeTurnContextAccessor` 作用域，并把输出交给 `TurnPipeline`。
10. turn 结束后，runtime 清理 `ActiveTurn`；runtime 本身仍由连接内的 `InProcessExecutionStarter` 持有，供下一轮复用。

`AgentExecutionRunner` 保存 Maf 和 A2A 的 SDK session state。Claude Code、Codex、Pi 和 ACP 通过 project conversation 作用域内的 provider session binding 恢复原生会话。Agentflow 节点的会话按完整 `nodePath` 保存。Codex 使用 app-server 的 `thread/start` 或 `thread/resume`。首次观察到模型内容时，Agw 在交付响应前保存 thread ID，后续 Runtime 使用该 ID 恢复 `CodexAppServerAgentSession`。Claude Code 首次运行使用 `SessionId + IsResume=false`，从 `subtype=init` 消息确认实际 `session_id` 后保存，后续以 `Resume=<session_id> + IsResume=true` 恢复。

External Agent 的外层历史记录统一使用 `HistoryRecordingAgent`。原始输入在注入上下文前暂存，流式增量通过 Engine 适配器归并到 `HistoryRecording`，再由 Projects 的 `ConversationHistoryStore` 按 `ConversationHistory` 配置缓冲和提交。运行完成、取消、异常或消费方提前释放时完成本次记录。External Agent 返回的 System/User 展示消息标记为 `modelHistoryExcluded`，可在 UI 历史中显示，模型上下文与跨目标 handoff 会过滤这些消息。

Codex 的标准 `imageGeneration` 和 `imageView` 完成事件由 SDK 转换为持有图片字节的 `DataContent`。历史保存这些字节及 thread、turn、item、内容索引和 `imageSource`，实时输出与历史读取均通过 `AgwDataContent` 提供 data URI。相同路径的不同查看事件分别保存当时读取的内容；文件后续变化不会修改已经保存的图片。历史中只有文件路径的旧记录仍按其原有内容读取。

### External Agent 模型配置

Claude Code、Codex 和 Pi 的 `ModelProviderId` 均为可选。选择后，运行时通过 Providers 边界解析当前用户的模型、Endpoint 和启用的凭据，覆盖 Extra Settings 及环境变量中的对应配置；Claude Code 仅接受 Anthropic，Codex 仅接受 OpenAI Responses，Pi 接受 OpenAI Chat Completions、OpenAI Responses 和 Anthropic。创建、更新和运行时校验协议兼容性，所选配置不可访问或执行时没有可用凭据会明确失败。

创建和编辑弹窗均可取消选择，提交 `modelProviderId: null`。未选择时沿用 Extra Settings 或外部工具自身配置；修改在下一次创建执行实例时生效，既有会话按外部工具规则恢复。运行时覆盖不会写回 Agent.Extra 或宿主工具配置文件。

Claude Code 的 `settings.json.env` 会覆盖继承的进程环境。因此绑定模型时，Agw 通过运行期专用的 `--settings` 文件覆盖模型地址与认证变量，保留其他设置。该文件仅当前操作系统用户可读写，在执行实例释放时删除；命令行仅传文件路径。未绑定模型时不创建该覆盖文件。

Pi 通过显式加载随应用发布的 `agw-model-provider.mjs` 注册进程内供应商；模型参数和凭据通过独立进程环境传递。保持宿主配置目录、用户会话目录以及 `--no-extensions`，不会改写宿主 `models.json` 或 `auth.json`。

### A2A Agent

`EngineKind.A2A` 从 `AgentA2AEndpoint` 读取 Agent Card 快照和选定的 JSON-RPC 或 HTTP+JSON interface。Card 和 interface 请求各自使用目标 origin 的凭据。Agw 根据 Card 能力接收流式响应或轮询 Task，并在 SDK session 中保存 `InterfaceRevision`、`ContextId`、`TaskId` 与 `TaskState`。Interface 地址或 binding 变化时，下轮建立新的远端会话。

A2A Agent 支持 `FullAccess` 权限模式，向远端发送文本、图片和文件内容。远端需要输入时，本轮返回状态消息，用户的下一条消息继续同一个 Task。用户中断时，Agw 会向已知的活动 Task 发送取消请求。

### ACP Agent

`EngineKind.ACP` 从 `Agent.Extra` 读取 `registry.agentId`，或者读取 `command` 与可选的 `args`。`registry.version` 可以指定已经安装的版本。Agent 进程在执行主机启动，通过标准输入和输出交换 ACP JSON-RPC 消息。模型、认证和会话选项可通过 `configOptions`、`authMethodId` 与 `modeId` 配置。

单个 Agent 的 Conversation 通过 provider session binding 保存 ACP `sessionId`。Runtime 重新创建时，根据 agent 声明的能力使用 `session/resume` 或 `session/load` 恢复会话。Agent 不支持恢复，或者报告会话不存在时，Agw 创建新会话。Agentflow 节点的每次调用都创建独立的 ACP 会话。

InProcess 支持 `FullAccess`、`AlwaysAsk` 和 `AllowSameArguments`。ACP 的工具权限请求进入统一审批流程，聊天工具摘要使用 agent 提供的 `toolTitle`。ACP Agent 不支持 `BackgroundToolPolicy.None`、输入建议或向运行中的 Turn 追加输入。用户中断时，Agw 发送 `session/cancel`，取消等待中的工具审批，并在宽限期内等待 prompt 响应。宽限期结束后，Agw 结束整个进程树。

Distributed 仅支持 `FullAccess`。每个 Turn 在一个 segment 内执行，segment 结束时释放 Runtime 并结束 ACP 进程。后续 Turn 可以由另一副本启动新进程并恢复会话。Worker 故障后的 segment 重试可能再次提交同一条输入。部署时，各副本使用相同的安装版本，并共享 ACP agent 自己的会话目录。[ACP 安装与部署](../../../docs/4.Deployment.md#acp-agents)

### 在执行目标之间交接 Conversation

同一个 Project Conversation 从一个 Agent/Agentflow 切换到另一个目标时，`IConversationHandoffProvider` 只提取其他目标新增的公开文字，并从候选尾部选取总计最多 32,000 个字符。Tool 协议、控制消息、私有 reasoning、`modelHistoryExcluded` 展示记录和已经注入过的 handoff 都不会进入候选；相同 `messageId` 只保留最后一条。Handoff 消息只作为本次请求的 AI Context Provider 输入，不会再次持久化。当前用户消息保存 `conversationHandoffThroughSequence` cursor，后续切回同一目标时只注入 cursor 之后的新内容。

### Definition Agent 自动 Compaction

所有经 `CreateDefinitionAgentAsync` 创建的 Agent 都自动启用上下文压缩，包括前台 System Agent、Agentflow 节点 Agent 和后台 Definition Agent。External Agent 与 Result Summary 使用的一次性 `IChatClient` 不经过这条管线。

每个模型都配置 `MaxContextWindowTokens` 和 `MaxOutputTokens`。两者均为正数，输出上限小于上下文窗口。有效输入预算为 `MaxContextWindowTokens - MaxOutputTokens`，`ChatOptions.MaxOutputTokens` 使用模型的输出上限。通用默认值分别为 `256_000` 与 `64_000`。

通过 `OllamaNative` 获取模型列表时，Agw 从 `/api/ps` 读取已加载模型的上下文窗口。首次导入有测量值的模型时，Agw 采用该窗口，预留四分之一用于输出，输出上限为 64,000 Token。已保存的模型继续使用其配置。普通和流式请求的用量均可记录 Ollama 返回的 `prompt_eval_cached_count`。

运行时使用 `ContextWindowCompactionPipeline` 构建两阶段策略，不调用额外的总结模型：

- 清空阈值 T 为 `min(有效输入预算 × 50%, 64_000)`。估算值超过 T 时，`ToolResultEvictionCompactionStrategy` 从最早的 Tool call 组开始，将普通 result 正文替换为 `[Tool result removed from context by compaction]`，直到估算值不超过 T 的 60%，或者可清理的结果用尽。`ask_user_question` 按 `CallId` 保留完整交互结果，包括答案、备注和取消状态。Assistant 的推理与调用、最近两个非 System 组都会保留。
- 估算值超过输入预算的 80% 时，消息截断以 T 的 80% 为目标，保留 System 消息、最近两个非 System 消息组和 `ask_user_question` 调用及回答所在的组。
- Tool call 与对应 result 始终作为原子消息组处理。

模型服务按各自协议校验回放的 Assistant 输出：DeepSeek thinking 模式要求带 tools 的请求把本轮 Assistant 输出的 `reasoning_text` 传回，空字符串视为缺失并返回 400；OpenAI Responses 要求推理条目后紧跟其原始条目。清空步骤只替换 Tool result 正文，保留对应的 Assistant 输出。

`CompactionProvider` 位于函数调用循环内部，并在逐次历史持久化层之后执行，所以同一轮中的每次模型请求都会重新评估上下文。`FunctionLoopMessageIsolationChatClient` 会为每次实际注入的动态上下文消息副本补充唯一 `MessageId`，同时继续移除同一函数循环中的未变化副本；这避免压缩索引按内容匹配到上一轮相同上下文并跳过其间的新消息。`LocalHistoryCompactionScopeChatClient` 仅在本地历史 sentinel 存在时为该 provider 暴露共享 `StateBag` 的本地 session 视图，避免后续 Tool iteration 被误判为远程服务托管历史。压缩结果只传给当前模型请求；`ConversationHistoryStore` 保存未压缩的原始消息。

Provider 状态保存在现有 `AgentSession.StateBag`，并随 `AgentSessionStateStore` 序列化和恢复。state key 使用 `agw.compaction.{agentId}`，避免同一会话中的多个 Definition Agent 相互覆盖状态。Agw 另存内部索引版本；版本变化时会丢弃旧压缩索引，并在下一轮从完整聊天历史自动重建。

两次 Compaction 之间，模型请求在现有消息之后追加内容。Tool 定义按名称排序，system 文本依次包含固定指令、静态 Tool 说明和动态环境说明。Mode 切换时继续发送相同的 Tool 定义和 system 文本。Plan 模式要求通过 `plan_mode` 提示发送，受限 Tool 被调用时返回 `PlanModeToolNotAllowed`。

System Agent 将 User Memory 正文和 Project Memory 索引保存为会话上下文，并作为每次请求的第一条 user 消息发送。该消息只保存在 Agent session，消息截断改变历史起点时重新生成。Plan 模式和 Todo 提示按规则追加到请求末尾，并随本次输入写入历史。External Agent 在每个 Turn 的第一条用户请求中加入 User Memory。

工具审批续跑可以附带新的用户文字。历史读取按 `CallId` 保留完整的调用/结果组，允许配对跨过用户补充文字，但不跨过下一条 Assistant 响应；模型请求将匹配的工具结果放在调用之后，再附加这些文字。`FunctionResultOrderingChatClient` 在逐次历史持久化之前整理注入的上下文，在读取历史之后整理完整请求；历史清理继续移除不完整调用和孤立结果。

第三方 Chat Completions 端点收到的 `TextReasoningContent` 会由 `OpenAiReasoningChatClient` 回填到对应 Assistant 消息的 `reasoning_content`，覆盖工具循环、审批恢复和持久化历史回放。同一作者的连续纯推理消息若紧接一条缺少推理的工具调用消息，也会将该推理前缀回填到工具调用；不会跨越其他消息、作者或覆盖工具调用已有的推理。兼容层在 SDK 完成消息转换后补字段，每个请求独立持有推理内容，共享原有 HTTP transport。DeepSeek 的历史 Assistant 消息必须携带该字段，未记录推理时补空字符串，并保留 SDK 已有的原生推理字段；其他兼容端点没有推理内容时不添加字段。官方 OpenAI 和 Azure OpenAI 端点沿用原 SDK 协议，Responses/Anthropic 路径也不使用此扩展。自定义网关需兼容其模型返回的 `reasoning_content` 协议；已经缺失的原始推理内容无法凭空恢复。

Anthropic 路径使用 `AnthropicReasoningChatClient` 在响应及流式片段的 `AdditionalProperties` 中保留原始 thinking 类型，供聚合与历史持久化后回放。空文本加签名仍可能是普通 `thinking`，不能按文本是否为空推断为 `redacted_thinking`；请求通过原生内容块保留普通 thinking 的空文本及签名，真正的 redacted 数据保持不变。仅对 `api.deepseek.com`，没有类型标记的旧推理按该端点支持的普通 thinking 回放，没有推理记录的旧 Assistant 消息补空 thinking；其他端点不做此推断或补块。请求适配只修改副本，不改写历史，不借用其他消息的推理。历史持久化保留所有 `TextReasoningContent`，包括空文本、纯空白和只有签名的内容；界面展示仍可过滤空文本，不能将展示过滤应用到模型协议历史。

DeepSeek 的 Responses 端点使用 `OpenAiResponsesReasoningChatClient`：普通响应从 `reasoning.content` 读取文本，流式响应沿用 SDK 的 `reasoning_text.delta` 转换，工具续接与历史回放通过原生 reasoning item 写回 `content`。该端点不支持 `summary` 或 `encrypted_content`，因此出站副本只携带可读推理，保留 item ID 与工具调用对应关系，不改写存储中的不透明数据。此投影仅匹配 `api.deepseek.com`；官方 OpenAI、Azure 和自定义 Responses 网关保持 SDK 行为。

Definition Agent 和 Result Summary 通过 Anthropic Messages 发送请求时，都会在请求体顶层设置 `"cache_control": {"type": "ephemeral"}`，使用默认的 5 分钟提示缓存。此设置适用于所有采用该格式的模型和端点。供应商返回的 `cache_creation_input_tokens` 和 `cache_read_input_tokens` 分别记录本次缓存写入与读取的 Token 数。

`OpenAIChatCompletions` 按名称排列 Agw 提供的工具，使相同工具集合具有稳定的请求前缀。在 OpenAI 官方端点，支持缓存路由的早期模型会收到根据固定指令和工具名称生成的 `prompt_cache_key`。调用方指定的键优先。

`OpenAIResponses` 在 OpenAI 官方端点使用 GPT-6.2 及后续系列时，将 Definition Agent 的固定指令和摘要请求的固定指令分别放入各自 `input` 开头的 `developer` 消息。当前请求追加的指令保留在顶层 `instructions`。使用服务端会话续接时沿用 SDK 的指令传递方式。

### Result Summary

System Agent 启用 `EnableSummary` 后，摘要模型按执行顺序接收本轮的用户输入、已送达的 Steer、Assistant 回复、工具调用及其返回值。问答工具的返回值按原始提问顺序关联选项、答案和备注，并记录取消状态。未配置 `SummaryModelProviderId` 时，摘要使用该 Agent 的 `ModelProviderId`。

External Agent 创建时若开启 `EnableSummary` 或指定 `SummaryModelProviderId`，后端返回 `InvalidParam`；更新 API 同样拒绝这两个字段。运行时忽略遗留的外部 Agent 摘要配置，允许的配置更新会清除这些遗留值。详情与列表响应始终将 External Agent 的摘要配置投影为 `EnableSummary=false`、`SummaryModelProviderId=null`，读取不会修改存储；前端也不展示外部 Agent 的摘要配置区域。Claude Code、Codex 和 Pi 的原生 Result 保留 SDK 的 author，不改写为 `$agw-server`。Result 的识别依据是消息类型，而不是 author。

Pi 在 `agent_settled` 后发布并持久化最终 Assistant 文本 Result；可关联到已保存的原回答时，携带 `resultSourceMessageId`。跨 Agent handoff 同时包含原回答和它的相同文本 Result 时只保留 Result；缺少原回答、内容不同或没有明确来源关联时不去重，也不会合并其他恰好相同的回答。

当 Definition System Agent 同时配置 `ResponseSchema` 与 `EnableSummary` 时，`result` 从本轮最后一条完整 Assistant 回复中提取唯一的 JSON 对象或数组，不再调用摘要模型，也不产生摘要用量。服务端移除 Markdown 围栏、外围说明和首尾空白，严格检查 JSON 语法及根类型，但不重新序列化字段和值；无有效 JSON、JSON 不完整或含多个对象/数组时明确失败，不保存文本 Result。消息设置 `additionalProperties.resultFormat = json`；没有最终 Assistant 文本时不追加 `result`。流式执行先聚合当前最后一次模型调用的更新，因此 Tool 调用前的说明和更早的模型轮次不会混入结构化 Result。客户端直接按字面展示 JSON，不经过 Markdown 渲染；带该标记的旧历史也在展示时移除围栏和外围说明。

独立 Agent 和 Agentflow 中的 Agent 节点在执行成功后保留本次执行已有的原生 Result。关闭 Summary 时，服务端将最后一条完整文字回复复制为独立的 Result，并通过 `resultSourceMessageId` 关联原回复。

Agentflow 的 Agent 节点按根 Agentflow 和完整节点路径读取历史。节点在同一 Turn 中多次执行时，Summary 会使用该节点截至本次完成时的历史。Block 内的 Agent 节点也遵循这个规则。流程级总结只发生在显式 Output 节点：`ConfigJson.enableSummary` 为 `true` 时，流程必须只有一个 Output，并配置有效的 `SummaryModelProviderId`。传入总结模型的是流入 Output 的消息，Output 的 `Instructions` 会作为额外总结要求。

新增的 Result 保留原始输出，并以以下格式追加到输出末尾。

- `role = assistant`；
- 摘要与结构化 Result 使用 `author = $agw-server`，回复副本沿用原回复的作者；
- 顶层 `additionalProperties.type = result`；
- 结构化 Result 额外设置顶层 `additionalProperties.resultFormat = json`；
- `contents` 只有一个 `TextContent`。

总结文字可在有助于可读性时使用 Markdown（如标题、列表、强调或代码块），也可以保持纯文本；服务端除去首尾空白外不会改写模型返回的 Markdown。

总结为空或模型调用失败时仍返回 `Summary generation failed.`，不会使已成功的主执行失败；取消则继续向上传播。Summary 的 token usage 会累计到当前 project/context，并记录所属 Turn。`result` 会持久化供历史展示，`AgwChatHistoryProvider` 在构造下一轮模型历史时会过滤它。

对话详情的 `usage` 只合计已结算的用量：不属于 Turn 的记录，以及已经结束、结算时间（`usage_settles_at`）已到的 Turn 的记录。受理后尚未结束或结算时间未到的 Turn 列在 `usage.unsettledTurnIds` 中，客户端用推送的 `UsageContent` 计入这些 Turn，结算之后再读取详情。Turn 结束时以结束时间作为结算时间，Distributed 中断的结算时间见“状态机与一致性边界”一节。

### Steer：向运行中的 Turn 追加输入

Conversation Settings 中的 `Only Turn Result` 默认关闭。打开后，服务端推送 Result、控制消息和错误消息，并自动拒绝 Agent 的提问和工具审批。A2A Agent 请求用户回复时，服务端会取消远端任务。Agentflow 的 HumanGate 继续等待用户决定。支持 Steer 且交互策略允许追加输入的 Agent 继续接收 Steer，送达的输入会写入历史。

`SteerCommand` 由 `ExecutionConnectionContext.SteerTurnAsync` 处理：先做对话只读检查，再确认 `conversationId` 与连接一致、`turnId` 是活动 Turn；引擎不支持时抛 `SteerNotSupported`。输入放入该 Turn 的 `SteerInbox`，命令返回只表示已受理。

普通 Agent Turn 的 `SteerInbox` 属于 `ActiveTurn`，并绑定在 Turn 的 `ExecutionScope` 上。Agentflow 的 Steer 经 `AgentExecutionRegistry` 按 `executionId` 路由到一个节点实例；实例状态的 `steerable` 表示该目标是否接受输入。每条输入恰好有一个终态，取走与关闭在同一把锁内完成：

- MAF 管线最外层的 `SteerInjectionChatClient` 在每次模型调用前取走输入，追加到请求末尾（位于上一 Step 的工具结果之后），并向客户端写出用户消息（`messageId = steerId`）和 `steer-delivered`。输入与工具结果一起写入历史。模型输出结束时，`AgentExecutionRunner` 调用 `TakePendingOrCloseAsync`，有输入就继续同一个实例。
- 节点送达：节点实例的 runner 在下次模型调用前取走目标 Steer，并写出用户消息及 `steer-delivered`。实例等待用户回答时，Steer 保留在这个实例上；实例取得回答后，在下一次模型调用前发送输入。
- 交还：Turn 或目标实例结束时关闭相应集合，剩余输入以 `steer-returned` 交还，内容是原始输入。Agentflow 返回消息还带 `executionId` 与 `nodePath`。送达写出被取消时，未送达的输入同样交还。

System Agent 在两种执行方式下都支持 Steer。Codex 和 Pi 在 InProcess 方式下支持。能力由 `ExecutionInputCapabilities` 按引擎判断。`Execution:Steer:MaxPendingPerTurn`（默认 8）限制同时等待送达的数量。

`agw_steer_total` 记录 Steer 送达或交还的次数，`agw_steer_pending_duration` 记录 Steer 等待终态的秒数。两项指标都带有 `engine`、`outcome` 和 `runtime_type` 标签。

### Interrupt、HumanGate 与用户信息交互

`InterruptCommandHandler` 只作用于当前活动 turn。`ActiveTurn.RequestInterrupt` 会先调用 runtime 专用 interrupt hook，再取消 linked cancellation source。没有活动 turn 时，服务端返回 system message。只读的 extension 请求方先被写入检查拒绝，不写出任何消息。

工具审批、HumanGate 和用户输入分别使用类型化请求。`InProcessInteractionSession` 在一个操作内登记 pending、发布 `interaction-request` 并等待响应；连接等待状态来自整个 pending 集合。客户端提交 `HumanResponseCommand.response`，其中 `kind` 和 `interactionId` 必须匹配原请求。普通工具决定携带 `approved` / `scope`，HumanGate 携带 `approved` / 可选 `responseText`，用户输入携带 `cancelled` / `responseData`。命令 handler 只负责翻译和转发，交互模块负责响应校验与生命周期。完整场景和扩展示例见 [HumanInteraction](HumanInteraction/README.md)。

Claude Code External Agent 的原生 `AskUserQuestion` 通过 SDK stdio `can_use_tool` 回调接入同一套 channel。Agw 在每次 Agent run 内显式绑定当前 channel，把原生 `tool_use_id` 作为 `callId` 发出问卷 control message，并将客户端提交的 `answers` 作为 `updatedInput` 返回 Claude Code。后台执行和没有活动 channel 的调用会被拒绝；Claude Code 的此类请求经 InProcess channel 处理，不进入 Distributed HITL 恢复流程。

Claude Code External Agent 默认启用 SDK partial messages。适配器读取原生 `StreamEvent` 的内容块索引，SDK 后续补充的工具内容继续追加到同一条消息。Codex 按 thread、turn 和 item ID 保持消息身份，文本、thinking、工具和图片内容按收到的顺序保存；reasoning summary 与正文通过 `reasoningKind` 和内容索引分别归并。Pi 输出文本增量和新增内容块，每个内容只通过流式路径交付一次。usage 继续走计量链路，Result 使用独立消息 ID。

实时消息通过 `ReceiveMessage(AgwMessage)` 追加内容。`additionalProperties` 携带 `sourceMessageId`、`producerScopeId`、`conversationGeneration` 等来源信息；`@agw/execution-core` 按消息和内容块身份累积正文。服务器在持久化边界读取完整历史快照，SDK 流式历史回调只参与调用收尾。取消或失败时保存已经收到的正文，后续模型历史继续保留这些正文，并过滤未配对的工具调用。执行状态由 turn 和 execution 管理。

扩展 Agent 时提供适配器 factory，将原生新增内容及其消息、内容块身份交给公共追加路径，并使用 SDK 消息处理器和真实数据库验证交付与历史读取。接入说明见 [History](Agents/History/README.md)。

Claude 历史适配层会先过滤纯传输通知，再按相邻的稳定消息 ID、角色、作者和消息类型重新聚合 assistant 片段，最后清理空内容并入库。这样 `thinking_tokens` 等通知不会把同一段 thinking 拆成多行，也不会丢失单独传输的空格；工具结果、错误和 Result 边界仍保留。客户端的共享历史准备逻辑只为已有碎片记录做相邻合并，不跨轮次或跨实际消息重排。此处理不回写既有数据库记录。

## Distributed HITL：`ask_user_question` 如何跨重启恢复

`Execution.Provider` 的结构是：

```text
Execution.Provider
├── InProcess
└── Distributed
    ├── PostgreSQL：执行状态、checkpoint、pending、response
    ├── PostgreSQL DistributedLock：跨 Server 排他执行
    └── IExecutionEventStream：消息回放
        ├── PostgreSQL（默认）
        └── Redis Stream（可选）
```

这个实现借鉴 [Microsoft Agent Framework Durable Extension](https://learn.microsoft.com/en-us/agent-framework/integrations/durable-extension) 的“在人工边界保存 checkpoint，收到外部回答后恢复”思路，但不依赖 AzureManaged 或 Durable Task Scheduler。Agw 的 Agentflow 是按数据库定义动态构造的，因此由自己的 PostgreSQL 单行状态机和后台 worker 承担调度。

### 第一性原理拆分

跨进程、跨 Pod 的 HITL 只需要恢复以下事实：

| 必须恢复的事实 | 唯一来源 | 理由 |
| --- | --- | --- |
| execution owner 与不可变启动输入 | PostgreSQL `durable_execution` | 用 `[Encrypted]` 保护输入和环境变量，并用于用户鉴权 |
| execution 状态与下一 segment index | PostgreSQL `durable_execution` | 任意 Server 都能判断该执行是否可领取 |
| 当前 pending human requests | PostgreSQL 加密 JSON | 新 Pod 可重建问题卡片并校验 requestId |
| human response | PostgreSQL 加密 JSON | 回答先落库，再把状态从 `WaitingForHuman` 推进到 `Resuming` |
| Agentflow checkpoint | PostgreSQL 加密 JSON | 与 pending、response 在同一行原子提交，不会出现半个恢复点 |
| Agent / Agentflow node 的模型 session | 既有 PostgreSQL `agent_session_state` | 复用现有会话连续性，不新增第二份 session 状态 |
| 跨 Server 排他权 | PostgreSQL advisory lock | 同一 execution 同时只有一个 Server 执行 segment |
| token/message replay cursor | `IExecutionEventStream` | PostgreSQL 或 Redis Stream 实现，支持实时输出与断线重放，不参与执行判定 |
| 当前 turnId/cursor | 当前 `ExecutionSession` 的内存 | SignalR 重连后继续接收 Turn 消息 |
| Card 渲染作用域 | 启动清单中的 `StreamingScopeId`（等于 turnId） | Server B 恢复时仍能用 `streamingScopeId + callId` 命中历史 Tool call |

状态机只使用一张 `durable_execution` 表，没有为 checkpoint、pending 或 response 分表。除 `BaseEntity` 审计列外，核心字段为：

- `Id`、稳定 owner `UserId`、加密的 `ManifestJson`；
- 明文 `ProjectId` / `ProjectConversationId` 与 `ScopeBackfilled`，用于项目/会话范围索引和调度资格校验；
- `Status`、`SegmentIndex`、`StateChangedAt`；
- 加密的 `CheckpointJson`、`PendingInteractionsJson`、`ResponsesJson`、`ErrorMessage`；
- 乐观并发字段 `StateVersion`，用于保护终态不被迟到结果覆盖。

`DurableExecutionScopeMaintenance` 保留 execution 锁下的归属一致性校验、会话 generation 校验及损坏隔离。新执行同时写入 Project/Conversation 归属及 `ScopeBackfilled=true`；调度只领取索引完整且标志为 true 的记录。旧清单缺少用户或工作区快照时拒绝恢复，不回退管理员、不重新捕获目录。启动、后台、删除及 checkpoint 恢复均不再回填历史记录。

损坏记录在 execution 锁和 StateVersion 条件更新保护下隔离，非终态转为 Failed；并发 Interrupt 胜出时不覆盖。明确与 Manifest 冲突的索引归属会清空；无法解密但既有索引未被否定时保留归属以支持清理。原始加密数据保留。未回填记录不会被标记为已回填，也不会根据猜测的归属清理。段启动仍复用一次加载/解密的健康记录，物化失败时额外读取标量元数据用于隔离。

升级前应排空旧执行，并同步更新 Server 和客户端。本次清理不修改数据库字段、索引和迁移历史。相关持久化适配器仍显式注入维护服务与锁；调用方取消和非预期锁取消继续传播。

PostgreSQL event stream 另使用一张 `execution_stream_entry` append-only 表，保存 `TurnId + SegmentIndex + Sequence + 加密 PayloadJson`。这张表不能与状态行合并：流式 token 数量无界且写入频繁，把它们放入 `durable_execution` 会持续放大单行、制造状态更新冲突。它也不能复用对话历史表，因为对话历史不具备 execution cursor 和逐条传输消息语义。

Job 执行是 Events 投递的一部分。Control Plane 和 Standalone 的 Events workers 处理 Timer 计划与投递；每次投递通过 `IBackgroundExecutionFacade` 提交后台执行。Distributed 部署由 Data Plane worker 执行已提交的请求，Events 根据完成结果更新投递和尝试记录。Jobs API 从这些尝试记录生成运行历史，并通过 `turn_id` 定位项目会话。

因此新增实体严格保持为两张表：一张有界状态快照，一张可选的 PostgreSQL 消息流。单行状态快照保证一次 segment 的 checkpoint、pending 和状态一起成功或一起失败；任意 event stream 实现都不保存执行事实。消息流完全不可用时，执行仍能等待、回答、恢复，并根据 PostgreSQL 状态合成 pending/terminal 消息。

| Event stream 实现 | 优点 | 代价 |
| --- | --- | --- |
| PostgreSQL（默认） | 不增加基础设施；消息与状态使用同一个共享数据库 | 默认按 250 毫秒或 100 条事件批量提交；每条事件仍独立存储，需要制定表清理策略 |
| Redis Stream | 高频追加和 cursor 回放开销更低；原生 TTL | 需要额外部署共享 Redis，TTL 到期后不再保留中间输出 |

### 组件与边界

```mermaid
flowchart LR
    Client["Web / Desktop<br/>turnId + cursor"] <-->|"SignalR"| Pod["任意 Agw Server"]
    Pod --> Session["DurableExecutionAttachment<br/>attach / respond / interrupt"]
    Session --> Coordinator["DurableExecutionCoordinator"]
    Coordinator --> State[("PostgreSQL<br/>state + checkpoint<br/>pending + response")]
    Worker["DistributedExecutionWorker"] --> State
    Worker --> Lock["PostgreSQL<br/>DistributedLock"]
    Lock --> Executor["DurableExecutionSegmentExecutor"]
    Executor --> Agent["Agent / dynamic Agentflow"]
    Agent --> SessionState[("PostgreSQL<br/>existing Agent session")]
    Executor --> Stream["IExecutionEventStream"]
    Stream -. "Provider=Postgres" .-> PgStream[("PostgreSQL<br/>execution_stream_entry")]
    Stream -. "Provider=Redis" .-> Redis[("Redis Stream<br/>message replay")]
    Coordinator --> Stream
```

`ExecutionConnectionContext` 经统一的 `IExecutionStarter` 启动执行，Durable 实现委托 `DurableExecutionAttachment`。它是连接对持久 Turn 的订阅，不拥有后台任务；断开 SignalR 只停止当前订阅。Coordinator 每次访问状态都创建独立 DI scope，因此后台订阅不会持有已经释放的 request-scope `DbContext`。

### 首次执行、暂停与回答

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant P as 任意 Agw Server
    participant PG as PostgreSQL
    participant W as Distributed Worker
    participant L as PG DistributedLock
    participant E as Event Stream (PG / Redis)

    C->>P: ExecCommand(conversationId, stable turnId)
    P->>PG: INSERT manifest + status=Queued
    W->>PG: poll runnable execution
    W->>L: acquire(turnId)
    W->>PG: status=Running
    W->>E: append streaming output
    W->>W: defer ask_user_question at approval boundary
    W->>PG: transaction: checkpoint + pending + status=WaitingForHuman
    P->>PG: poll current status
    P-->>C: interaction-request(kind=user-input)

    C->>P: HumanResponseCommand(turnId, response.interactionId)
    P->>L: acquire(turnId)
    P->>PG: append response and set Resuming when a resume unit is ready
    W->>L: acquire(turnId)
    W->>PG: status=Running
    W->>W: restore checkpoint and inject response
    W->>E: append resumed output
    W->>PG: Completed or next WaitingForHuman
```

问题只在 checkpoint、pending 和 `WaitingForHuman` 已经提交后展示，因此回答不会指向尚未持久化的请求。恢复消息同时携带启动清单中的 `StreamingScopeId`（等于 turnId）作为 `streamingScopeId`；它与持久化的 `callId` 一起把 Card 精确放回原 Tool call，不能使用 Server B 新建的 `turn-start.messageId`。模型 Tool 参数中的 `answers` 不会被当作用户回答；客户端只接收 questions/metadata，真正回答由 `HumanResponseCommand.response.responseData` 提交。

恢复路径分两种：

- standalone System Agent：重建 Agent runtime，把回答还原为 `ToolApprovalResponseContent`，再由 `ResolvedHumanInteractionChannel` 将结构化回答注入真正的 `ask_user_question` Tool；
- Agentflow：用 PostgreSQL 中的 JSON checkpoint 初始化 `DurableAgentflowCheckpointStore`，调用 MAF `ResumeStreamingAsync`，并把已解析回答送入恢复后的 workflow。

同一个 checkpoint 可以包含多个 pending request。每个回答按 `requestId` 幂等保存。一个恢复单元的全部请求收到回答后，Durable Turn 可以进入 `Resuming`，其他单元可以继续等待。仍在运行的分段也能继续已经答完的单元。

### 状态机与一致性边界

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Running: 获得 PG lock
    Running --> WaitingForHuman: 原子保存 checkpoint + pending
    WaitingForHuman --> Resuming: 全部 response 已保存
    Resuming --> Running: 获得 PG lock
    Running --> Completed
    Running --> Failed
    Queued --> Interrupted
    Running --> Interrupted
    WaitingForHuman --> Interrupted
    Resuming --> Interrupted
```

- 客户端先生成稳定 `turnId`。同一 ID + 相同 manifest 重试是幂等；同一 ID + 不同 owner 或 manifest 返回 conflict。
- Worker 只把 `Queued`、`Resuming` 和可能由旧 Server 遗留的 `Running` 当作候选；真正执行前必须获得相同 turnId 的 PostgreSQL advisory lock。
- `StateVersion` 是乐观并发 token。中断会直接写入 `Interrupted` 并更新版本，已在运行的 segment 不能用迟到结果覆盖它。
- 中断立即结束 Turn。中断前有 worker 持有未过期的租约时，用量的结算时间为结束时间加 `Execution:Distributed:LeaseSeconds`，使被中断的 segment 退出前写入的用量都能计入；持有被中断租约（按 `LeaseEpoch` 匹配）的 worker 退出该 segment 后，把结算时间提前到退出时间。中断前没有租约时，结算时间为结束时间。
- checkpoint、pending、response 都通过 EF 加密拦截器落库；状态转换与对应 JSON 在一次 `SaveChanges` 中提交。
- 两种 event stream 实现都以 `segment-sequence` 作为确定性位置，segment 重放不会在同一逻辑位置重复追加。消息缺失时，订阅端会根据 PostgreSQL 终态合成 `turn-finished`；Redis 额外使用 TTL 控制保留时间。
- 执行语义是 at-least-once。若进程在有副作用的 Tool 已成功、但 segment result 尚未提交时退出，新 Server 会重放该 segment；Tool 必须使用 turnId/requestId 或业务键实现幂等，本实现不宣称 exactly-once。

### K8s 滚动更新

```mermaid
sequenceDiagram
    participant C as Client
    participant Old as Pod old
    participant PG as PostgreSQL
    participant Stream as Event Stream
    participant New as Pod new

    Old-->>C: output + human request
    Old->>PG: checkpoint + pending 已持久化
    Note over Old: Pod terminated，PG lock 自动释放
    C--xOld: SignalR disconnected
    C->>New: SettingCommand + SubscribeConversation({ resume })
    New->>PG: authorize + read status/pending
    New->>Stream: replay after cursor
    New-->>C: remaining output / current pending request
    C->>New: HumanResponseCommand
    New->>PG: persist response => Resuming
    New->>PG: acquire lock and resume next segment
```

等待中的 `ask_user_question` 不依赖旧 Pod 的 `TaskCompletionSource`，也不要求 sticky session。旧 Pod 在 `Running` 中被终止时，数据库保留输入 checkpoint；advisory lock 随连接断开自动释放。其他 Pod 在 recovery probe 到期后尝试获取锁，获取成功才重放该 segment。长时间正常运行的 segment 即使超过 probe 时间，也会因为旧 Pod 仍持有锁而保持排他。

滚动更新仍需保证新旧版本都能理解当前 manifest/checkpoint schema。`DurableExecutionManifest.CurrentSchemaVersion` 会拒绝未知版本；破坏兼容性的升级需要先让旧 execution 排空，或新增显式的兼容读取路径。

### 配置与部署前置条件

默认配置：

```json
{
  "Execution": {
    "Provider": "InProcess",
    "Distributed": {
      "WorkerPollingMilliseconds": 250,
      "MaxConcurrentExecutions": 4,
      "RecoveryProbeSeconds": 30,
      "LockAcquireTimeoutMilliseconds": 500,
      "EventStream": {
        "Provider": "Postgres",
        "ReadPollingMilliseconds": 250,
        "ReadBatchSize": 100,
        "Redis": {
          "ConnectionString": "",
          "StreamTtlMinutes": 1440
        }
      }
    }
  }
}
```

集群部署通常用环境变量覆盖：

```bash
Execution__Provider=Distributed
Database__Provider=postgres
Database__ConnectionString=<postgres-connection-string>
DistributedLock__Provider=postgres
DistributedLock__ConnectionString=<optional-separate-postgres-connection-string>
Execution__Distributed__EventStream__Provider=Postgres
```

需要 Redis Stream 时再覆盖：

```bash
Execution__Distributed__EventStream__Provider=Redis
Execution__Distributed__EventStream__Redis__ConnectionString=<redis-connection-string>
```

`DistributedLock:ConnectionString` 为空时复用 `Database:ConnectionString`。`Distributed` 模式会拒绝 SQLite 或 `inmemory` lock；只有选择 Redis event stream 时才校验 Redis connection string。

启用前必须满足：

1. 所有 Server 连接同一个 PostgreSQL；选择 Redis event stream 时还必须连接同一个 Redis。
2. 所有 Server 共享 Data Protection key ring；否则新 Server 无法解密 manifest、checkpoint、pending、response 和 PostgreSQL stream payload。
3. 主目录与所有附加目录对可能执行 segment 的 Server 可见，并具有相同语义的挂载路径；发布时按数据库 provider 应用 `AddProjectAdditionalDirectories` 迁移。
4. 在启动副本前应用当前 PostgreSQL migration，确保 `durable_execution`、`execution_stream_entry` 和 Agentflow checkpoint 表存在；只有后续模型变更才需要生成新的双 Provider migration。
5. 配置足够的 graceful termination 时间，并让有副作用的 Tool 实现业务幂等。
6. 制定 PostgreSQL execution/stream 记录的清理策略；选择 Redis 时配置 Stream TTL。清理消息只影响中间回放，不会丢失 execution 状态、checkpoint 或 pending request。

Distributed 支持 System Agent（Maf）与 A2A Agent。每次 A2A Turn 在一个 segment 内完成，Worker 故障导致 segment 重试时会再次发送输入。System Agent 与 Agentflow 支持持久 HITL，等待期间需要保持活动执行依赖的定义与已保存 checkpoint 兼容。

### 断开连接

```mermaid
stateDiagram-v2
    [*] --> ConnectedIdle
    ConnectedIdle --> Running: ExecCommand
    Running --> ConnectedIdle: turn finished
    Running --> Running: InterruptCommand
    ConnectedIdle --> Disposed: disconnect
    Running --> DetachedRunning: disconnect
    DetachedRunning --> Disposed: turn finished
```

在 `InProcess` 模式中，断线移除连接的对话订阅。Turn 继续执行或等待人工回答，消息保存在 `TurnBroadcast` 中。Turn 结束后释放启动连接的 scope。

在 `Distributed` 模式中，断线移除订阅并立即释放 connection scope。后台 worker 继续处理 Turn。重新配置对话并调用 `SubscribeConversation` 后，可以继续接收消息和提交操作命令。

## 状态归属与并发约束

| 状态 | 所有者 | 说明 |
| --- | --- | --- |
| connection id 映射 | `ExecutionConnectionRegistry` | SignalR transport 生命周期 |
| attached、command gate、DI scope | `ExecutionConnection` | connection 生命周期与命令串行化 |
| settings、resolved task、workspace、target | `ExecutionConnectionContext` | 只能通过原子操作更新 |
| Agent/Agentflow runtime | `InProcessExecutionStarter` | 空闲 turn 之间复用，Context 维护失效规则，不向 handler 暴露 |
| SDK AgentSession | `AgentRuntime` | 由 `AgentSessionStateStore` 加载和保存 |
| 当前 turn | `RuntimeBase` | 同一 runtime 最多一个 |
| cancellation、interrupt hook | `ActiveTurn` | 一次执行独享 |
| 待处理的审批与用户交互请求 | `InProcessInteractionSession` | 每个 turn 独享 |
| settings/task/target/user/workspace/message sink 快照 | `RuntimeTurnContext` | AsyncLocal，只读、仅在 turn 内可见 |
| durable manifest / owner / status / segment | PostgreSQL | 单行 execution 状态机 |
| pending / response / checkpoint / error | PostgreSQL | 加密 JSON，与状态转换原子提交 |
| execution 排他权 | PostgreSQL DistributedLock | 按 turnId 获取 advisory lock |
| durable output cursor | `IExecutionEventStream` | PostgreSQL 或 Redis Stream；缺失终态时以状态表合成，不作为执行事实来源 |

`ExecutionConnection` 的 command gate 保护命令级状态变更，`RuntimeBase` 的 lock 保护活动 turn。两个锁解决的问题不同，不应合并：前者负责命令串行化，后者负责后台 turn 生命周期。

## Command 扩展

Execution command 是 compile-time 模块扩展，不做 assembly scanning 或运行时插件加载。新增 command 只涉及 contract、typed handler、一次 DI 注册和测试，不需要修改 `AgentRunCommand`、dispatcher 或 SignalR 配置。下面以 `StopCommand` 为例。

### 1. 创建 command 切片

在 `Commands/Stop/` 中新建 `StopCommand.cs`，contract 与后续 handler 使用同一个 namespace：

```csharp
using Agw.Agents.Execution.Commands.Abstracts;

namespace Agw.Agents.Execution.Commands.Stop;

public sealed class StopCommand : AgentRunCommand
{
    public string? Reason { get; set; }
}
```

客户端发送的 discriminator 将是：

```json
{
  "type": "StopCommand",
  "reason": "user requested"
}
```

### 2. 在同一目录实现 handler

在 `Commands/Stop/` 新建 `StopCommandHandler.cs`：

```csharp
using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.Connections;

namespace Agw.Agents.Execution.Commands.Stop;

public sealed class StopCommandHandler : IExecutionCommandHandler<StopCommand>
{
    public Task HandleAsync(
        StopCommand command,
        ExecutionConnectionContext context,
        CancellationToken cancellationToken) =>
        context.InterruptTurnAsync(turnId: null, command.Reason, cancellationToken);
}
```

handler 应保持薄，只做 command 校验/翻译并调用 context 的稳定操作。若新 command 需要新的 connection 能力，应先在 `ExecutionConnectionContext` 中设计一个能维护完整不变量的操作，而不是暴露字段、runtime 或 message sink。

一个 command 的 contract、handler 和直接测试应保持命名一致；只有真正被多个 command 共享的抽象才进入 `Commands/Abstracts/`。

### 3. 注册 DI

在 `Agw.Agents.Execution.DependencyInjection.AddAgentExecution` 中增加：

```csharp
services.AddExecutionCommand<StopCommand, StopCommandHandler>(nameof(StopCommand));
```

这一次调用同时注册 handler 和 JSON 派生类型映射。command CLR type 或 discriminator 重复时，应用在构造 dispatcher/options 时失败，避免出现不确定分派或协议漂移。

### 4. 明确 command 的行为边界

实现前需要决定以下事项：

- 活动 turn 期间是否允许执行；由 context 操作统一执行 busy 规则。
- 是否修改 settings、resolved task、workspace、target 或 runtime；这些状态只能由 context 维护。
- 是否启动后台工作；执行 Agent/Agentflow 时应走 Context 的 `StartTurnAsync` 和 `IExecutionStarter`，InProcess 实现再调用 `RuntimeFactory` 和 `RuntimeBase.StartTurn`。
- 输出是 system message、error message，还是进入标准 turn 协议。
- command 是否需要加入客户端 contract 类型和前端调用封装。

不应在 handler 中使用 `IHubContext`、捕获 Hub、创建锁、解析 project/task，或直接操作 `RuntimeBase`。这些行为分别属于 transport adapter、connection context 和 runtime 模块。

### 5. 添加测试

至少覆盖：

- contract 的 JSON discriminator 和字段反序列化；
- dispatcher 能找到唯一 handler；
- handler 在 idle、running 和无 runtime 状态下的行为；
- connection context 的状态失效与 runtime 释放；
- 客户端可见消息及错误边界。

现有测试可作为入口：

| 测试 | 覆盖内容 |
| --- | --- |
| `ExecutionRequestsTests` | command JSON contract |
| `ExecutionCommandRegistrationTests` | typed handler/JSON 单一注册 seam 与重复 discriminator |
| `ExecutionCommandDispatcherTests` | handler 查找、未知命令、重复注册 |
| `ExecutionCommandHandlerTests` | handler 翻译与 connection context 状态规则 |
| `ExecutionConnectionTests` | idle/running/HumanGate 断线处理 |
| `InProcessExecutionStarterTests.cs` / `DurableExecutionStarterTests.cs` | 两类目标的启动回执、取消与拒绝、Durable 断开后幂等重试 |
| `RuntimeBaseTests` | 单活动 turn、中断和 AsyncLocal 作用域 |
| `RuntimeTurnContextAccessorTests` | 上下文恢复与并行隔离 |
| `TurnPipelineTests` | streaming、buffering 和终止状态 |
| `ExecutionHubContractTests` | SignalR Hub 的公开契约 |

运行 Execution 相关测试：

```bash
dotnet test tests/Agw.Agents.Tests/Agw.Agents.Tests.csproj
```

如果修改了 `IAgentExecutionFacade` 或跨模块 Contracts，还需要运行：

```bash
dotnet test tests/Agw.A2A.Tests/Agw.A2A.Tests.csproj
dotnet test tests/Agw.Events.Tests/Agw.Events.Tests.csproj
```

## 非 SignalR 调用

A2A 调用 `IAgentExecutionFacade.ExecuteStreamingAsync`，将统一执行事件映射为 A2A 协议事件。Events 投递 worker 通过 `IBackgroundExecutionFacade` 提交执行，并通过执行完成事件更新投递和运行尝试。

- Job 订阅以 `FullAccess` 执行。新建会话记录 `kind = event:timer` 和触发事件的 `relate_id`。
- 事件订阅触发的 Agentflow 可以通过 `ask_user_question` 在原会话等待回答。收到回答后继续同一个 Turn，执行进入终态时发布 `agw.execution.completed`。
- 执行权限随请求传入 InProcess Agent 或 Agentflow，并保存在 durable manifest 中供 worker 恢复使用。普通工具审批收到 `always-tool` 响应后继续执行。无人值守执行遇到 `ask_user_question` 或 HumanGate 时返回失败。
- `FullAccess` 对 Codex 映射为 `SandboxMode = DangerFullAccess` 和 `ApprovalPolicy = Never`，对 Claude Code 映射为 `bypassPermissions`。工作目录和用户资源归属限制继续适用。
- Agents 模块根据 `Execution:Provider` 选择运行方式。`IDurableAgentExecutionFacade` 提供 durable 执行的恢复和中断入口。
