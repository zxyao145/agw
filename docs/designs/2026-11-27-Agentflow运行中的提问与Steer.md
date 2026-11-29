# Agentflow 运行中的提问、等待回答与 Steer

文中每一项都标明相对当前代码的变更类型：【新增】表示当前代码没有；【修改】表示改动已有的表、接口、消息、类或界面；【删除】表示移除已有内容。

## 名词解释

| 名词 | 含义 |
| --- | --- |
| Agent 执行实例 | 一次 Agent 执行：普通运行中是一个 Turn；Agentflow 中是一个 Agent 节点的一次执行，协作块成员、嵌套 Workflow 的内部节点同样如此。循环再次进入同一节点时是新的执行实例。 |
| `executionId` | 执行实例的标识（UUIDv7）。普通运行的执行实例使用 `turnId`；节点的执行实例在开始时分配，跨 Distributed 分段保持不变，Worker 接管后重新执行同一次执行时沿用原值。 |
| 节点路径 | 执行实例从根流程开始的完整位置，由各级路径段以 `/` 连接。顶层节点与嵌套 Workflow 内部节点的路径段是它的 `nodeId`，协作块成员的路径段是 `{块的 nodeId}.{memberId}`。每个路径段在连接之前先编码：`%` 写为 `%25`，`/` 写为 `%2F`。节点 ID 中含有 `/` 时，不同的位置仍然得到不同的路径。命令、消息、接口与各个键使用的都是这份编码后的路径。同一个节点路径同一时刻只有一个未结束的执行实例。 |
| 执行序号 | 同一个节点路径在一个 Turn 中的第几次执行，从 0 开始，使用现有的 `AgentflowNodeExecution.ActivationIndex`。Distributed 中每一次执行在 `execution_instance` 中有一行并记录开始时的分段，Worker 接管后重新运行分段时，每一次执行得到与原来相同的序号。 |
| 等待句柄 | 执行实例进入等待时节点交给 Workflow 的唯一请求 `agw_execution_wait`，调用 ID 含 `executionId`。实例自己的提问、审批与回复不经过 Workflow；实例结束时才回应这个请求。 |
| 实例存档 | 节点执行实例进入等待时保存的状态，内容与普通 Agent Turn 的存档（`AgentTurnCheckpoint`）相同。Distributed 中用它继续实例，命名存档恢复时用它重建实例。 |
| 实例输入 | 一次执行开始时交给执行核心的内容：节点输入消息，以及宿主选项中交给模型的部分（附加指令与工具声明）。从实例存档继续、接管后核对与命名存档恢复都使用它。 |
| 节点会话键 | 节点执行实例保存与恢复会话使用的键：`{根 Agentflow Id:N}:{节点路径的 SHA-256 小写十六进制}`，固定 97 个字符。同一个子流程被引用两次时，两个位置的键不同；节点路径再长也不超过列长度。 |
| 节点历史范围 | 节点执行实例读写模型历史使用的范围：`agentflow:{根 Agentflow Id:N}:node:{节点路径的 SHA-256 小写十六进制}`，固定 112 个字符，与节点会话键使用同一个根流程 Id 与同一个散列。 |
| 节点权限模式 | Agentflow 中一个 Agent 节点使用的权限模式：用户为该节点选择的模式，没有选择时使用 Turn 的权限模式。它经过 `ExecutionPermissionService.Validate(agent, provider, mode)` 校验，与该 Agent 单独运行时的校验相同。 |
| 节点权限版本 | 一个 Agent 节点的节点权限模式最近一次变化时的权限计数（`ExecutionSettings.PermissionVersion`）。其他节点的权限变化不改变它；本节点切换权限后再切回原值，它也会变化。已保存的工具授权与外部 Agent 运行实例的复用都按它判断。 |
| 共用执行核心 | 普通运行与节点执行实例共用的执行逻辑：运行实例创建、Step 循环、审批批次、Steer、交互策略、Result、会话保存。 |
| 路由 | Agentflow 的职责：为节点选择或创建执行实例，等待它完成，把它的最终响应交给下游。 |
| 实例完成 | 执行实例的 Step 循环结束：模型不再请求工具，且没有待送达的 Steer。与普通 Turn 结束的条件相同。 |
| 最终响应 | 实例最后一个 Step 的响应消息，加上执行核心为这次执行生成的 Result 消息（有时）。条件分支的 `result` 规则读取其中的 Result。 |
| 恢复单元 | Distributed 中可以独立恢复的一组待回答请求：一个执行实例同一 Step 的审批批次，或一个单独的请求（HumanGate、计划审核、A2A `reply`）。 |
| 流程请求 | 流程自己提出的请求：HumanGate、Magentic 块的计划审核与 `CheckpointMarker` 的存档请求。顶层流程的请求直接来自根 Workflow 的端口；嵌套 Workflow 与协作块内部的请求以函数调用的形式经外层节点的端口转出，带请求来源。 |
| 请求来源 | 嵌套 Workflow 与协作块内部的流程请求转出时写在函数调用上的标记：提出请求的节点的节点路径与内部端口 ID。`AgentflowTurnExecutor` 按它识别请求。 |
| 提问工具 | 模型向用户提问并等待回答的工具：System Agent 的 `ask_user_question`、Claude Code 的 `AskUserQuestion`、Codex 的 `request_user_input`，以及 Pi 扩展通过扩展界面发起的选择、确认与输入请求。 |
| 交互式运行 | `ExecutionSettings.HumanInteractionPolicy` 为 `Allow` 的 Turn。实例是否接受交互还要看 ResultOnly 是否对该实例生效（1.3）。 |

## 背景

用户在 Agentflow 中运行一个 Codex 节点（`coding`）。节点需要用户确认是否生成两份 migration，它把问题和两个选项写成普通文字后结束运行。这段文字随后交给下游节点；用户回复时，新的 Turn 又从 Input 节点开始。运行期间 composer 也不能使用 Steer。用户要求 Agentflow 中的提问、等待回答与 Steer 和普通 Agent 运行一致，并明确了结构：普通运行和流程节点共用 Agent 的执行逻辑，Agentflow 负责路由。

用户的产品选择：判断“节点在等待回答”只认提问工具与 A2A 的 `input-required`；不提供“把消息发给指定节点”的入口；节点用纯文字提问时，回复仍交给下游。

当前代码中，普通运行与节点各有一套执行路径：

| 方面 | 普通运行 | Agentflow 节点 |
| --- | --- | --- |
| 执行驱动 | `AgentTurnExecutor.RunStepsAsync` 的 Step 循环 | MAF agent host 调用 `AgentflowNodeScopedAgent`，节点内没有 Step 循环 |
| 运行实例创建 | `AgentRuntimeFactory.CreateRuntimeAsync`：读取 provider session 并决定是否恢复，`DeferHumanInteractions = true` | `CreateAgentflowNodeAgentAsync`：`IsResume = false`，不传 provider session，`DefaultMode = "execute"`，InProcess 交互式运行时 `DeferHumanInteractions = false` |
| 会话键 | `agent_session_state` 中 `agentflow_node_id` 为空 | `{当前流程 Id:N}:{historyNodeId}`，嵌套流程取子流程自己的 Id |
| 模型历史范围 | `HistorySessionState` 初始化时不带历史范围，读写 `history_scope` 为空的行 | `agentflow:{当前流程 Id:N}:node:{historyNodeId}`，嵌套流程取子流程自己的 Id |
| 运行实例的生命周期 | InProcess：Host 在 `CanReuseAsync` 成立时跨 Turn 保留 `AgentRuntime`，外部进程与原生 session 继续使用；Distributed：每个分段重建 | `AgentflowRuntimeFactory` 在创建 Workflow 时预先创建全部节点的 Agent，随 `AgentflowRuntime` 保留 |
| 用户记忆 | 外部引擎在每个 Turn 的第一条外部用户请求前加入用户记忆与附加目录说明（`ExecutionScope.TryBeginMemoryInjection`） | `TryBeginMemoryInjection` 一直调用到根 Turn，整个 Agentflow Turn 只允许一次 |
| 权限模式 | `ExecutionPermissionService.ForAgent` 给出该 Agent 支持的模式 | `IntersectCapabilities` 取流程中全部 Agent 支持模式的交集，每个节点使用同一个模式 |
| 人工审批 | `DecideBatchAsync` 把同一 Step 的请求作为一批登记；来源固定为 `standalone`；轮数上限按 `PendingInteractionSet` 累计 | InProcess 中输入工具在函数调用内逐个经交互通道等待；审批经 Workflow 请求处理 |
| Steer | Turn 作用域绑定 `SteerInbox`，模型不再请求工具时 `TakePendingOrClose`，有输入就继续 | 不支持 |
| 模式 | 用户在 composer 中选择的模式经 `SetModeCommand` 与 `requestedMode` 应用 | 只对 Agent 目标传 `requestedMode`，节点固定 `execute`，没有选择入口 |
| ResultOnly | `Settings.ResultOnly && runtime.EmitsTurnResult` 时过滤出站消息、拒绝人工交互、不绑定 Steer | Agentflow 一律绑定允许交互的通道 |
| 运行选项 | 无宿主选项 | `ExecutionRunOptions.With(options, ...)` 保留宿主选项；Handoff 块经它把 `handoff_to_*` 工具与交接指令交给成员 |
| Result | `AgentTurnExecutor.CreateResultAsync` | `AgentflowNodeScopedAgent` 按节点 Result 选项另行生成 |

由此产生的可观察差异：

- 外部 Agent 节点不恢复原生会话。ACP 测试 `AcpAgentExecutionTests` 断言同一对话连续两次运行同一节点发出两次 `session/new`，得到两个不同的 sessionId。
- System Agent 节点在同一 Step 发出两个 `ask_user_question` 时，InProcess 中第二个问题要等第一个回答后才出现。
- Codex：agw 没有注册 app-server 的 `item/tool/requestUserInput` 处理函数，Codex 0.172.0 在默认协作模式下也不提供 `request_user_input`，需要打开 `default_mode_request_user_input`。普通 Codex Agent 与 Codex 节点都只能用文字提问。
- 普通 A2A Agent 在远端 Task 进入 `input-required` 时结束本轮，用户下一条消息继续同一个 Task；A2A 节点的这次输出直接交给下游。
- Distributed 支持 System Agent、A2A 与 ACP（`EngineKinds.SupportsDistributedExecution`）。这项检查只在普通 Agent 的分段中执行（`DurableExecutionCoordinator`），不支持的引擎得到 `AgentExecutionFailed`；Agentflow 节点创建 Agent 时没有这项检查。
- MAF 1.21 的 `MagenticWorkflowBuilder` 单独接收 manager（`CreateMagenticBuilderWith(manager)`），它的文档说明 manager 不支持工具调用，人工参与只有计划审核（`RequirePlanSignoff`）与参与成员的工具审批。当前 `MagenticBlockBuilder` 把块成员中 `IsManager = true` 的那个成员作为 manager，它引用的是用户配置的 Agent。
- 计划审核：`MagenticBlockBuilder` 按块选项调用 `RequirePlanSignoff`，MAF 以 `MagenticPlanReviewRequest` 请求用户审核，回应是 `MagenticPlanReviewResponse`（审核意见为空表示批准）。`AgentflowMessageMapper.CreateInteractionRequest` 只识别 `ToolApprovalRequestContent` 与 HumanGate 端口上的请求，其余请求返回 null，`AgentflowTurnExecutor` 随即抛出 `AgentExecutionFailed`；代码中没有处理计划审核请求的位置。
- 协作块的内部 Workflow 经 `workflow.AsAIAgent()` 绑定为一个节点（`AgentflowBlockBuildSupport.BindWorkflow`）。
- MAF 的 Superstep：当前 Superstep 中全部 executor 返回之后才进入下一个 Superstep（官方文档的 Synchronization Barrier）。节点在 executor 内等待用户回答时，同一个 Superstep 中已经完成的其他分支也不能继续。
- MAF 的 agent host：响应中没有结果的 `FunctionCallContent` 与 `ToolApprovalRequestContent` 各自作为一个 Workflow 请求发出（`AIAgentHostOptions.InterceptUnterminatedFunctionCalls` 与 `InterceptUserInputRequests` 的文档）。`AgentflowTurnExecutor` 把不能映射为交互的请求按 `AgentExecutionFailed` 处理。节点的输出 executor 在收到 `TurnToken` 之后才把结果交给下游与 Output（`AgentflowWorkflowCompiler` 的 `BindChatProtocolTransform`）。
- 经 `AsAIAgent()` 绑定的 Workflow：内部 Workflow 的请求以函数调用的形式出现在响应中；收到调用 ID 对应待回应请求的 `FunctionResultContent` 时，`WorkflowSession` 把它转回原请求的回应（MAF 1.21 `SendMessagesWithResponseConversionAsync` 的文档）。
- 子流程中的 HumanGate 与 `CheckpointMarker`：编译器为 HumanGate 创建以 `nodeId` 为端口 ID 的请求端口，为 `CheckpointMarker` 创建端口 `{nodeId}__agw_checkpoint_request`，定义校验不限制子流程使用这两种节点。`AgentflowRuntimeFactory` 只把当前这一级流程的 HumanGate 与 `CheckpointMarker` 写入 `AgentflowWorkflowMetadata`；`AgentflowTurnExecutor` 按端口 ID 在根流程的元数据中查找，子流程的这两种请求经嵌套 Workflow 节点的端口转出后找不到对应的节点。
- Output 摘要：启用摘要的 Output 节点调用模型（`AgentflowWorkflowCompiler.CreateOutputBinding` 经 `IAgentTurnSummaryService.CreateResultAsync`），把得到的 Result 消息加在转发的消息之后。定义校验不限制 Output 节点有出边，摘要可以成为下游节点的输入。
- 命名存档：`AgentflowTurnExecutor` 在每个 `SuperStepCompletedEvent` 调用 `RecordCheckpointAsync`，有等待中的 `CheckpointMarker` 时记录存档；从存档恢复使用新的 `ResumeTurnId`。恢复时 `AgentflowCheckpointStore` 删除对话中序号大于存档 `BoundarySequence` 的历史行与之后的存档，不处理 `agent_session_state` 与 provider session 绑定。
- 外部引擎的 SDK：ClaudeCodeSdk 10.4.4 的选项有 `Resume`、`ContinueConversation` 与 `ExtraArgs`，没有把会话分支或回到指定位置的选项；ACP 没有回到指定位置的标准请求。CodexSdk.AppServer 10.0.4 的 `ThreadForkAsync`（`thread/fork`）可以用 `beforeTurnId` 在指定的原生 Turn 之前分出新的 thread，或用 `lastTurnId` 保留到指定的 Turn；它的 MAF 封装只提供 thread resume，应用可以自己持有 `CodexAppServerClient` 调用其余请求（`CodexImagePathReader` 这样读取 thread 的内容）。代码中没有调用会话分支的位置。
- 没有 provider session 绑定时各引擎选择的会话：Claude Code 使用新的 session ID，Pi 与 ACP 开始新的 session（`ExternalProviderSessionBindings.ResolveExternalProviderSession`）；Codex 使用 `Agent.Extra` 中配置的 `threadId` 与 `isResume`（`CodexAgentRuntimeOptionsMapper.Build`），配置了这两项的 Agent 在绑定被删除后会再次恢复配置的 thread。
- Agent Turn 的存档（`AgentTurnCheckpoint`）保存 Step 序号、审批轮数、序列化的会话、历史位置与待回答请求的身份，不含运行选项。
- 回答的规范化：`InMemoryPendingInteractionSet` 用创建它时的 Turn 权限模式调用 `InteractionRules.ValidateAndNormalize`，`DurableExecutionStore.SubmitHumanResponseAsync` 用清单中的 Turn 权限模式；同一个批准回答在 `AlwaysAsk` 下规范化为 `Once`，在 `AllowSameArguments` 下为 `AlwaysArguments`。
- 工具授权的版本：作用域的权限状态（`InteractionPermissionState`）取 `AgentExecutionContext.PermissionVersion`，`ExecutionSettings` 在权限模式变化时把它加一。`MafSessionApprovalState.Synchronize` 发现会话中保存的版本与作用域的版本不同时清空已保存的工具授权；`ExternalToolApprovalCache` 的键也含这个版本。
- Distributed 的请求发布：`DurableExecutionCoordinator.CommitResultAsync` 在分段以 WaitingForHuman 结束时才提交 `interaction-request` 事件；Worker 的续租循环按 `LeaseRenewSeconds` 运行。
- Distributed 的重新订阅：客户端把 `turnId` 与已经确认的 cursor 保存在本机，页面重新载入后从这个 cursor 继续订阅（`execution-session.ts`）；`DurableExecutionAttachment.AttachAsync` 只读取 cursor 之后的事件。`interaction-request` 是控制消息，不在对话历史中；节点状态快照只含节点状态与 `interactionId`，Agent Turn 没有快照。请求送达并确认之后重新载入页面，客户端得不到请求的内容。
- 条件分支的 `result` 规则（`AgentflowWorkflowCompiler.MatchesResultRule`）在节点交给下游的消息中查找同时带 `type = result` 与 `resultFormat = json` 的消息。
- Distributed：`DurableExecutionStore` 在当前全部 pending 都有回答后才把状态置为 Resuming，并且只在 WaitingForHuman 状态接受回答；Agentflow 分段在出现等待的第一个 Superstep 完成时就结束；`ResolvedHumanInteractionChannel` 按顶层 `NodeId`、`CallId`、工具名与输入形式读取已保存的回答。
- `agent_session_state.agentflow_node_id` 的长度上限为 512，`project_conversation_chat_history.history_scope` 的长度上限为 256。
- 模型历史按 `history_scope` 相等读取（`ConversationHistoryStore.ReadAsync`）。同一个子流程被父流程的 `left` 与 `right` 引用时，两个位置的节点使用同一个历史范围，互相读到对方的对话。`ConversationHandoffProvider` 与 `ConversationInputCopyFilter` 按 `agentflow:` 前缀与 `:node:` 分隔符识别节点的历史行，并从两者之间读取 Agentflow Id。
- 节点路径的构造：节点 ID 只有长度上限（200），没有字符限制（`AgentflowBehavior.Validate` 与实体配置）。`AgentflowNodeScopedAgent.CreateNodeScope` 以 `{父路径}/{nodeId}` 连接路径，协作块成员的 `nodeId` 是 `{块的 nodeId}.{memberId}`（`AgentflowBlockMemberKey`）。顶层节点 `left/coding` 与子流程 `left` 中的节点 `coding` 得到相同的路径 `left/coding`。
- ACP：普通 InProcess 运行连续两个 Turn 使用同一个进程与同一个 session（`AcpAgentSessionTests.RunTurn_SecondTurn_ReusesSessionAndProcess`）。运行实例重建后，`AcpAgent.RestoreSessionAsync` 只在服务声明 `session/resume` 或 `session/load` 能力时恢复，否则调用 `session/new`。
- 一个流程中有两个启用用户记忆的外部 Agent 节点时，只有先执行的节点得到用户记忆与附加目录说明。
- System Agent 单独运行可以选择 `AlwaysAsk` 与 `AllowSameArguments`；它与 Codex 在同一个流程中时，流程可选的权限模式只有 `FullAccess`。外部 Agent 的运行实例创建时调用 `ExecutionPermissionService.Validate(agent, provider, mode)`，普通 Codex Agent 收到 `AlwaysAsk` 时返回 `InvalidParam`。权限模式是连接的执行设置（`ExecutionSettings.PermissionMode`），经 `SettingCommand` 与 `SetPermissionModeCommand` 设置，活动 Turn 中的修改在下一个 Turn 生效。
- 交互身份：单个请求的交互 ID 为 `InteractionIdentity.ForProviderRequest(nodeId, providerRequestId)`，`InteractionRequestRegistry` 的键为 `(ProviderScopeId 或 NodeId, ProviderRequestId)`；`InMemoryPendingInteractionSet` 拒绝已在其他批次登记过的交互 ID，登记表拒绝同一个键上内容不同的请求。普通运行中待处理集合与登记表按 Turn 创建。请求描述经 `ToolApprovalRequestContent.AdditionalProperties` 随原生请求传递（`HumanInteractionToolMetadata`）。
- A2A：`A2ARemoteAgent.CreateRequest` 在会话的 Task 状态为 `input-required` 或 `auth-required` 时，把下一次输入发给同一个 TaskId；活动中的远端 Turn 被中断时调用 `tasks/cancel`，请求失败且 Task 正在等待输入时清除会话中的 Task。`CreateRequest` 每次生成新的 `MessageId`；A2A SDK 1.0.0-preview2 的 `GetTaskRequest` 可以读取 Task 的历史，流中断后的恢复（`RecoverClosedStreamAsync`）已经使用 `GetTaskAsync` 读取 Task 再继续。
- Distributed 接管：租约过期的 Running 执行由其他 Worker 领取（`DurableExecutionLeases`）；首个分段从清单中的输入重新开始，其余分段从上一个等待边界的存档恢复。普通 Agent 的 Steer 行按 `turnId` 读取，接管后的执行仍能取到 Pending 的行。`DurableSteerStore.TakePendingAsync` 在模型调用之前把取走的行记录为 Delivered 并写入 `step_index`，之后没有代码再读取 Delivered 的行。`AgentflowNodeExecution.ActivationIndex` 目前固定为 0。
- Distributed 中断：`DurableExecutionCoordinator.InterruptAsync` 在锁定执行行的事务中把执行写为 Interrupted、清除待回答请求并交还 Steer。处于 WaitingForHuman 的执行没有 Worker 在运行。
- Steer 受理：`ExecutionConnectionContext.SteerTurnAsync` 先检查 Turn 仍在运行，再交给 `SteerInbox.Offer` 识别同一个 `steerId`；`DurableSteerStore.OfferAsync` 先检查 Turn 终态，再查询同一个 `steerId`。Turn 的执行任务完成后，`InProcessTurnHost` 清除 `ActiveTurn`。
- 模式：普通 Agent 的模式选择保存在连接的 `_pendingModeChange` 中，活动 Turn 结束后应用，或作为下一个 Turn 的 `ExecutionRequest.RequestedMode` 由 `InProcessExecutionCoordinator` 应用。Distributed 的执行清单不保存 `RequestedMode`，`DurableExecutionCoordinator` 不应用它。`SetModeCommand` 只有 `agentId` 与 `mode`；连接应用新的执行设置后 `_target` 与 `_targetAgentflowSnapshot` 为空，受理第一个 Turn 时才写入。
- 节点输入的显示：节点输入中来自外部的文字与媒体消息由 `AgentflowNodeScopedAgent.ObserveInputsAsync` 交给 `AgentflowInputEvent`，`AgentflowTurnExecutor` 把它写给客户端。
- 即时发送：`stream = false` 时 `TurnPipeline` 只即时发送 `AgwMessageClassifier.IsControl` 认定的控制消息，其余消息在 Turn 结束时发送；`ResultOnlyMessageSink` 只放行 Result、控制消息与错误。
- 工作目录：`EngineKinds.RequiresWorkspace` 对 A2A 返回 false，普通 A2A Agent 在工作目录不存在时可以完成运行，也不会创建目录（`A2ARemoteAgentExecutionTests.RunTurn_WhetherWorkspaceExists_EmitsAssistantAndResult`）。Agentflow Turn 的根作用域没有 `EngineKind`，`InProcessExecutionCoordinator` 与 `DurableExecutionCoordinator` 在 Turn 开始时一律检查工作目录，InProcess 还会创建它。

客户端：

- `chat.tsx` 与 Mobile 的 `native-workspace-provider.tsx` 只保存一个 `pendingInteraction`，新的请求覆盖旧的。Mobile 的 composer 在执行期间整体禁用。
- `agentflow-node-run-state.ts` 中，带 `interactionId` 的 waiting 事件登记该请求，只有带回同一个 `interactionId` 的事件才移除它。它按 `/` 取 `nodePath` 的最后一段，再去掉 `{nodeId}.` 前缀得到正在执行的块成员。
- `ChatHttpClient` 把每次 Hub 调用的方法名与完整参数作为通信事件分发给订阅者；Desktop 扩展经 `execution-service.ts` 直接调用 `submitHumanResponse({ response })`。
- 普通 Agent 的模式选项在目标的命令建议中含有 `/mode_set` 时出现；Web、Desktop 在 `chat-input-toolbar.tsx`，Mobile 在 `chat-native` 的 `composer.tsx`（Plan mode）。
- `ExecutionSessionManager.handleSteerFailure` 收到 `SteerNoActiveTurn` 时，把这条输入作为普通 Queue 条目加入队列并发送。
- 输入框的 `/` 建议与“+”菜单中的 Skills、Tools 来自 `GET /api/agents/suggestions`，`getAgentSuggestionQueryParams` 只为 Agent 目标查询。
- `ChatHttpClient.fetchInputCapabilities` 按服务端地址、目标类型与目标 Id 缓存结果，请求不带 `agentflowRevision`；`getPermissionCapabilities` 带 `agentflowRevision`。Agentflow 编辑器的运行面板以指定的 `agentflowRevision` 运行（`agentflow-run-panel.tsx`）。
- `matchesHumanInteractionCall` 按 `streamingScopeId`、`nodePath` 与 `callId` 把待回答请求对应到工具调用，不读取执行实例的标识。
- 权限模式保存在 `chat.tsx` 的组件状态中，经执行设置与 `SetPermissionModeCommand` 发给服务端。

服务端交互规则：`InteractionRules.ValidateAndNormalize` 对用户输入回答只检查是否带 `ResponseData`；`InProcessInteractionSession.TrySubmitAsync` 校验后立即移除 pending，答案内容由工具或桥接在请求移除之后校验。

本设计没有兼容性要求，按最终状态设计。

## 设计目标

### 功能目标

1. 节点的每次执行是一个 Agent 执行实例，与普通运行共用执行核心：运行实例创建（含原生会话恢复与模式）、Step 循环、审批批次、Steer、交互策略、Result、会话保存。
2. Agentflow 只负责路由：为节点选择或创建执行实例，传入宿主提供的运行选项，等待它完成，把最终响应交给下游。等待期间的提问与 Steer 由实例自己处理。宿主提供的运行选项随实例保存，实例换到另一个 Worker 继续或从命名存档重建时仍然使用。
3. 节点的 SDK 会话、原生会话与模型历史都按完整节点路径保存与读取，同一个子流程被多处引用时各自独立。节点路径逐级编码后连接，节点 ID 中含有 `/` 时两个不同的位置也不会得到同一个键。
4. 提问工具在节点中与普通运行一致；Codex 接入 `request_user_input`，普通 Codex Agent 与 Codex 节点同时获得。是否提示模型使用提问工具按实例的有效配置判断。
5. A2A Agent 进入 `input-required` 时，执行实例尚未完成，在本轮内等待用户回复。这段逻辑在共用执行核心中，普通 A2A Agent 与 A2A 节点相同：Web、Desktop 与 Mobile 都可以在输入框中回复，内容类型与普通输入相同；回复继续原来的远端 Task；Turn 进入终态时回复还没有交给远端的 `reply`（没有回答，或已经回答而尚未发送），无论 Turn 当时处于什么状态，都立即对它的远端 Task 调用 `tasks/cancel`，之后的输入开始新的 Task。只有 `input-required` 触发提问，`auth-required` 不触发。实例不接受交互时，两种入口都结束本次执行，下一次输入继续同一个 Task。一条回复只交给远端一次：Distributed 中 Worker 在发送回复前后中断时，接管的 Worker 先核对远端 Task，远端已经提出的下一个问题不会收到上一条回复。
6. 用户可以在 Web、Desktop 与 Mobile 中为 Agentflow 里支持模式的 Agent 节点选择 plan 或 execute。选择命令带根 Agentflow 与 revision，在第一个 Turn 之前就可以保存；选择按节点保存，在该节点下一个新的执行实例开始时应用一次，节点引用的 Agent 已经更换时不应用；InProcess 与 Distributed、普通运行与节点都应用用户的选择。
7. ResultOnly 对每个执行实例按它自己的运行配置判断，包括能否交互、能否接收 Steer 与过程消息是否显示；实例隐藏的消息经 Output 节点转发、作为下游节点的输入显示时同样隐藏；流程自身的输出过滤单独判断。
8. Steer 发给指定的执行实例。受理时 InProcess 与 Distributed 都先识别同一个 `steerId` 的重发，再检查 Turn 与实例仍可接收；实例关闭与 Steer 提交并发时每条 Steer 只有一个终态。目标已结束而未送达的输入回到输入框并保留原目标节点。Distributed 中 Worker 接管后，每一次执行按节点路径与执行序号找回原来的 `executionId`，并核对这一次的输入与原来的相同：已经完成的实例直接使用保存的结果并保持已结束，尚未结束的实例继续接收已受理的 Steer，已经记录为送达的 Steer 重新加入模型输入。流程自己的模型输出（Magentic manager 的响应与 Output 节点的摘要）与流程请求的回答在重新运行时沿用，各节点收到的输入与原来相同。
9. 审批批次与单个请求的身份、来源校验、回答读取、恢复与轮数上限按执行实例区分。一个实例等待回答时，InProcess 与 Distributed 中其他分支都继续推进；它的问题一提出就可以回答，答完后该实例独立继续，不等待其他实例的问题，也不等待其他分支执行完。同一个节点在实例等待期间收到的新输入排在它之后，前一个结果先交给下游。Distributed 中流程只剩等待用户的请求时，无论最后进入等待的是哪个实例、是它的第几次提问，执行都以等待状态结束分段，不占用 Worker 的执行名额。
10. 节点交给下游的最终响应包含结构化 Result，条件分支按最终结果选择。
11. 客户端同时展示并分别回答多个待回答请求，问题卡片按执行实例对应到工具调用；执行实例状态带 `interactionIds` 开始与结束，`stream = false` 时同样即时发送；保密回答（答案与备注）在执行会话内统一遮蔽，不进入通信事件。Distributed 中页面重新载入或连接恢复之后，仍待回答的请求重新送达客户端，A2A 的回复请求也可以继续回答。
12. InProcess 中节点的运行实例与普通运行一样跨执行保留，外部进程与原生 session 继续使用；Distributed 中两者都按分段重建。
13. 外部引擎的用户记忆与附加目录说明按执行实例加入一次，流程中的每个外部 Agent 节点都能得到。
14. 权限模式按 Agent 节点选择：每个节点可以选择的模式与该 Agent 单独运行时相同，受理与创建运行实例时使用同一个 `Validate`；节点没有选择时使用 Turn 的权限模式。选择属于具体的流程、节点与 Agent，不会用于另一个流程；审批回答按提出请求的实例的权限模式处理；修改一个节点的权限不影响其他节点的运行实例、原生会话与已保存的工具授权。
15. 输入框的 `/` 建议与 Skills、Tools 菜单按输入的接收方提供：Turn 输入的接收节点，或 Steer 的目标实例。
16. 能力查询按实际运行的 Agentflow revision 计算，发布新的 revision 之后不使用旧的查询结果；运行期间 Steer 是否可用以执行实例的状态为准；节点尚未应用的模式选择按对话与流程读取。
17. Magentic 块的 manager 是流程自己的编排组件，由块配置的模型创建，不引用用户的 Agent；块的每个成员都是执行实例。开启计划审核时，用户在对话中批准计划或给出修改意见，流程按回答继续。
18. 工作目录的检查与创建由执行实例的引擎决定；只含 A2A 节点的流程不检查也不创建本地工作目录。
19. 从命名存档恢复时，存档中尚未结束的执行实例在新的 Turn 中重建，用户回答它的问题后流程继续。外部 Agent 节点在恢复之后的执行不读取存档位置之后写入原生会话的内容；Codex 节点保留存档位置之前的原生会话内容，`Agent.Extra` 配置了 thread 的 Agent 也是如此。
20. Distributed 不支持的引擎（Claude Code、Codex、Pi）在普通运行与节点中由同一处检查拒绝，错误相同。
21. 嵌套 Workflow 与协作块内部的流程请求按提出请求的节点识别，回答送回提出请求的端口：子流程中的 HumanGate 显示为流程关卡并按用户的选择继续，子流程中的 `CheckpointMarker` 记录命名存档，嵌套 Workflow 内部 Magentic 块的计划审核同样可以回答。

### 技术目标

- 同一份 Agent 定义、同一组操作，在普通运行、单个节点、协作块成员、嵌套节点中的输入接收方、恢复的会话、读到的模型历史、得到的用户记忆、可以选择的权限模式与模式、最终结果产生时机一致。
- 每条 Steer 恰好有一个终态，同一个 `steerId` 只受理一次。
- 用户隔离、`ConversationReadOnly` 检查、Distributed 领取权规则保持不变。
- 提问工具的回答只来自 `HumanResponseCommand`，`FullAccess` 不代替用户回答。
- 可观测：结构化日志带 `TurnId`、`ExecutionId`、`NodePath`、`SteerId`、`InteractionId`；`agw_steer_total` 增加 `runtime_type` 标签。
- 不修改 `docs/human/` 下的文档。

## 总体设计

```mermaid
flowchart TB
    subgraph flow["Agentflow Turn（路由）"]
        Executor["AgentflowTurnExecutor"]
        NodeExec["AgentExecutionNodeAgent<br/>（Agent 节点 executor）"]
        Gate["HumanGate / Checkpoint 等节点"]
    end
    subgraph core["共用执行核心"]
        Factory["AgentRuntimeFactory.CreateRuntimeAsync<br/>会话恢复 / 模式 / 能力组合"]
        Runner["AgentExecutionRunner<br/>Step 循环 / 审批批次 / Steer / A2A 等待回复 / Result / 会话保存"]
        Binding["AgentExecutionBindings<br/>交互策略 / Steer 集合"]
    end
    Turn["普通 Agent Turn"] --> Factory
    Turn --> Binding
    Turn --> Runner
    Executor --> NodeExec
    NodeExec -->|"选择或创建实例"| Factory
    NodeExec --> Binding
    NodeExec -->|"宿主运行选项、等待完成"| Runner
    Runner -->|"AgentExecutionResult：最终响应或等待"| NodeExec
    NodeExec -->|"最终响应交给下游 / 等待句柄 agw_execution_wait"| Executor
    Runner -->|"过程消息与 agent-execution-status"| Output["Turn 消息流"]
    Client["Web / Desktop / Mobile"] -->|"SteerCommand(executionId)"| Registry["AgentExecutionRegistry / execution_instance"]
    Registry --> Binding
    Client -->|"HumanResponseCommand"| Binding
    Client -->|"SetModeCommand(agentflowId, nodePath)"| Executor
```

### 变更清单

**数据库**

| 类型 | 对象 | 内容 |
| --- | --- | --- |
| 【新增】 | `execution_instance` | Distributed 中节点执行实例的执行序号、接收状态、开始时应用的模式、实例输入、实例存档与最终响应 |
| 【新增】 | `execution_flow_model_call` | Distributed 中流程自己的模型输出（Magentic manager 的响应与 Output 节点的摘要），接管后重新运行分段时沿用 |
| 【新增】 | `agentflow_node_mode_request` | 用户为节点选择、尚未应用的模式 |
| 【修改】 | `durable_execution.pending_interactions_json` 的内容 | 每个待回答请求带恢复单元 ID 与登记它的实例的权限模式；节点实例的请求在提问时写入；`reply` 请求在回复首次发送之前写入 `replyMessageId` |
| 【修改】 | `durable_execution.manifest_json` 的内容 | 新增 `requestedMode`；执行设置新增 `nodePermissionModes`（每一项带自己的权限版本）与 `permissionModeVersion` |
| 【修改】 | `durable_execution.checkpoint_json` 的内容 | MAF 的 checkpoint 中新增节点入口 executor 的队列与 `agw_execution_wait` 请求 |
| 【修改】 | 命名存档的内容 | 新增未结束执行实例的恢复点与各 Codex 节点原生 Turn 的数量；存档标记新增节点路径 |
| 【修改】 | 命名存档恢复时修改的行 | 删除受影响的 Claude Code、Pi、ACP 节点的 `project_conversation_binding` 行与 A2A 节点的 `agent_session_state` 行；受影响的 Codex 节点的绑定行改为指向分出的 thread |
| 【修改】 | `project_conversation_chat_history.history_scope` 的取值 | 节点的行改为节点历史范围 |
| 【修改】 | `execution_steer` | 新增列 `execution_id`、`segment_index`；索引 `(turn_id, status)` 改为 `(turn_id, status, execution_id)` |
| 【修改】 | `agentflow_block_member` | 【删除】列 `is_manager` |
| 【修改】 | MagenticBlock 节点选项（`MagenticBlockOptions`）的内容 | 新增 `managerModelProviderId`、`managerInstructions` |
| 【修改】 | `project_conversation_binding` | 新增列 `agentflow_node_id`，两个唯一索引加入该列；新增列 `provider_turns_json`，记录 Codex 节点开始过的原生 Turn |
| 【修改】 | `agent_session_state.agentflow_node_id` 的取值 | 改为节点会话键 |

**执行协议（Hub 命令与消息）**

| 类型 | 对象 | 内容 |
| --- | --- | --- |
| 【修改】 | `SteerCommand` | 新增 `executionId`；Agentflow Turn 必填，Agent Turn 必须为空 |
| 【修改】 | `SetModeCommand` | 新增 `nodePath`、`agentflowId`、`agentflowRevision`；Agentflow 目标必须带前两项，Agent 目标必须为空 |
| 【修改】 | `SetPermissionModeCommand` | 新增 `agentflowId`、`nodePath`、`agentId`；三项都带时设置该节点的权限模式，`permissionMode` 为空表示清除该节点的选择 |
| 【修改】 | `SettingCommand` 的执行设置 | 新增 `nodePermissionModes`，每一项为 `agentflowId`、`nodePath`、`agentId`、`permissionMode` |
| 【修改】 | `permission-status` | 新增 `activeNodePermissionModes`、`nextNodePermissionModes`，每一项带同样的四个字段 |
| 【修改】 | `mode-status` | 节点执行实例写出时带 `nodePath`；节点模式请求保存后写出带 `pending = true` 的状态 |
| 【修改】 | `steer-returned` | Agentflow 中带 `executionId` 与 `nodePath` |
| 【新增】 | `agent-execution-status` | 节点执行实例的状态：running、waiting、completed、failed，带 `executionId`、`nodeId`、`nodePath`、`nodeName`、`activationIndex`、`agentId`、`steerable`、`permissionMode`、`interactionIds`；属于控制消息，`stream = false` 时即时发送 |
| 【修改】 | `agentflow-node-status` | waiting 只用于 HumanGate（含嵌套 Workflow 内部的）与计划审核，写在收到请求的顶层节点上；Agent 实例的等待改由 `agent-execution-status` 报告 |
| 【新增】 | `interaction-request` 的计划审核请求 | Magentic 块开启计划审核时发出的流程关卡请求，选项为批准与修改，修改时带文字 |
| 【修改】 | `interaction-request` 的流程关卡请求 | 嵌套 Workflow 中的 HumanGate 也发出，`nodeId` 为顶层节点，`nodePath` 为关卡的节点路径 |
| 【修改】 | `agentflow-checkpoint` 与 Hub 方法 `GetAgentflowCheckpoints` | 存档标记新增 `nodePath`；嵌套 Workflow 中的标记也记录存档 |
| 【修改】 | `SubscribeTurnCommand` 的处理 | cursor 不为空时先补发仍待回答的 `interaction-request` 事件 |
| 【修改】 | 节点执行实例输出的消息 | 带 `executionId`、`nodeId`、`nodePath`、`nodeName` |
| 【修改】 | `interaction-request` 的 `questions` 载荷 | 问题新增可选 `id`、`allowOther`、`secret`；`options` 可以为空 |
| 【新增】 | `interaction-request` 的 `inputKind = "reply"` | A2A Agent（普通运行与节点）等待用户回复；回答携带完整的用户输入 |

**HTTP 接口**

| 类型 | 接口 | 内容 |
| --- | --- | --- |
| 【修改】 | `GET /api/agents/input-capabilities` | 新增查询参数 `agentflowRevision` 与 `projectId`；`type=1` 按该 revision 中各 Agent 的引擎计算；新增 `agentNodes` |
| 【新增】 | `GET /api/agents/agentflow-node-modes` | 读取一个对话中指定流程各节点尚未应用的模式选择 |
| 【修改】 | `GET /api/agents/permission-capabilities` | `type=1` 新增 `agentNodes`，列出每个 Agent 节点自己支持的权限模式 |
| 【修改】 | Agentflow 定义的读写接口（`AgentflowDefinitionDto`） | Magentic 块新增 `managerModelProviderId`、`managerInstructions`；【删除】块成员的 `isManager` |

**Server 代码**（未写程序集的位置均在 `Agw.Agents.Execution`）

| 类型 | 位置 | 内容 |
| --- | --- | --- |
| 【新增】 | `Agents/Turns/AgentExecutionRunner.cs`、`AgentExecution.cs`、`AgentExecutionResult.cs` | 共用执行核心、过程消息流与执行结果 |
| 【修改】 | `Agents/Turns/AgentTurnExecutor.cs` | 只保留 Turn 级职责，执行交给 `AgentExecutionRunner` |
| 【新增】 | `Agents/Turns/AgentExecutionBindings.cs` | 交互策略、交互绑定与 Steer 集合绑定，普通运行与节点共用；Distributed 中检查引擎是否受支持 |
| 【新增】 | `Agents/Turns/AgentExecutionHostOptions.cs` | 宿主选项中交给模型的部分（附加指令与工具声明）的保存与还原 |
| 【新增】 | `Agw.Agents/Definitions/Domain/Rules/AgentflowNodePathRules.cs` | 路径段的编码、节点路径的连接、节点会话键与节点历史范围的计算 |
| 【修改】 | `Runtimes/InProcess/InProcessExecutionCoordinator.cs` | 改用 `AgentExecutionBindings`；Agentflow 的出站过滤；响应提交按交互 ID 路由；节点模式请求；`RequestedMode` 经 `AgentExecutionInput` 交给执行核心；Agentflow Turn 不在根作用域检查与创建工作目录 |
| 【修改】 | `Runtimes/Durable/DurableExecutionCoordinator.cs` | 改用 `AgentExecutionBindings`；Agentflow 的出站过滤；终态提交关闭实例行；首个分段把清单的 `RequestedMode` 交给执行核心；Agentflow Turn 不在根作用域检查工作目录；`InterruptAsync` 在提交之前放弃等待回复的远端 Task |
| 【新增】 | `Runtimes/Durable/DurableUserReplyAbandonment.cs` | 执行进入终态之前，对每个回复尚未交给远端的 `reply`（含已经回答而尚未发送的）按请求来源创建 A2A 运行实例并放弃远端 Task；由中断与失败结果的提交调用 |
| 【修改】 | `Persistence/Durable/DurableExecutionMapper.cs` 与执行清单 | 清单保存 `RequestedMode` 与 `NodePermissionModes` |
| 【修改】 | `Runtimes/ExecutionSettings.cs` | 新增 `NodePermissionModes`（按根 Agentflow 与节点路径保存，带节点的 Agent 与这一项自己的权限版本）与 `PermissionModeVersion`；任何一次权限修改使 `PermissionVersion` 加一；计算节点权限版本 |
| 【修改】 | `Commands/Permission/SetPermissionModeCommand.cs` | 新增 `AgentflowId`、`NodePath`、`AgentId` |
| 【修改】 | `Turns/TurnAcceptanceService.cs` | Agentflow 目标的权限校验改为按节点校验 |
| 【修改】 | `Runtimes/InProcess/InProcessTurnHost.cs` | 保留最近结束的 Turn 的 `turnId` 与 Steer 接收方，到下一个 Turn 开始或 Host 释放为止 |
| 【修改】 | `Agents/Runtime/AgentRuntimeFactory.CreateRuntime.cs` | `CreateRuntimeAsync` 接受节点会话键；节点以节点历史范围与节点名初始化 `HistorySessionState`；按节点权限模式创建；创建运行实例之前按实例的引擎检查与创建工作目录 |
| 【修改】 | `Context/ExecutionScope.cs` | `TryBeginMemoryInjection` 按执行实例计数；`CreateNodeScope` 接受绑定结果、节点权限模式、节点权限版本与执行序号 |
| 【修改】 | `Agentflows/Runtime/AgentflowRuntime.cs` | InProcess 中按节点会话键保留节点的运行实例；命名存档恢复时释放原生会话写入过存档位置之后内容的节点的运行实例 |
| 【修改】 | `Agw.Agents/Definitions/Agents/ExecutionPermissionService.cs` | 【新增】`ValidateAgentflowAsync(agentflowId, snapshot, mode, nodePermissionModes)` 按节点校验；能力查询列出每个 Agent 节点支持的模式 |
| 【修改】 | `Agw.Agents/Definitions/Contracts/ExecutionPermissionCapabilities.cs` | 新增 `AgentNodes` |
| 【修改】 | `Agw.Agents.Contracts/Messages/AgwMessageTypes.cs`、`AgwMessageClassifier.cs` | 新增 `agent-execution-status` 类型并列为控制消息 |
| 【删除】 | `Agents/Runtime/AgentRuntimeFactory.CreateAiAgent.cs` 中的 `CreateAgentflowNodeAgentAsync` 与 `AgentflowNodeAgent` | 节点改用 `CreateRuntimeAsync` |
| 【修改】 | `Agents/Runtime/ExternalProviderSessionBindings.cs` | 读取、保存 provider session 时带 `agentflowNodeId` |
| 【修改】 | `Agents/Runtime/AgentRuntime.cs` | 新增 `AsksUserQuestions`（按有效配置计算） |
| 【修改】 | `Agents/Sessions/AgentSessionStateScope.cs` 的节点取值 | 使用节点会话键 |
| 【新增】 | `Agentflows/Context/AgentExecutionNodeAgent.cs` | Agent 节点 executor 使用的 `AIAgent`：路由到执行实例；显示节点输入时跳过带隐藏标记的消息 |
| 【删除】 | `Agentflows/Context/AgentflowNodeScopedAgent.cs` 中节点会话、待完成调用、Result 生成、工具状态持久化 | 由共用执行核心承担；节点输入组合与追踪移入 `AgentExecutionNodeAgent` |
| 【修改】 | `Agentflows/Context/AgentflowNodeScopedAgent.cs` 中嵌套 Workflow 与协作块的外层包装 | 转出内部 Workflow 的请求时，为函数调用写入请求来源（节点路径与内部端口） |
| 【修改】 | `Agentflows/Workflows/AgentflowWorkflowCompiler.cs` | 删除 `AgentflowAgentSessionScope.CreateStateScope` 与 `Initialize` 的旧取值；Agent 节点绑定 `AgentExecutionNodeAgent`；agent host 不发出 Agent 更新事件；Distributed 中启用摘要的 Output 节点先保存摘要再转发，重新运行时沿用已保存的摘要 |
| 【修改】 | `Agentflows/Workflows/Builders/AgentflowBlockBuildSupport.cs` | 块成员绑定 `AgentExecutionNodeAgent` |
| 【修改】 | `Agentflows/Workflows/Builders/MagenticBlockBuilder.cs`、`AgentflowBlockBuildContext.cs` | manager 由块选项的模型创建；全部成员作为参与成员；Distributed 中 manager 的模型调用经 `RecordedModelCallChatClient` |
| 【新增】 | `Agentflows/Workflows/Builders/RecordedModelCallChatClient.cs` | 保存流程自己的每一次模型响应；重新运行分段时按次序沿用已保存的响应 |
| 【新增】 | `Persistence/Durable/DurableFlowModelCallStore.cs` | `execution_flow_model_call` 的读取与写入，manager 的响应与 Output 的摘要共用 |
| 【新增】 | `Agw.Data/Entities/Executions/DurableExecutionFlowModelCallRecord.cs` 与配置 | `execution_flow_model_call` 实体 |
| 【修改】 | `Agw.Agents/Definitions/Domain/ValueObjects/AgentflowDefinition.cs` | `MagenticBlockOptions` 新增 `ManagerModelProviderId`、`ManagerInstructions` |
| 【修改】 | `Agw.Agents/Definitions/Contracts/AgentflowDefinitionDto.cs`、`Agents/AgentflowDefinitionMapper.cs`、`Agents/AgentflowAppService.cs` | Magentic 块读写 manager 的模型与指令；【删除】成员的 `IsManager` |
| 【修改】 | `Agw.Agents/Definitions/Domain/Behaviors/AgentflowBehavior.cs` | `block-manager-invalid` 改为检查 Magentic 块配置了 manager 模型 |
| 【修改】 | `Agw.Agents/Definitions/Domain/Services/AgentflowDefinitionDomainService.cs` | manager 模型与 Output 的摘要模型一起做可见性校验 |
| 【修改】 | `Agw.Data/Entities/Agentflows/AgentflowBlockMember.cs` 与配置 | 【删除】`IsManager` |
| 【新增】 | `Agentflows/Context/AgentExecutionRegistry.cs` | 本 Turn 执行实例的登记、等待与结束通知；InProcess 中各节点路径的执行次数与实例存档 |
| 【新增】 | `Agents/Turns/AgentUserReply.cs` | `reply` 请求的创建与回答读取，由共用执行核心使用 |
| 【修改】 | `Agentflows/Runtime/AgentflowRuntimeFactory.cs` | 节点不再预先创建 Agent；向编译器传递节点的 Agent 引用与执行参数；权限校验改为按节点校验；为 Magentic 块解析 manager 模型；把各级子流程的 HumanGate、`CheckpointMarker` 与 Magentic 块按节点路径并入 `AgentflowWorkflowMetadata` |
| 【修改】 | `Agentflows/Turns/AgentflowTurnExecutor.cs` | 合并执行实例消息；`agentflow-node-status` 的 waiting 只用于 HumanGate 与计划审核；Output 转发时丢弃带隐藏标记的消息；识别 `agw_execution_wait` 请求并在实例结束时回应；按请求来源识别嵌套 Workflow 与块内部的 HumanGate、计划审核与存档请求，登记、发布后以 `FunctionResultContent` 回应 |
| 【新增】 | `Agentflows/Workflows/AgentNodeInboxExecutor.cs` | 节点入口 executor：同一个节点同一时刻只把一批输入交给 agent host，其余排队 |
| 【修改】 | `Agentflows/Workflows/AgentflowWorkflowCompiler.cs` 的节点绑定 | 指向 Agent 节点、嵌套 Workflow 节点与协作块节点的边改为指向入口 executor；输出 executor 向入口 executor 发送完成通知 |
| 【修改】 | `Agentflows/Checkpoints/` 中记录与恢复命名存档的代码 | 记录时保存未结束执行实例的恢复点与各 Codex 节点原生 Turn 的数量；存档标记带节点路径，等待中的存档请求与恢复时直接回应的标记按节点路径对应；恢复时在新的 Turn 中重建未结束的实例，找出原生会话写入过存档位置之后内容的外部 Agent 节点，并为其中的 Codex 节点分出新的 thread |
| 【修改】 | `Agw.Infrastructure/Agents/AgentflowCheckpointPersistence.cs` | 恢复的事务中删除受影响的 Claude Code、Pi、ACP 节点的 provider session 绑定与 A2A 节点会话，更新 Codex 节点的绑定 |
| 【新增】 | `Agents/ExternalAgents/Codex/CodexThreadFork.cs` | 启动 `CodexAppServerClient`，以 `ThreadForkAsync` 在指定的原生 Turn 之前分出新的 thread |
| 【修改】 | `Agents/ExternalAgents/Codex/CodexProviderSessionTrackingAgent.cs` | 节点的执行实例开始原生 Turn 时，把 `turnId` 与 `executionId` 追加到绑定行的 `provider_turns_json` |
| 【修改】 | `Agentflows/Messaging/AgentflowMessageMapper.cs` | 按调用 ID 识别 `agw_execution_wait` 请求并读出 `executionId`；按请求来源把计划审核与嵌套 Workflow 中 HumanGate 的请求映射为流程关卡请求，把计划审核的回答转为 `MagenticPlanReviewResponse` |
| 【修改】 | `Agentflows/Messaging/AgentflowNodeStatusSnapshot.cs` | 快照同时返回执行实例状态 |
| 【修改】 | `Agentflows/Messaging/AgentflowMessageTransforms.cs` | `ApplyInstructions` 合并节点提问说明 |
| 【修改】 | `HumanInteraction/Application/InteractionIdentity.cs` | 新增 `ExecutionId`；`ForBatch` 与 `ForProviderRequest` 包含它 |
| 【修改】 | `HumanInteraction/Application/InteractionRequestRegistry.cs`、`IInteractionRequestRegistry` | 键加入 `ExecutionId`；`Find` 增加 `executionId` 参数 |
| 【修改】 | `HumanInteraction/Infrastructure/Maf/MafApprovalAdapter.cs` | `CreateRequest` 增加 `executionId` 参数 |
| 【修改】 | `HumanInteraction/Application/PendingInteractionSet.cs`、`HumanInteraction/InProcess/InMemoryPendingInteractionSet.cs` 与 Durable 实现 | 轮数按 `ExecutionId` 计数；快照按实例保存轮数；每个条目保存登记它的实例的权限模式，回答按它规范化 |
| 【修改】 | `HumanInteraction/InProcess/InProcessInteractionSession.cs` | 回答按请求来源的 `ExecutionId` 使用该实例的权限状态 |
| 【修改】 | `HumanInteraction/Application/InteractionRules.cs` | 按 `inputKind` 校验 `questions` 与 `reply` 的回答内容；计划审核选择修改时文字必填 |
| 【修改】 | `Agw.Agents.Contracts` 的 `InteractionSource` | 新增 `ExecutionId` |
| 【修改】 | `HumanInteraction/HumanInteractionContextAccessor.cs` | `Source` 从实例作用域填写 `ExecutionId` |
| 【修改】 | `Steering/SteerMessages.cs` | 节点实例中送达的 user 消息带实例来源 |
| 【修改】 | `Steering/DurableSteerInbox.cs` | 构造参数增加 `executionId`；`TakePendingOrCloseAsync` 关闭实例行；重新执行分段时把本分段已送达的输入重新加入 |
| 【修改】 | `Persistence/Durable/DurableSteerStore.cs` | 受理 Agentflow 的 Steer 时在实例行锁内检查；按 `execution_id` 取走；取走时写入 `segment_index`；读取本分段已送达的行 |
| 【新增】 | `Persistence/Durable/DurableExecutionInstanceStore.cs` | `execution_instance` 按节点会话键与执行序号开启或找回，找回时核对实例输入，保存实例存档与最终响应，关闭与行锁 |
| 【修改】 | `Persistence/Durable/DurableExecutionStore.cs` | 回答按恢复单元判断是否进入 Resuming；非终态的执行都接受仍在等待的请求的回答；回答按请求上记录的权限模式规范化；节点实例提问时写入待回答请求；回复首次发送之前在 `reply` 请求上写入 `replyMessageId` |
| 【修改】 | `HumanInteraction/Durable/Contracts` 的持久交互快照 | 待回答请求带 `ResumeUnitId` 与 `PermissionMode` |
| 【修改】 | `Runtimes/Durable/DurableExecutionCoordinator.cs` 的续租与提交 | 续租时读取新答齐的恢复单元并交给运行中的分段；分段结束的提交不再发布请求 |
| 【修改】 | `HumanInteraction/Application/ResolvedHumanInteractionChannel.cs` | 读取回答时同时匹配 `ExecutionId` |
| 【修改】 | `Agentflows/Turns/AgentflowTurnExecutor.cs` 的分段结束条件 | Distributed 分段在只剩等待用户的请求、没有正在执行的实例、没有已答齐的恢复单元时才结束；每个 Superstep 完成与每次实例进入等待之后都检查；运行中继续已答齐的实例；重新运行时沿用上一个 Worker 登记的流程请求与回答 |
| 【新增】 | `Agw.Data/Entities/Agents/AgentflowNodeModeRequest.cs` 与配置、`Agents/Sessions/AgentflowNodeModeRequestStore.cs` | 节点模式请求的保存与一次性读取 |
| 【修改】 | `Commands/Steer/SteerCommand.cs` | 新增 `ExecutionId` |
| 【修改】 | `Commands/Mode/SetModeCommand.cs` | 新增 `NodePath`、`AgentflowId`、`AgentflowRevision` |
| 【修改】 | `Inbound/Connections/ExecutionConnectionContext.cs` | `SteerTurnAsync` 按 `executionId` 找到实例；`SetModeAsync` 按命令中的 Agentflow 与 revision 校验节点后保存模式请求；`SetPermissionModeAsync` 接受 `nodePath` |
| 【修改】 | `Runtimes/Durable/DurableExecutionAttachment.cs` | `SteerAsync` 传递 `executionId`；`AttachAsync` 在 cursor 不为空时先补发仍待回答的 `interaction-request` 事件 |
| 【修改】 | `Runtimes/InProcess/ActiveTurn.cs` | Steer 接收方改为 `ITurnSteerReceiver` |
| 【新增】 | `Steering/ITurnSteerReceiver.cs` | `FindAccepted(steerId)` 与 `Offer(steerId, executionId, input)`；`SteerInbox` 与 `AgentExecutionRegistry` 实现 |
| 【新增】 | `Agents/ExternalAgents/Codex/CodexRequestUserInputBridge.cs` | Codex `request_user_input` 桥接 |
| 【修改】 | `Agents/Runtime/AgentRuntimeFactory.CreateExternalAgents.cs` | Codex 装配桥接 |
| 【修改】 | `Agents/ExternalAgents/Codex/CodexAgentRuntimeOptionsMapper.cs` | thread 配置打开 `default_mode_request_user_input`，并输出有效值 |
| 【修改】 | `Agents/ExternalAgents/Pi/PiExtensionUiBridge.cs` | 绑定时捕获来源，写入请求 `Source` |
| 【修改】 | `Agents/ExternalAgents/A2A/A2ARemoteAgentSession.cs` | 实现 `IUserReplyAwaitingSession`；保存等待回复记录（`reply` 所属的 `executionId`、调用 ID、提问时远端状态的标识与回复的 `MessageId`），回复交给远端之后清除 |
| 【新增】 | `Agents/Contracts/IUserReplyAwaitingSession.cs` | SDK 会话报告“远端正在等待用户回复”，并读写等待回复记录 |
| 【新增】 | `Agents/Contracts/IUserReplyAwaitingAgent.cs` | 放弃远端正在等待回复的 Task（`AbandonUserReplyAsync`）；发送结果未知时核对远端是否已经收到回复（`ReconcileUserReplyAsync`） |
| 【修改】 | `Agents/ExternalAgents/A2A/A2ARemoteAgent.cs` | 实现 `IUserReplyAwaitingAgent`；回复使用等待回复记录中的 `MessageId`；远端已经收到回复时不再发送，以读到的 Task 作为这个 Step 的响应 |
| 【修改】 | `Agw.Agents/Definitions/Contracts/ExecutionInputCapabilities.cs` | 【删除】`ForAgentflow()`；【新增】`ForAgentflow(engines, provider)`；新增 `AgentNodes` |
| 【修改】 | `Agw.Agents/Definitions/Agents/ExecutionInputService.cs` | Agentflow 按指定 revision 的节点引擎计算；列出 Agent 节点及其模式支持与是否接收 Turn 输入 |
| 【修改】 | `Agw.Agents/Definitions/Controllers/ExecutionInputController.cs` | 新增查询参数 `agentflowRevision`、`projectId` |
| 【新增】 | `Agw.Agents/Definitions/Controllers/AgentflowNodeModesController.cs`、`Agw.Agents/Definitions/Agents/AgentflowNodeModeService.cs` | 读取一个对话中指定流程尚未应用的节点模式选择；校验节点模式命令中的节点 |
| 【修改】 | `Agw.Projects` 的 provider session 接口与实现 | 读写绑定时带 `agentflowNodeId`；追加、读取与改写 `provider_turns_json`；把绑定改为指定的 provider session |
| 【新增】 | `Agw.Data/Entities/Executions/DurableExecutionInstanceRecord.cs` 与配置 | `execution_instance` 实体 |
| 【修改】 | `Agw.Data/Entities/Executions/DurableExecutionSteerRecord.cs` 与配置 | 新增 `ExecutionId` 与索引 |
| 【修改】 | `Agw.Data/Entities/Projects/ProjectConversationBinding.cs` 与配置 | 新增 `AgentflowNodeId` 与索引；新增 `ProviderTurnsJson` |
| 【修改】 | `tests/Agw.Architecture.Tests/BackendArchitectureTests.cs` | `EntityOwners` 登记 `DurableExecutionInstanceRecord`、`DurableExecutionFlowModelCallRecord` 与 `AgentflowNodeModeRequest` |
| 【修改】 | 对话清空与删除的协调代码（`Agw.Infrastructure`） | 一并删除 `agentflow_node_mode_request` 的行 |

**客户端代码**（`src/clients/packages` 与 `src/clients/mobile`，Desktop 通过 `@agw/chat` 使用同一实现）

| 类型 | 位置 | 内容 |
| --- | --- | --- |
| 【修改】 | `execution-types/src/chat-events.ts`、`protocol.ts`、`permissions.ts` | `SteerCommand.executionId`、`SetModeCommand` 的 `nodePath`、`agentflowId`、`agentflowRevision`、`SetPermissionModeCommand.nodePath`、执行设置的 `nodePermissionModes`、`permission-status` 的节点字段、`mode-status.nodePath`、`agent-execution-status`、`reply`、`questions` 新字段、存档标记的 `nodePath` |
| 【修改】 | `execution-core/src/protocol.ts`、`execution-status.ts` | 解析执行实例状态与快照 |
| 【修改】 | `chat-core/src/human-interaction.ts` | `reply` 请求与回答；`questions` 新字段；`matchesHumanInteractionCall` 同时匹配 `executionId` |
| 【修改】 | `chat-core/src/agentflow-node-run-state.ts` | 保存执行实例状态；顶层节点的等待来自 HumanGate、计划审核或其下任一实例；取出路径段后先还原编码再识别块成员 |
| 【修改】 | `chat-core/src/conversation-render-model.ts` | `pendingInteractions` 列表，每个请求独立放置 |
| 【修改】 | `chat-runtime/src/execution-session.ts`、`execution-session-manager.ts`、`conversation-controller.ts` | Steer 带 `executionId`；Agentflow 中被拒绝或退回的 Steer 回到输入框；`reply` 提交；节点模式；节点权限模式；按已登记请求遮蔽保密回答；重新订阅后由补发的请求重建待回答请求，按 `interactionId` 去重 |
| 【修改】 | `chat-runtime/src/chat-http-client.ts` | `fetchInputCapabilities` 带 `agentflowRevision` 与 `projectId`，缓存键使用响应中的 revision 与 `projectId`，省略 revision 的请求不读取缓存；新增 `getAgentflowNodeModes`，不缓存 |
| 【修改】 | `chat-core/src/suggestions.ts` | `getAgentSuggestionQueryParams` 按输入的接收方给出查询参数 |
| 【修改】 | `chat/src/ui-web/components/message/chat.tsx` | 待回答请求列表；Steer 目标；回复模式（Agent 目标与 Agentflow 目标）；节点模式；节点权限模式；按接收方查询建议；能力查询带 revision |
| 【修改】 | `chat/src/ui-web/components/message/user-input.tsx`、`chat-input.tsx`、`composer-submit.ts`、`chat-input-toolbar.tsx` | 目标实例选择、回复模式、节点模式菜单、按节点分组的建议、节点权限菜单 |
| 【修改】 | `chat/src/ui-web/components/message/chat-input-queue.tsx` | Steering 列表显示目标实例 |
| 【修改】 | `chat/src/ui-web/components/message/human-interaction-panel.tsx`、`human-interaction-questions.tsx`、`human-interaction-questions-state.ts` | 新字段、多个请求、保密输入 |
| 【修改】 | `chat-native/src/native-workspace-provider.tsx`、`conversation-history.tsx`、`composer.tsx` | 待回答请求列表、`questions` 新字段、执行期间的回复模式、节点模式、按接收方查询建议、节点权限菜单 |
| 【修改】 | `agents/src/ui-web/pages/agentflows/components/agentflow-document.ts`、`agentflow-inspector.tsx`、`agentflow-node-card.tsx` | Magentic 块的 manager 改为块上的模型与指令配置；成员不再有 manager 标记 |
| 【修改】 | `test-harness/src/execution-hub.ts` | 新字段 |

**文档**

| 类型 | 位置 | 内容 |
| --- | --- | --- |
| 【修改】 | `src/server/Agw.Agents.Execution/README.md` | Agentflow Runtime 协作边界、Steer、外部 Agent 输入桥接、执行实例与执行序号、等待期间其他分支继续推进、节点模式、节点运行实例的保留、节点历史范围、节点权限模式、Magentic manager、A2A 等待回复与回复的核对、嵌套 Workflow 与块内部的流程请求、命名存档恢复时外部 Agent 的原生会话 |
| 【修改】 | `src/server/Agw.Agents.Execution/HumanInteraction/README.md`、`HumanInteraction/Infrastructure/Maf/README.md` | 节点使用普通运行的审批批次；交互身份与登记表按实例区分；按实例计数；Codex 桥接；A2A `reply` |
| 【修改】 | `docs/ws-flow.md` | `SteerCommand.executionId`、`SetModeCommand` 与 `SetPermissionModeCommand` 的新字段、执行设置的 `nodePermissionModes`、`agent-execution-status`、`reply`、permission-capabilities 的 `agentNodes`、重新订阅时补发待回答的请求、嵌套 Workflow 中的流程关卡请求与存档标记的 `nodePath` |
| 【修改】 | `src/server/Agw.Tools/README.md`、`README.zh-CN.md` | Agentflow 中权限模式按节点选择 |

## 数据库设计

**【新增】表 `execution_instance`**（实体 `DurableExecutionInstanceRecord`，所有者 Agents 模块；只有 Distributed 使用）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `uuid`，主键 | `executionId` |
| `turn_id` | `uuid` | 所属 durable Turn |
| `agentflow_node_id` | `varchar(512)` | 节点会话键，与 `agent_session_state.agentflow_node_id` 同名同值 |
| `node_path` | `text` | 节点路径 |
| `activation_index` | `integer` | 执行序号 |
| `segment_index` | `integer` | 这一次执行开始时所在的分段 |
| `status` | `smallint` | `Open`、`Closed` |
| `steerable` | `boolean` | 实例是否绑定了 Steer 集合 |
| `requested_mode` | `varchar(32)`，可空 | 实例开始时从节点模式请求取得并应用的模式；没有请求时为空 |
| `input_json` | `text` | 这一次执行的实例输入：节点输入消息，以及宿主选项中交给模型的部分（附加指令与工具声明）。接管后核对输入与从实例存档继续（详细设计 2.5）、命名存档的恢复点（详细设计 2.7）都使用它 |
| `checkpoint_json` | `text`，可空 | 实例存档：实例最近一次进入等待时保存，内容与 Agent Turn 存档相同 |
| `result_json` | `text`，可空 | 实例完成时的 `FinalResponse`；接管后重新运行分段时直接使用 |
| `create_by`、`create_time`、`update_by`、`update_time` | 审计列 | 由现有拦截器写入，继承执行根的所有者 |

索引：唯一索引 `(turn_id, agentflow_node_id, activation_index)`。一个 Turn 中同一个节点路径的每一次执行对应一行；同一个节点路径上最多有一行 Open。`input_json`、`checkpoint_json` 与 `result_json` 使用 `durable_execution` 中存档与待回答请求的现有保护方式保存。

**【新增】表 `execution_flow_model_call`**（实体 `DurableExecutionFlowModelCallRecord`，所有者 Agents 模块；只有 Distributed 使用）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `turn_id` | `uuid` | 所属 durable Turn |
| `agentflow_node_id` | `varchar(512)` | 发出调用的流程节点的节点会话键：Magentic 块，或启用摘要的 Output 节点（根 Agentflow Id 与该节点的节点路径的散列，计算方式与 Agent 节点相同） |
| `segment_index` | `integer` | 调用发生时所在的分段 |
| `call_index` | `integer` | 这个节点在该分段的一次运行中的第几次模型调用，从 0 开始 |
| `response_json` | `text` | 保存的输出，含消息 ID：manager 的模型响应，或 Output 节点生成的 Result 消息 |
| `create_by`、`create_time`、`update_by`、`update_time` | 审计列 | 由现有拦截器写入，继承执行根的所有者 |

主键：`(turn_id, agentflow_node_id, segment_index, call_index)`。`response_json` 使用与 `execution_instance` 相同的保护方式保存（详细设计 2.5）。

**【修改】表 `execution_steer`**（实体 `DurableExecutionSteerRecord`）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| 现有列 | 现有 | 不变；`step_index` 的含义明确为这条输入加入模型输入时所在的 Step |
| 【新增】`execution_id` | `uuid`，可空 | Agentflow Turn 中目标执行实例；Agent Turn 为空 |
| 【新增】`segment_index` | `integer`，可空 | 记录为 Delivered 时所在的分段；Pending 时为空 |

索引：【修改】`(turn_id, status)` 改为 `(turn_id, status, execution_id)`。

**【修改】表 `project_conversation_binding`**（实体 `ProjectConversationBinding`，所有者 Projects 模块）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| 现有列 | 现有 | 不变 |
| 【新增】`agentflow_node_id` | `varchar(512)`，非空，默认空字符串 | 节点会话键；普通运行为空字符串 |
| 【新增】`provider_turns_json` | `text`，可空 | Codex 节点在这个绑定上开始过的原生 Turn，按开始的顺序排列，每一项为 `turnId` 与开始它的执行实例的 `executionId`。其他引擎的行与普通运行的行为空（详细设计 2.7） |

索引：【修改】`ux_project_conversation_binding_session` 与 `ux_project_conversation_binding_active` 都加入 `agentflow_node_id`。

**【修改】`agent_session_state.agentflow_node_id` 的取值**：节点会话改用节点会话键（97 个字符，在现有 512 的长度上限内）。列与索引不变。

**【新增】表 `agentflow_node_mode_request`**（实体 `AgentflowNodeModeRequest`，所有者 Agents 模块）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `project_conversation_id` | `uuid` | 对话 |
| `agentflow_node_id` | `varchar(512)` | 节点会话键 |
| `agentflow_id` | `uuid` | 根 Agentflow，供读取接口按流程筛选 |
| `node_path` | `text` | 节点路径，供读取接口返回 |
| `agent_id` | `uuid` | 保存选择时节点引用的 Agent；应用时与节点当前引用的 Agent 核对 |
| `mode` | `varchar(32)` | `plan` 或 `execute` |
| `create_by`、`create_time`、`update_by`、`update_time` | 审计列 | 由现有拦截器写入 |

主键：`(project_conversation_id, agentflow_node_id)`。同一节点再次选择时覆盖原值；该节点下一个新的执行实例开始时读取后删除。

**【修改】表 `agentflow_block_member`**（实体 `AgentflowBlockMember`）：【删除】列 `is_manager`。Magentic 块的 manager 改由块的选项配置（详细设计 2.2）。

**【修改】MagenticBlock 节点选项的内容**（`MagenticBlockOptions`，随节点现有的选项 JSON 保存）：【新增】`managerModelProviderId`（必填，引用模型配置）与 `managerInstructions`（可空）。

**【修改】`durable_execution.pending_interactions_json` 的内容**：每个待回答请求增加 `resumeUnitId` 与 `permissionMode`。审批批次中的请求取批次 ID（包含 `ExecutionId`），单独的请求取自己的交互 ID；`permissionMode` 是登记这个请求的实例使用的权限模式，回答按它规范化（详细设计 1.5）。节点实例的请求在提问时写入，不等到分段结束（详细设计 2.5）。`reply` 请求另有 `replyMessageId`（可空）：回复首次发给远端之前写入的 A2A `MessageId`，接管的 Worker 据此判断回复是否可能已经发出（详细设计第 4 节）。列不变，内容随现有加密方式保存。

**【修改】`durable_execution.manifest_json` 的内容**：清单增加 `requestedMode`（可空），保存受理 Agent Turn 时用户选择的模式；清单中的执行设置增加 `nodePermissionModes`（每一项为 `agentflowId`、`nodePath`、`agentId`、`permissionMode` 与这一项的 `permissionVersion`，Agent 目标为空）与 `permissionModeVersion`（详细设计 1.5）。列不变。

**【修改】`durable_execution.checkpoint_json` 的内容**：MAF 的 checkpoint 内容中新增每个节点入口 executor 的状态与输入队列（详细设计 2.6），以及未回应的 `agw_execution_wait` 请求。`DurableAgentflowCheckpoint` 的结构与列不变。

**【修改】命名存档的内容**（`CheckpointMarker` 记录的存档，使用现有的存档存储）：

- 【新增】未结束执行实例的恢复点列表，每一项为节点路径、执行序号、原 `executionId`、节点历史范围与历史边界、实例输入，以及实例存档或最终响应（有时）（详细设计 2.7）。
- 【新增】各 Codex 节点原生 Turn 的数量，每一项为节点会话键与记录存档时该节点绑定行中 `provider_turns_json` 的项数（详细设计 2.7）。
- 【修改】存档标记新增 `nodePath`。嵌套 Workflow 中的标记，`nodeId` 为包含它的顶层节点，`nodePath` 为标记的节点路径；顶层标记的 `nodePath` 等于 `nodeId`（详细设计 2.8）。

内容随存档的现有保护方式保存。

**【修改】命名存档恢复时修改的行**：恢复的事务在删除边界之后的历史行与存档之外，处理原生会话写入过存档位置之后内容的外部 Agent 节点的行（详细设计 2.7）：

- 【新增】删除 Claude Code、Pi、ACP 节点在 `project_conversation_binding` 中的行，以及 A2A 节点在 `agent_session_state` 中的行。
- 【新增】Codex 节点在 `project_conversation_binding` 中的行不删除：provider session 改为分出的新 thread，`provider_turns_json` 移除被排除的项。

**【修改】`project_conversation_chat_history.history_scope` 的取值**：节点执行实例写入的行使用节点历史范围（112 个字符，在现有 256 的长度上限内），保留 `agentflow:` 前缀与 `:node:` 分隔符，两者之间是根 Agentflow Id。列与索引不变。

配套：

- 没有外键，列名使用 `snake_case`。
- `Agw.Migrations.Sqlite` 与 `Agw.Migrations.Postgres` 各需一份 migration，按仓库规则在被要求时生成。
- `EntityOwners` 登记 `DurableExecutionInstanceRecord`、`DurableExecutionFlowModelCallRecord` 与 `AgentflowNodeModeRequest`；访问代码变化时同步更新 `RawPersistenceInventoryTests`。
- 对话清空时现有逻辑删除 `project_conversation_binding` 与 `agent_session_state` 的全部行，节点的行一并删除；【修改】同一事务中删除该对话的 `agentflow_node_mode_request` 行，对话删除时同样处理。Durable 的 Queued、Running、WaitingForHuman 状态阻止清空，`execution_instance` 与 `execution_flow_model_call` 随执行记录的清理策略一起清理。

## 详细设计

### 1 【修改】共用执行核心

#### 1.1 【新增】`AgentExecutionRunner`

从 `AgentTurnExecutor` 抽出 Step 循环、审批批次、Steer、Tool 状态持久化、Result 生成与 SDK 会话保存，普通运行与节点执行实例都调用它。

```csharp
internal sealed class AgentExecutionRunner
{
    // 开始一个执行实例；scope 为该实例的作用域，history 由外层 Turn 拥有。
    // Starts one execution instance; scope is the instance scope and history is owned by the outer turn.
    internal AgentExecution Start(
        ExecutionScope scope,
        AgentRuntime runtime,
        AgentExecutionInput input,
        CancellationToken cancellationToken);
}

internal sealed record AgentExecutionInput(
    IReadOnlyList<ChatMessage> RequestMessages,
    IReadOnlyList<DurableResolvedInteraction>? ResolvedInteractions,
    // 宿主提供的运行选项，例如 Handoff 的交接工具与指令；普通运行为空。
    // Run options provided by the host, such as Handoff tools and instructions; null for an ordinary run.
    AgentRunOptions? HostOptions,
    // 用户选择、在本实例第一个 Step 之前应用的模式；没有选择时为空。
    // The mode the user selected, applied before this instance's first Step; null without a selection.
    string? RequestedMode,
    AgwUserInput ResultInput);

internal sealed class AgentExecution
{
    // 给客户端的过程消息：文字、工具调用、Steer 送达、Result、状态。
    // Process messages for the client: text, tool calls, Steer deliveries, Result, statuses.
    public IAsyncEnumerable<AgwMessage> Messages { get; }

    // 消息流结束后完成。
    // Completes after the message stream ends.
    public Task<AgentExecutionResult> Result { get; }
}

internal sealed record AgentExecutionResult(
    AgentExecutionStatus Status,                           // Completed 或 WaitingForHuman
    IReadOnlyList<ChatMessage> FinalResponse,              // 最后一个 Step 的响应与本次的 Result
    IReadOnlyList<InteractionRequest> PendingInteractions); // 等待时这一批待回答的请求
```

- 每个 Step 的运行选项为 `ExecutionRunOptions.With(input.HostOptions, scope.Context)`，宿主选项（Handoff 的 `handoff_to_*` 工具与交接指令）在每个 Step 都传给 Agent。
- 【新增】宿主选项随实例输入保存。实例从实例存档继续或由 Turn 重新执行时（2.5、2.7），agent host 要到实例结束后才会再次调用节点，`HostOptions` 由保存的内容还原：
  - `AgentExecutionHostOptions` 保存宿主选项中交给模型的部分：附加指令与工具声明（名称、描述、参数的 JSON schema）。还原时工具是只有声明的函数，模型调用它们时函数调用留在最终响应里，由 agent host 在实例结束后处理，与原来的交接工具相同。
  - Distributed 中它与节点输入消息一起写入 `execution_instance.input_json`。宿主选项中有不能这样保存的工具（可以调用的函数）时，开启实例行的写入抛出 `AgwException(AgentExecutionFailed)`，按节点失败处理。
  - InProcess 中实例输入留在内存，保留原来的选项对象。
  - 普通运行没有宿主选项。
- 【修改】`RequestedMode` 不为空时，执行核心在第一个 Step 之前调用 `IAgentRuntimeFactory.SetModeAsync`，模式随会话保存。普通运行传入 Turn 的 `RequestedMode`：InProcess 使用 `ExecutionRequest.RequestedMode`，Distributed 的首个分段使用清单中的值，接管后重新执行首个分段时再次应用同一个值。节点传入的值见 6.7。从实例存档继续的实例为空。
- `FinalResponse` 是最后一个 Step 的响应消息（与现有 `finalResponseMessages` 相同，Result 摘要也使用它），后面追加执行核心为这次执行生成的 Result 消息。Result 消息与写给客户端的那条相同：`role = assistant`、`author = $agw-server`、`additionalProperties.type = result`，结构化 Result 另带 `resultFormat = json`。条件分支的 `result` 规则因此能读到结构化 Result。一次 Steer 把先前的回答从 A 更正为 B 时，最终响应与 Result 都只对应 B。
- `Status = WaitingForHuman` 只在 Distributed 中出现：`PendingInteractions` 是这一批已经登记的请求，实例的状态保存为实例存档（2.5）。普通 Agent Turn 据此结束分段，节点据此返回等待句柄（2.4）。
- 【新增】A2A 等待用户回复由执行核心处理（第 4 节）：一个 Step 结束后远端正在等待回复、实例又接受交互时，执行核心登记 `reply` 请求并等待，回答作为下一个 Step 的输入。普通运行与节点使用同一段逻辑。
- `AgentTurnExecutor` 只保留 Turn 级职责：建立历史作用域（`TurnHistory.RunAsync`）、按 handoff 组成 Turn 输入、输出 `Messages`、刷新历史、按 `Result` 报告 Turn 结局。
- 只在 Turn 作用域刷新历史；节点实例沿用 Agentflow Turn 的历史作用域。
- 【修改】`SaveCheckpointAsync` 在节点作用域中保存实例存档（2.5），内容与 Agent Turn 存档相同，写入实例自己的位置；Turn 作用域的规则不变。

**审批批次按实例区分**

- 【修改】`DecideBatchAsync` 的请求来源取实例作用域：`scopeId = scope.Context.Node?.ProviderScopeId ?? InteractionIdentity.StandaloneNodeId`，`nodeName` 取节点名。`MafApprovalAdapter.CreateRequest` 按这个来源校验 SDK 请求。
- 【修改】`InteractionIdentity` 新增 `ExecutionId`，`ForBatch` 把它计入批次 ID；同一个 Turn 中两个实例的请求与恢复互不匹配。
- 【修改】单个请求的身份同样计入 `ExecutionId`：`InteractionIdentity.ForProviderRequest(executionId, scopeId, providerRequestId)` 把它计入交互 ID；`InteractionRequestRegistry` 的键为 `(ExecutionId, ScopeId, ProviderRequestId)`，`Find` 与从保存的目录恢复都使用这个键。循环再次进入同一节点、SDK 再次使用同一个请求 ID 时，两次执行得到不同的交互 ID 与登记项，与两个普通 Turn 各有自己的待处理集合和登记表相同。普通运行的 `ExecutionId` 是 `turnId`。HumanGate 不属于执行实例，交互 ID 沿用 `(nodeId, requestId)`。
- 【修改】`MafApprovalAdapter.CreateRequest` 增加 `executionId` 参数，用它查找登记项并计算交互 ID，`DecideBatchAsync` 传入实例作用域的 `ExecutionId`。外部桥接经 `InteractionRequestRegistry.Register` 登记时使用请求 `Source.ExecutionId`（3.1）。
- 【修改】`PendingInteractionSet` 的轮数按 `ExecutionId` 计数，`MaxToolApprovalRounds` 对每个实例单独生效；快照按实例保存轮数，Durable 恢复时按实例读取。Turn 仍统一接收回答，按交互 ID 找到所属批次。

#### 1.2 【修改】执行实例的创建

节点执行实例与普通运行使用同一个 `AgentRuntimeFactory.CreateRuntimeAsync`：

- 【修改】参数增加 `AgentflowNodeSessionKey?`（根 Agentflow Id、节点路径的散列、节点名）。为空时是普通运行，行为不变。
- 节点会话键：`{scope.Context.TurnTargetId:N}:{SHA-256(节点路径) 小写十六进制}`。`TurnTargetId` 是根 Agentflow，节点路径从根开始，同一个子流程被父流程的 `left` 与 `right` 引用时，两个位置的路径分别是 `left/coding` 与 `right/coding`，散列后得到不同的键。
- 【新增】节点路径由 `AgentflowNodePathRules` 生成，执行、能力查询与命令校验都调用它：每个路径段先把 `%` 写为 `%25`、把 `/` 写为 `%2F`，再以 `/` 连接。路径段中因此没有未编码的 `/`，路径可以唯一地还原为各级的标识。顶层节点 `left/coding` 的路径是 `left%2Fcoding`，子流程 `left` 中的节点 `coding` 的路径是 `left/coding`，两者的节点会话键、节点历史范围、节点权限选择与模式选择互不相同。节点 ID 不含这两个字符时，路径与现有的取值相同。【删除】`AgentflowNodeScopedAgent.CreateNodeScope` 中直接以 `/` 连接的写法；HumanGate 节点的 `NodePath` 同样改用这个规则。
- 节点路径以 UTF-8 编码后计算散列；`execution_instance.node_path` 与消息中的 `nodePath` 保存节点路径本身。
- provider session：`ExternalProviderSessionBindings` 按节点会话键读写 `agentflow_node_id`，`ResolveExternalProviderSession` 决定是否恢复，规则与普通运行相同。Claude Code、Codex、Pi、ACP 节点恢复各自的原生会话。
- SDK 会话：`AgentSessionStateScope` 的 `AgentflowNodeId` 使用节点会话键。【删除】`AgentflowAgentSessionScope.CreateStateScope` 的 `{当前流程 Id:N}:{historyNodeId}` 取值。
- 【修改】模型历史：节点会话键不为空时，`CreateRuntimeAsync` 以节点历史范围与节点名调用 `HistorySessionState.InitializeSessionState(session, contextId, projectId, historyScope, nodeName)`；普通运行沿用不带历史范围的初始化。节点历史范围为 `agentflow:{TurnTargetId:N}:node:{同一个散列}`，`AgwChatHistoryProvider` 读取与 `HistoryRecording` 写入都只涉及这个范围的行，`left/coding` 与 `right/coding` 各有自己的模型历史。System Agent 与外部引擎的历史记录使用同一个初始化。【删除】`AgentflowAgentSessionScope.Initialize` 的 `agentflow:{当前流程 Id:N}:node:{historyNodeId}` 取值。`ConversationHandoffProvider` 从节点历史范围读到的是根 Agentflow Id，与 Turn 的目标一致；`ConversationInputCopyFilter` 的识别条件不变。
- 模式：先取会话中保存的模式，没有时使用 Agent 的默认模式；随后若新的执行实例带有模式请求，由执行核心按 1.1 应用一次（6.7）。【删除】节点固定 `DefaultMode = "execute"`。
- `DeferHumanInteractions = true`，与普通运行相同，输入工具成为审批边界。
- 权限模式：按该节点的节点权限模式创建（1.5）。`CreateRuntimeAsync` 中外部 Agent 的 `ExecutionPermissionService.Validate(agent, provider, mode)` 对普通运行与节点是同一处代码。
- 【修改】工作目录：`CreateRuntimeAsync` 在创建运行实例之前按实例的引擎处理，`EngineKinds.RequiresWorkspace(engineKind)` 为 true 时调用 `ValidateWorkspaceAsync` 并在目录不存在时创建，为 false 时两者都不做。普通运行在 Turn 开始时由协调器按同一个判断处理，引擎相同则结果相同。Agentflow Turn 的根作用域没有引擎，【修改】`InProcessExecutionCoordinator` 与 `DurableExecutionCoordinator` 不再为它检查与创建工作目录。只含 A2A 节点的流程在工作目录不存在时可以完成运行，也不会创建目录；流程中使用本地引擎的节点在它的执行实例开始时检查，失败时该节点按现有节点失败处理。
- 能力组合、环境变量合并、扩展能力沿用 `CreateRuntimeAsync` 的现有逻辑。
- 【修改】生命周期与普通运行相同：
  - InProcess：`AgentflowRuntime` 按节点会话键保留节点最近一次执行的 `AgentRuntime`。同一节点路径的下一个执行实例（同一个 Turn 中循环再次进入，或之后的 Turn）在普通运行 `CanReuseAsync` 的同一组条件成立时继续使用它：项目、归一化 context、Generation 与 Agent 相同，`IsRuntimeCurrentAsync` 为 true，外部 Agent 的节点权限版本与创建这个运行实例时相同。普通运行核对的是 Turn 的 `PermissionVersion`，节点核对的是自己的节点权限版本（1.5）：用户修改节点 A 的权限时，节点 B 的运行实例与原生 session 继续使用；节点 B 自己的权限切换后再切回原值时，它的运行实例重新创建，与普通运行在两个 Turn 之间这样切换时相同。条件不成立时释放后重新创建。保留的运行实例随 Host 的 `AgentflowRuntime` 释放，Host 的保留与释放沿用现有 `CanReuseAsync` 对 Agentflow 目标的判断。外部进程与原生 session 因此跨执行继续使用；ACP 服务没有 `session/resume` 与 `session/load` 能力时，节点与普通运行一样在同一个 session 中继续上一轮对话。
  - Distributed：每个分段为它执行的实例创建 `AgentRuntime`，分段结束时释放，下一次执行按保存的原生会话恢复，与普通运行每个分段重建的方式相同。
  - 同一个节点路径同一时刻只有一个未结束的执行实例：实例等待期间到达该节点的新输入由节点入口排队（2.6），保留的运行实例因此不会被两个执行实例同时使用。

#### 1.3 【新增】`AgentExecutionBindings`

把 `InProcessExecutionCoordinator` 与 `DurableExecutionCoordinator` 中按引擎与策略绑定的逻辑抽出，普通运行与节点执行实例共用。每个实例按自己的运行实例计算：

`instanceResultOnly = Settings.ResultOnly && runtime.EmitsTurnResult`

| 条件 | 绑定 |
| --- | --- |
| 无人值守（`HumanInteractionPolicy = Reject`） | `UnattendedInteractionHandler`，不绑定 Steer |
| `instanceResultOnly` | 拒绝人工交互，不绑定 Steer |
| InProcess + System Agent | `PendingInteractionHandler` + `ResolvedHumanInteractionChannel`，审批批次在内存等待 |
| InProcess + 外部引擎 | 交互通道为 Turn 的 `InProcessInteractionSession`，外部桥接经它等待 |
| Distributed | `PendingInteractionHandler` + `ResolvedHumanInteractionChannel`，审批批次返回等待 |
| Steer | 引擎按 `ExecutionInputCapabilities.ForEngine(engine, provider)` 支持，且上面两条拒绝条件都不成立时，为实例作用域绑定 `SteerInbox`（InProcess）或 `DurableSteerInbox(guard, turnId, executionId)`（Distributed） |

- 【修改】Distributed 的引擎检查在绑定之前进行，两种入口共用：`EngineKinds.SupportsDistributedExecution(runtime.EngineKind)` 为 false 时抛出 `AgwException(AgentExecutionFailed, "Distributed execution supports System Agents, A2A Agents and ACP Agents.")`。普通运行的 Turn 以这个错误结束，节点按现有节点失败处理。【删除】`DurableExecutionCoordinator` 的 Agent 分段中单独的这项检查。
- 同一个 Agent 单独运行与作为节点运行时，`instanceResultOnly` 相同，能否提问、能否接收 Steer 相同。
- 【修改】过程消息的显示按实例判断：`instanceResultOnly` 时，`AgentExecutionNodeAgent` 用 `ResultOnlyMessageSink` 的同一个过滤规则处理该实例的 `Messages`，只放行 Result、控制消息与错误，与普通运行只显示 Result 相同；否则全部显示。
- 【修改】实例隐藏的消息经 Output 节点转发时同样隐藏：`instanceResultOnly` 时，`AgentExecutionNodeAgent` 给 `FinalResponse` 中 Result 以外的消息写入 `additionalProperties["Agw.ResultOnlyHidden"] = true`。标记随消息经过 Workflow 的边与 checkpoint，在两条显示路径上生效：
  - `AgentflowTurnExecutor` 输出 `WorkflowOutputEvent` 的消息时丢弃带标记的消息，其余消息照常输出。“启用摘要的 Agent → 未启用摘要的 Output”在 ResultOnly 下因此只显示该 Agent 的 Result，与它单独运行相同。
  - `AgentExecutionNodeAgent` 把节点输入交给输入事件（现有 `ObserveInputsAsync` 与 `AgentflowInputEvent`）时跳过带标记的消息。`A → B → Output` 中 A 的正文因此不会作为 B 的输入显示给客户端。
  - 交给模型的节点输入不受标记影响：B 仍然收到 A 的全部最终响应。`AgentflowMessageTransforms` 把上游消息转为节点输入时保留这个标记，标记不写入模型历史的内容，也不发给模型。
- 【修改】流程自身的输出单独判断：`Settings.ResultOnly && 流程会产生 result`（存在 `enableSummary = true` 的 Output 节点）时，Output 节点经 `WorkflowOutputEvent` 转发的消息只保留流程的 Result。这项过滤不作用于执行实例的消息。
- 【修改】`ExecutionScope.CreateNodeScope` 不再继承父作用域的决定来源与交互通道，改由调用方传入 `AgentExecutionBindings` 的结果，节点作用域的 `Context.PermissionMode` 使用该节点的节点权限模式，`Context.PermissionVersion` 使用节点权限版本（1.5），`Context.Node.ActivationIndex` 使用这次执行的执行序号。`scope.Interactions` 仍与 Turn 共享，按 1.1 以 `ExecutionId` 区分。
- 【修改】`ExecutionScope.TryBeginMemoryInjection` 按执行实例计数：节点执行实例的作用域（`Context.Node` 不为空）自己持有标记，Turn 作用域持有普通运行的标记，后台 Agent 的子作用域使用所属实例的标记。`HistoryRecordingAgent` 因此在每个执行实例的第一条外部用户请求前加入用户记忆与附加目录说明：流程中的每个外部 Agent 节点、同一节点的每次执行都得到一次，与每个普通 Turn 得到一次相同。
- 【修改】`ResolvedHumanInteractionChannel` 读取已保存的回答时，在 `NodeId`、`CallId`、工具名、输入形式之外同时匹配 `Source.ExecutionId`；同一个节点的两个执行实例（循环再次进入、并行的块成员）不会读到对方的回答。
- 【修改】InProcess Agentflow Turn 的响应提交：先交给 `scope.Interactions.TryResolveAsync`（System Agent 实例的审批批次），没有匹配时交给 `InProcessInteractionSession.TrySubmitAsync`（外部桥接与 HumanGate）。连接的等待数量合计两处的 pending。

#### 1.4 【修改】执行实例的消息输出

- `AgentExecution.Messages` 进入 Agentflow Turn 的消息流：`AgentExecutionNodeAgent` 把它们写入本 Turn 的实例消息队列，`AgentflowTurnExecutor` 与 Workflow 事件一起按到达顺序输出，与现有 `AgentflowInputMessages` 合并输入事件的方式相同。`stream = false` 的缓冲仍由 `TurnPipeline` 统一处理。
- 消息的 `additionalProperties` 带 `executionId`、`nodeId`（顶层）、`nodePath`、`nodeName`。客户端按 `nodeName` 显示节点的现有规则不变。
- 【修改】`agent-execution-status` 是控制消息：`AgwMessageTypes` 新增这个类型，`AgwMessageClassifier.IsControl` 把它与 `interaction-request`、`steer-delivered` 列在一起。`stream = false` 时 `TurnPipeline` 即时发送它，客户端在节点完成之前就得到 Steer 目标与等待状态；`ResultOnlyMessageSink` 也放行它，ResultOnly 生效的实例仍然报告开始与结束。
- 【修改】Agent 节点与块成员的 agent host 选项 `EmitAgentUpdateEvents = false`、`EmitAgentResponseEvents = false`；`AgentflowTurnExecutor` 不再映射 `AgentResponseUpdateEvent` 与 `AgentResponseEvent`。

#### 1.5 【修改】权限模式按节点选择

Agentflow 中每个 Agent 节点使用自己的节点权限模式，校验与该 Agent 单独运行时是同一个 `ExecutionPermissionService.Validate(agent, provider, mode)`。

- 【修改】`ExecutionSettings` 新增 `NodePermissionModes`，每一项为 `(AgentflowId, NodePath, AgentId, PermissionMode)`：根 Agentflow、节点路径、选择时节点引用的 Agent 与所选的模式，以 `(AgentflowId, NodePath)` 为键。执行设置属于连接，同一个对话可以先后运行不同的流程，选择因此带着它所属的流程与 Agent。
- 节点权限模式的取值：`NodePermissionModes` 中有一项的 `AgentflowId` 等于本 Turn 的根 Agentflow、`NodePath` 等于该节点路径、`AgentId` 等于节点现在引用的 Agent，并且 `PermissionMode` 不为空时使用它，否则使用 `ExecutionSettings.PermissionMode`。为流程 A 的 `review` 节点选择的模式不会用于流程 B 的 `review` 节点；新的 revision 把节点换成另一个 Agent 后，原来的选择也不再使用。
- 【修改】权限版本按节点计算。System Agent 已保存的工具授权（`MafSessionApprovalState.Synchronize`）、外部 Agent 的授权缓存（`ExternalToolApprovalCache`）与外部运行实例的复用（1.2）都按作用域的版本判断，节点作用域使用节点权限版本：
  - `PermissionVersion` 是连接上的权限计数：`PermissionMode` 或任何一个节点的选择变化一次，它加一。它继续用于现有的 `permissionChangePending` 提示，普通运行的作用域仍使用它。
  - 【新增】`PermissionModeVersion`：`PermissionMode` 最近一次变化时的 `PermissionVersion`。
  - `NodePermissionModes` 的每一项另带 `PermissionVersion`：这一项最近一次变化（设置、修改、清除）时的计数。清除选择后这一项保留，`PermissionMode` 为空；已清除的项只在服务端与清单中保存，不写入 `permission-status`，收到的列表中没有它时不算变化。版本由服务端维护：`SettingCommand` 带来整份列表时，服务端与现有的列表逐项核对，只给发生变化的项（含从列表中消失的项）写入新的计数。
  - 节点权限版本的取值：节点有选择时是这一项的 `PermissionVersion`；选择已清除时是这一项的 `PermissionVersion` 与 `PermissionModeVersion` 中的大者；没有对应的项时是 `PermissionModeVersion`。
  - 全部版本取自同一个只增的计数：节点的节点权限模式每变化一次，它的版本就变为一个更大的值；其他节点的选择变化不改变它；节点有自己的选择时，Turn 权限模式的变化也不改变它。
  - 节点 A 与节点 B 都使用 `AllowSameArguments` 并各自保存了授权：修改 A 的选择后，B 的版本不变，B 以相同参数调用同一个工具时不再询问。B 自己切换到 `AlwaysAsk` 再切回 `AllowSameArguments` 后版本不同，此前的授权被清除，与普通运行在两个 Turn 之间这样切换时相同。
- 【新增】`ExecutionPermissionService.ValidateAgentflowAsync(agentflowId, snapshot, mode, nodePermissionModes)`：遍历该 revision 的全部 Agent 节点（含协作块成员与嵌套 Workflow 的内部节点，遍历沿用 `GetAgentIdsAsync` 并保留每个节点的路径），对每个节点用它的节点权限模式调用 `Validate(agent, provider, nodeMode)`。任一节点不通过时抛出 `AgwException(InvalidParam)`，消息带节点名与该 Agent 的 `Reason`。
- Turn 受理（`TurnAcceptanceService`）、checkpoint 恢复、`SetPermissionModeAsync` 与 `AgentflowRuntimeFactory` 对 Agentflow 目标的校验都改用 `ValidateAgentflowAsync`；Agent 目标的校验不变。
- 节点执行实例以节点权限模式创建运行实例与节点作用域：交给 `CreateRuntimeAsync` 的 `settings.PermissionMode`、`MafSessionApprovalState.Apply` 与节点作用域的 `InteractionPermissionState` 都使用这个值，`CreateRuntimeAsync` 中的 `Validate` 再校验一次。同一个 Agent、同一个权限模式在两种入口得到相同的结果：
  - System Agent 节点可以选择 `AlwaysAsk`，工具调用逐次审批；流程中另有 Codex 节点时结论相同。
  - Codex 节点只能使用 `FullAccess`；它的节点权限模式是 `AlwaysAsk` 时（用户为它选择，或它没有选择而 Turn 的权限模式是 `AlwaysAsk`），受理返回 `InvalidParam`，与普通 Codex Agent 收到 `AlwaysAsk` 相同。
- 【修改】`ExecutionPermissionService.GetAgentflowAsync`：【新增】`AgentNodes`，列出每个 Agent 节点的节点路径、节点名、`agentId` 与 `ForAgent(agent, provider)` 的结果（`supportedPermissionModes`、`supportsNoTools`、`reason`）。顶层的 `SupportedPermissionModes` 与 `SupportsNoTools` 的计算不变：它们是可以作为 Turn 的权限模式、对全部节点都通过校验的取值。
- 【修改】`SetPermissionModeCommand` 新增 `agentflowId`、`nodePath` 与 `agentId`：三项都带时设置该节点的选择，`permissionMode` 为空表示清除该节点的选择；都不带时设置 Turn 的权限模式；只带其中一部分时返回 `InvalidParam`。`SettingCommand` 的执行设置带 `nodePermissionModes`。活动 Turn 中的修改在下一个 Turn 生效，与现有规则相同；`permission-status` 新增 `activeNodePermissionModes` 与 `nextNodePermissionModes`，每一项带同样的四个字段。
- 【修改】回答按提出请求的实例的权限模式处理。登记请求时，待回答请求记录登记它的作用域的权限模式（节点实例是节点权限模式，普通运行是 Turn 的权限模式）；提交、保存与交给实例时的 `InteractionRules.ValidateAndNormalize` 都使用请求上记录的值：
  - InProcess：`InMemoryPendingInteractionSet` 的条目保存 `PermissionMode`，`TryResolveAsync` 使用它；`InProcessInteractionSession` 按请求来源的 `ExecutionId` 使用该实例的权限状态。
  - Distributed：`pending_interactions_json` 中每个请求带 `permissionMode`，`DurableExecutionStore.SubmitHumanResponseAsync` 使用它。
  - Turn 使用 `AlwaysAsk`、System 节点选择 `AllowSameArguments` 时，这个节点的批准回答规范化为 `AlwaysArguments`，之后以相同参数调用同一个工具不再询问，与该 Agent 单独以 `AllowSameArguments` 运行相同。
- Distributed 中 `NodePermissionModes`（含每一项的 `PermissionVersion`）与 `PermissionModeVersion` 随执行设置保存在清单里，每个分段创建实例时读取；活动 Turn 中的修改写入下一个 Turn 的快照，规则与现有的 `NextPermissionMode`、`NextPermissionVersion` 相同。
- Jobs、A2A 入站、Integrations 等只提供 Turn 权限模式的入口不变：全部节点使用这个模式，按节点校验的结果与现有按交集校验相同。
- `agent-execution-status` 带 `permissionMode`（该实例使用的节点权限模式），客户端据此在节点上显示（6.9）。

### 2 【修改】Agentflow 的路由职责

#### 2.1 【新增】`AgentExecutionNodeAgent`

Agent 节点、块成员、嵌套节点都绑定这个 `AIAgent`。agent host 调用它的 `RunStreamingAsync(messages, session, options)` 时：

1. 选择执行实例：
   - Workflow 给出的输入是 `agw_execution_wait` 的回应时，这次调用只负责交付：按调用 ID 中的 `executionId` 找到已经结束的实例，执行第 5 步或第 7 步。
   - 其他输入开始该节点路径的下一次执行，执行序号是该路径在本 Turn 中已经开始的执行次数。
     - InProcess：次数由 `AgentExecutionRegistry` 在内存中计数；分配新的 `executionId`，读取节点的模式请求（6.7）。
     - Distributed：次数等于 `execution_instance` 中该节点会话键、`segment_index` 小于当前分段的行数，加上当前分段的这次运行中该路径已经开始的次数。随后按 `(turn_id, 节点会话键, activation_index)` 查找行：没有行时是新的执行，分配新的 `executionId` 并读取节点的模式请求；已有行时是 Worker 接管后再次到达这一次执行，按 2.5 的接管规则处理。
2. 组成实例输入：上游消息经 `AgentflowMessageTransforms` 转为节点输入，合并节点指令与节点提问说明（3.3）。
3. 取得运行实例（1.2：InProcess 中使用保留的或创建新的，Distributed 中创建）与实例作用域，按 1.3 绑定，登记到 `AgentExecutionRegistry`（InProcess）或开启 `execution_instance` 行（Distributed，5.3），写出 `agent-execution-status(running, steerable, permissionMode)` 与带 `nodePath` 的 `mode-status`。
4. 调用 `AgentExecutionRunner.Start`，`HostOptions` 为 agent host 传入的 `options`，`RequestedMode` 为新实例读到的模式请求（沿用的实例使用 `requested_mode`）；把 `Messages` 写入实例消息队列，等待实例结束或进入等待，以先发生的为准。
5. 实例完成：写出 `agent-execution-status(completed)`，把登记项标记为已结束，把 `FinalResponse` 作为节点响应返回给 agent host。这次响应只含 `FinalResponse`，agent host 随后发出 `TurnToken`，下游收到结果。
6. 实例进入等待：按 2.4 返回一个 `agw_execution_wait` 请求，这次调用结束，其他分支继续推进。实例此后由 Turn 驱动（InProcess 留在内存中，Distributed 保存实例存档），与 Workflow 的 Superstep 无关；它结束后，Workflow 以这个请求的回应再次调用本节点，进入第 1 步的第一种情况。
7. 实例失败：写出 `agent-execution-status(failed)`，关闭实例并交还剩余 Steer，异常交给 Workflow，按现有节点失败处理。

执行序号不需要另外保存：InProcess 没有接管；Distributed 的分段从上一个分段结束时的存档开始，之前各分段开始的执行在 `execution_instance` 中都有行，接管后重新运行同一个分段时得到相同的起始次数，每一次执行因此得到与原来相同的执行序号。

块成员与嵌套节点：协作块的编排与嵌套 Workflow 的图仍由 MAF 决定哪个成员何时执行；每次成员执行都是一个执行实例，实例内的规则与顶层节点相同。Handoff 成员经 `HostOptions` 得到交接工具。块与嵌套 Workflow 的外层包装负责节点输入组合与追踪，并为转出的内部流程请求写入请求来源（2.8），不创建执行实例。

#### 2.2 【修改】Magentic manager 属于流程

MAF 的 manager 只负责规划、选择下一个成员与判断进度，它不支持工具调用，也没有暂停与恢复的路径。manager 因此定义为流程自己的编排组件，由 Magentic 块配置的模型创建，不引用用户的 Agent。用户配置的 Agent 在流程中只有一种位置：执行实例。

- 【修改】`MagenticBlockOptions` 新增 `ManagerModelProviderId`（必填）与 `ManagerInstructions`（可空）。`AgentflowDefinitionDto` 的 Magentic 块读写这两个字段；模型引用与 Output 节点的 `SummaryModelProviderId` 一起经 `AgentflowDefinitionDomainService` 做可见性校验。
- 【删除】`AgentflowBlockMember.IsManager` 与 DTO 中成员的 `isManager`。块的全部成员都是参与成员。
- 【修改】`AgentflowBehavior` 的 `block-manager-invalid`：Magentic 块没有配置 `ManagerModelProviderId` 时报告 `"{块名} needs a manager model."`。成员数量的规则只统计参与成员。
- 【修改】`AgentflowRuntimeFactory` 按 `ManagerModelProviderId` 解析模型（与 Output 摘要解析模型的方式相同），`MagenticBlockBuilder` 用它创建不带工具的 `ChatClientAgent`，指令为 `ManagerInstructions`，交给 `AgentWorkflowBuilder.CreateMagenticBuilderWith`；全部成员经 `AddParticipants` 加入，每个成员绑定 `AgentExecutionNodeAgent`。
- manager 不是执行实例：没有 `executionId`，不出现在 Steer 目标中，不产生待回答请求。它的规划与进度输出沿用现有展示，带块的 `nodeId`、`nodePath`、`nodeName`；模型用量计入本 Turn。
- 【新增】Distributed 中 manager 的模型响应保存后可以沿用：manager 的 chat client 外面加一层 `RecordedModelCallChatClient`，每次模型调用完成时经 `IExecutionWriteGuard` 在租约检查事务中把响应写入 `execution_flow_model_call`，键为块的节点会话键、当前分段与这个块在本次运行中的调用次序。接管后重新运行分段时，同一个次序上已有记录的调用直接返回保存的响应，不再调用模型（2.5）。InProcess 没有接管，不加这一层。
- 需要提问、审批与接收 Steer 的工作由参与成员完成，规则与其他位置的执行实例相同。
- 【新增】计划审核（`RequirePlanSignoff`）由用户在对话中回答。块的内部 Workflow 发出 `MagenticPlanReviewRequest`，它经 `workflow.AsAIAgent()` 到达块的端口时是一个名为 `RequestPlanReview`、没有结果的函数调用，agent host 把它作为 Workflow 请求发出。块的外层包装为这个函数调用写入请求来源（2.8），块位于嵌套 Workflow 内部时，请求逐级转出后仍然指向这个块：
  - 【修改】`AgentflowMessageMapper` 按请求来源识别它（节点路径指向一个 Magentic 块，端口为 `RequestPlanReview`），映射为流程关卡请求 `WorkflowGateInteraction`：`Prompt` 为 `"Review the plan for {块名}."`（`IsStalled = true` 时为 `"{块名} stalled and made a new plan. Review it."`），`Choices` 为 `approve`（Approve）与 `revise`（Revise），`AllowResponseText = true`，`InputPreview` 为计划的文字。来源的 `nodeId` 为收到请求的顶层节点（块在顶层时就是块自己），`nodePath` 与 `nodeName` 为块的节点路径与块名，`ToolName = "RequestPlanReview"`。交互 ID 为 `InteractionIdentity.ForProviderRequest(块的节点路径, 请求 ID)`。
  - 登记、发布与等待沿用 HumanGate 的路径：`agentflow-node-status(waiting)` 带这个交互 ID，客户端用现有的流程关卡卡片显示；Distributed 中在 `RequestInfoEvent` 到达时登记与发布（2.5）。`FullAccess` 不代替用户回答。
  - 回答：`approve` 转为 `MagenticPlanReviewRequest.Approve()`；`revise` 转为 `Revise(responseText)`，提交时 `responseText` 为空返回 `InvalidParam`（`InteractionRules.ValidateAndNormalize`）。两者得到 `MagenticPlanReviewResponse`。
  - 【新增】回应：这个 Workflow 请求的端口接受的回应是 `FunctionResultContent`。`AgentflowTurnExecutor` 以 `externalRequest.CreateResponse(new FunctionResultContent(call.CallId, response))` 回应，`call` 是收到的那个函数调用，`response` 是上一步得到的 `MagenticPlanReviewResponse`；块的内部 Workflow 按调用 ID 把它转回 `RequestPlanReview` 端口的回应，manager 按批准或修改意见继续。回应之后写出回答后的节点状态。
  - 没有交互通道（无人值守）时与 HumanGate 相同：停止流程并写出 `AgwMessageTypes.HumanGateUnavailable` 消息，`nodeId` 为收到请求的顶层节点，文字为 `Plan review requires an active approval channel.`。
- 【修改】编辑器：Magentic 块的配置面板增加 manager 的模型选择与指令输入，成员列表不再有 manager 标记（`agentflow-inspector.tsx`、`agentflow-node-card.tsx`、`agentflow-document.ts`）。

#### 2.3 【新增】实例状态 `agent-execution-status`

```json
{
  "additionalProperties": {
    "type": "agent-execution-status",
    "executionId": "0197f0c2-0000-7000-8000-000000000020",
    "nodeId": "review-block",
    "nodePath": "review-block/review-block.coding",
    "nodeName": "coding",
    "activationIndex": 0,
    "agentId": "0197f0c2-0000-7000-8000-000000000030",
    "status": "waiting",
    "steerable": true,
    "permissionMode": "alwaysAsk",
    "interactionIds": ["0197f0c2-0000-7000-8000-000000000021", "0197f0c2-0000-7000-8000-000000000022"]
  }
}
```

- running：实例开始，或一批回答到齐后继续；继续时带回这批请求的 `interactionIds`。
- waiting：审批批次登记后、等待之前，带这批请求的全部 `interactionIds`。经交互通道的单个请求（外部桥接、A2A `reply`）在登记后写出 waiting，回答后写出带同一 ID 的 running，由 `InProcessInteractionSession` 的观察者（`IUserInputWaitObserver`）按请求来源的 `executionId` 找到实例后写出。
- completed、failed：实例结束。
- `agentId` 是节点引用的 Agent（6.8）；`permissionMode` 是实例使用的节点权限模式（1.5）；`activationIndex` 是执行序号。
- 它是控制消息（1.4），`stream = false` 的运行中同样即时到达客户端。
- 【修改】`AgentflowTurnExecutor` 的 `agentflow-node-status` 中，waiting 与回答后的状态只为流程关卡请求写出：HumanGate（顶层的，以及嵌套 Workflow 内部的）与 Magentic 块的计划审核（2.2、2.8）。请求来自嵌套 Workflow 或块内部时，状态写在收到请求的顶层节点上。顶层节点的 running、completed、failed 不变。
- 【修改】节点状态快照 `GetAgentflowNodeStatuses` 同时返回执行实例状态（每个实例的最近状态与未回答的 `interactionIds`），页面重新载入后客户端可以恢复等待状态与 Steer 目标。待回答请求的内容由重新订阅时的补发恢复（2.5）。

#### 2.4 【新增】等待期间让出 Workflow

MAF 在当前 Superstep 的全部 executor 返回之后才进入下一个 Superstep；节点响应中还有未回应的请求时，agent host 也不会向下游发出 `TurnToken`。执行实例的等待因此与 Workflow 分开：实例自己处理它的提问、审批与回复，方式与普通运行相同；Workflow 中只留下一个等待句柄 `agw_execution_wait`，实例结束时才回应。InProcess 与 Distributed 使用同一个结构。

```mermaid
sequenceDiagram
    participant H as agent host（节点 A）
    participant N as AgentExecutionNodeAgent
    participant I as 执行实例 A
    participant T as AgentflowTurnExecutor
    participant U as Client

    H->>N: RunStreamingAsync(节点输入)
    N->>I: AgentExecutionRunner.Start
    I-->>U: interaction-request、agent-execution-status(waiting)
    I-->>N: 实例进入等待
    N-->>H: 响应：一个 agw_execution_wait 请求
    H-->>T: RequestInfoEvent
    Note over T: Superstep 完成，只依赖节点 B 的节点 C 开始执行
    U->>I: HumanResponseCommand
    Note over I: 实例继续执行，与 Superstep 无关
    I-->>T: 实例结束
    T->>H: SendResponseAsync(agw_execution_wait)
    H->>N: RunStreamingAsync(回应)
    N-->>H: 只含 FinalResponse，随后 TurnToken 交给下游
```

1. 进入等待：InProcess 中实例登记第一个未回答的请求（审批批次登记，或外部桥接与 `reply` 经交互通道登记）；Distributed 中执行核心返回 `Result.Status = WaitingForHuman`（2.5）。
2. `AgentExecutionNodeAgent` 结束这次调用。节点响应只含一个顶层的 `ToolApprovalRequestContent`，它的 `ToolCall` 是 `FunctionCallContent(name: "agw_execution_wait", callId: "agw_execution_wait:{executionId:N}")`。响应中没有单独的 `FunctionCallContent`：agent host 把没有结果的函数调用与审批请求分别发为 Workflow 请求，只返回审批请求时一次等待对应一个请求。
3. `AgentflowTurnExecutor` 收到 `RequestInfoEvent` 后按调用 ID 识别 `agw_execution_wait` 并读出 `executionId`，不创建面向用户的交互，只记录这个请求。实例的提问、审批与 `reply` 都由实例自己登记并写给客户端，不经过 Workflow 请求。Agent 节点的端口上只会出现 `agw_execution_wait`；嵌套 Workflow 节点与协作块的端口上另有它们内部的流程请求（HumanGate、计划审核与 `CheckpointMarker` 的存档请求），按请求来源识别（2.8）。这两类之外的请求按现有规则抛出 `AgwException(AgentExecutionFailed)`。
4. 当前 Superstep 完成，其他分支进入后续的 Superstep。
5. 用户的回答到达实例后实例继续执行（InProcess 在内存中，Distributed 见 2.5），再次等待时不产生新的 Workflow 请求。实例的执行与 Superstep 无关，另一个分支的 executor 还在运行时它也可以继续。
6. 实例结束（完成或失败）时通知 `AgentflowTurnExecutor`，后者对这个请求调用 Workflow 的 `SendResponseAsync`。请求事件与结束通知的到达顺序不限，两者都到达后才回应。
7. agent host 带着回应再次调用 `AgentExecutionNodeAgent`（2.1 第 1 步）：完成时节点响应只含 `FinalResponse`，agent host 发出 `TurnToken`，下游收到结果；失败时抛出实例的异常，按现有节点失败处理。
8. `agw_execution_wait` 只在节点与 Workflow 之间传递，不写入历史，不发给模型与客户端，不计入待回答请求。
9. Turn 停止或失败时，未结束的实例随之结束，按第 4 节与 5.2 处理回复尚未交给远端的 `reply` 与剩余的 Steer。

用户回答 A 之前，只依赖 B 的节点 C 已经开始执行；A 完成后它的下游照常执行。协作块成员使用同一个结构：成员的 `agw_execution_wait` 经块的内部 Workflow 向外转出，`AgentflowTurnExecutor` 按调用 ID 识别。

#### 2.5 【修改】Distributed 中的等待、继续与恢复

Distributed 的节点实例按普通 Distributed Agent Turn 的方式等待：执行核心返回 `WaitingForHuman`，实例的状态保存为实例存档，没有代码在为它运行。普通 Agent Turn 由下一个分段继续；节点实例在回答到齐时由持有租约的 Worker 继续，其他分支不受影响。

**【新增】实例存档**：执行核心在节点作用域中也调用 `SaveCheckpointAsync`，内容与 Agent Turn 存档（`AgentTurnCheckpoint`）相同：Step 序号、待回答请求的身份与序列化的会话。Distributed 中写入 `execution_instance.checkpoint_json`；InProcess 中由 `AgentExecutionRegistry` 保存在内存，供 2.7 使用。

**【修改】提问时立即登记与发布**：实例返回 `WaitingForHuman` 时，`AgentExecutionNodeAgent` 经 `IExecutionWriteGuard` 在一个租约检查事务中写入实例存档、把这一批请求加入 `durable_execution.pending_interactions_json`，并提交它们的 `interaction-request` 事件与 `agent-execution-status(waiting)`，提交后发布。HumanGate 与计划审核的请求（含嵌套 Workflow 与块内部的，2.8）在 `RequestInfoEvent` 到达时同样立即登记与发布。用户看到请求时就可以回答，不需要等到分段结束；分段结束时的提交不再发布请求。

**【新增】重新订阅时补发待回答的请求**：客户端从已经确认的 cursor 重新订阅（页面重新载入，或连接恢复）时，cursor 之前的 `interaction-request` 不会再次送达，这些请求也不在对话历史中。`DurableExecutionAttachment.AttachAsync` 在 cursor 不为空时，开始读取 cursor 之后的事件之前先补发仍待回答的请求：

- 读取执行行，取 `pending_interactions_json` 中还没有保存回答的请求。
- 用 `DurableExecutionEvents.ReadByTypesAsync` 读取这个 Turn 的 `interaction-request` 事件，把其中交互 ID 属于这些请求、位置不大于 cursor 的事件按原来的顺序写给这条连接。事件原样补发，消息 ID 与 Turn 位置不变。
- 位置大于 cursor 的请求由随后的读取送达。cursor 为空时订阅从头读取，不补发。
- 普通 Agent Turn 与 Agentflow Turn 使用同一段逻辑，审批、提问、A2A 的 `reply`、HumanGate 与计划审核的请求都在其中。用户看到 A2A 节点的问题后重新载入页面，问题与回复输入在新页面中恢复，回复仍然交给原来的 `reply` 请求。

**【修改】回答的受理**：`DurableExecutionStore.SubmitHumanResponseAsync` 对非终态的执行（WaitingForHuman、Resuming、Running）都接受回答，条件是交互 ID 在当前待回答请求中。待回答请求带 `resumeUnitId`（数据库设计）。保存回答后，这个回答所属恢复单元的全部请求都有回答时：执行处于 WaitingForHuman 则进入 Resuming，处于 Running 或 Resuming 则状态不变。一个审批批次只在全部答齐后继续，与普通运行等待整批回答相同。

**【新增】运行中的分段继续已答齐的实例**：Worker 每次续租（`RenewLeaseAsync`，间隔为 `LeaseRenewSeconds`）时读取执行行，把新答齐的恢复单元交给 `AgentflowTurnExecutor`：

- 节点实例的恢复单元：从实例存档创建运行实例，以这批回答作为 `ResolvedInteractions`、以 `input_json` 中保存的宿主选项还原 `HostOptions`（1.1），调用 `AgentExecutionRunner.Start`，继续同一个 `executionId`。Handoff 成员在另一个 Worker 上继续时仍然带有 `handoff_to_*` 工具与交接指令，回答后可以交接给下一个成员。继续时写出带这批 `interactionIds` 的 `agent-execution-status(running)`。实例再次等待时回到“提问时立即登记与发布”；结束时在一个事务中写入 `result_json`、关闭实例行并移除它的待回答请求，随后按 2.4 第 6 步回应 `agw_execution_wait`。
- HumanGate 与计划审核的请求：对它的 Workflow 请求调用 `SendResponseAsync`；来自嵌套 Workflow 与块内部的请求以 `FunctionResultContent` 回应（2.8）。
- 已交给实例的回答保留在 `responses_json` 中，到该实例保存下一个实例存档或结束时移除；交给 HumanGate 与计划审核的回答连同它们的请求保留到分段结束。接管后重新运行分段时，这些回答可以再次使用。
- 实例的 Steer 行使用同一个 `executionId`，等待期间保持 Pending，继续后的第一次模型调用前送达。

**【修改】分段结束条件**：流程只剩等待用户的请求时分段结束，执行不再占用 Worker 的执行名额。三个条件同时成立：

- Workflow 停在等待回应的位置：最近一个 `SuperStepCompletedEvent` 的 `HasPendingRequests = true`、`HasPendingMessages = false`，并且此后没有对 Workflow 调用过 `SendResponseAsync`。`AgentflowTurnExecutor` 保留这个 Superstep 的 checkpoint；Workflow 此后没有活动，它就是当前状态。
- 没有正在执行的实例。
- 在提交分段结果的租约检查事务中重新读取回答，没有已答齐而尚未继续的恢复单元。

检查在两个时刻进行：每个 `SuperStepCompletedEvent` 之后，以及每次有实例进入等待并完成登记之后。实例回答后继续执行、再次提问时沿用原来的 `agw_execution_wait`，Workflow 不会产生新的事件，这时由第二个时刻发现条件成立。条件成立时以保留的 checkpoint 提交 `WaitingForHuman`；事务中读到答齐的恢复单元时继续运行并继续这些实例。仍有待投递消息或正在执行的实例时分段继续，其他分支在等待期间继续推进。

A 回答后正在继续执行，B 完成了最后一个 Superstep：这时 A 还在执行，分段继续。随后 A 再次提问并完成登记，检查发现三个条件都成立，分段以 `WaitingForHuman` 结束，Worker 的执行名额随之空出。

**【修改】恢复分段**：Resuming 的执行由 Worker 领取后，Workflow 从 checkpoint 恢复并重新发出未回应的请求。`agw_execution_wait` 的调用 ID 给出各个等待中的实例；Worker 读取已答齐的恢复单元，按“运行中的分段继续已答齐的实例”继续它们，其余的实例保持等待，没有代码为它们运行。`AgentflowTurnExecutor` 的 `ThrowIfAnswerNotRestored` 只检查本段交给实例与 HumanGate 的回答都被使用。

```mermaid
sequenceDiagram
    participant C as Client
    participant S as DurableExecutionStore
    participant W as Worker
    participant F as Workflow

    Note over W: 分段运行中，A 提问 qa，B 仍在执行
    W->>S: 写入 A 的实例存档与待回答 {qa}，发布 interaction-request
    C->>S: 回答 qa（执行为 Running）
    S->>S: 保存回答，状态不变
    W->>S: 续租时读到 A 的恢复单元已答齐
    Note over W: 从实例存档继续 A，B 仍在执行
    W->>S: A 完成，保存结果并关闭实例行
    W->>F: 回应 A 的 agw_execution_wait
    Note over F: 下一个 Superstep 把 A 的结果交给下游
```

普通 Agent Turn 的待回答请求只有一个批次，由下一个分段继续，规则不变。

**【新增】Worker 接管后的重新运行**

租约过期的执行由其他 Worker 领取后，首个分段从清单的输入重新开始，其余分段从上一个分段结束时的 checkpoint 恢复。重新运行的分段中节点会再次被调用，每一次调用按执行序号找到 `execution_instance` 中原来的行（2.1 第 1 步），沿用它的 `executionId`，核对输入之后按行的状态处理：

| 行的状态 | 处理 |
| --- | --- |
| Closed，已保存 `result_json` | 不再执行。`AgentExecutionNodeAgent` 直接返回保存的 `FinalResponse`。实例对客户端保持已结束，不接受新的 Steer。 |
| Closed，没有 `result_json` | 实例在关闭 Steer 集合之后、保存结果之前中断。重新执行这一次执行，行保持 Closed，不接受新的 Steer，只使用此前已经受理的输入（5.3 的重新加入规则）；`agent-execution-status(running)` 带 `steerable = false`。 |
| Open，有实例存档 | 实例处于等待。返回 `agw_execution_wait`；它的恢复单元已经答齐时从实例存档继续，回答使用 `responses_json` 中保留的那一批。 |
| Open，没有实例存档 | 重新执行这一次执行，行保持 Open，继续接受 Steer。Pending 的 Steer 在下一次模型调用前送达，本分段已经记录为 Delivered 的重新加入（5.3）；实例开始时应用的模式使用 `requested_mode`。 |

**核对输入**：找到行之后、按状态处理之前，把这一次调用的节点输入与行中 `input_json` 保存的节点输入核对：逐条核对消息的角色、作者与内容（文字、媒体、函数调用及其结果），不核对 `MessageId` 与时间。相同才继续；不同时抛出 `AgwException(AgentExecutionFailed)`，消息带节点路径与执行序号，Turn 按节点失败结束。保存的结果、实例存档与已受理的 Steer 都属于原来的输入，不会用于另一份输入。

**重新运行与原来相同**：重新运行的分段从同一个 checkpoint 开始，下面三类内容都沿用上一个 Worker 保存的值，各个节点因此收到与原来相同的输入：

- 已完成实例的 `result_json`（上表）。
- 流程自己的模型输出。流程中由流程自己调用模型的位置有两处，它们的输出按节点、分段与调用次序保存在 `execution_flow_model_call`，重新运行到同一个次序时直接使用保存的值，不再调用模型：
  - Magentic manager 的每一次模型调用（2.2）。manager 的调用依次进行，它在某一次调用之前收到的成员结果与审核回答都已经保存，重新运行到同一个次序时请求与原来相同。manager 因此给出与原来相同的计划与调度指令：第一次规划要求成员 A 审核文件 X 时，重新运行中 A 的第一次执行仍然收到“审核文件 X”，保存的结果与它对应。
  - 【新增】Output 节点的摘要。启用摘要的 Output 节点调用模型生成 Result 消息，并把它加在转发的消息之后；Output 有出边时，摘要是下游节点输入的一部分。Distributed 中 Output 节点在得到摘要之后、把消息交给下游与流程输出之前，经 `IExecutionWriteGuard` 在租约检查事务中保存这条 Result 消息（含消息 ID），键为 Output 节点的节点会话键、当前分段与这个节点在本次运行中的调用次序。`Input → Agent A → Output（启用摘要）→ Agent B` 中 B 已经保存输入之后 Worker 中断：接管后 Output 交给 B 的摘要与原来逐字相同，B 的输入核对通过，流程输出中的摘要也是同一条消息。保存之前中断时，这条摘要没有交给任何下游，重新生成不涉及已有的行。InProcess 没有接管，不保存。
- 流程请求的回答：HumanGate 与计划审核在分段中途登记的请求和已经得到的回答保留到分段结束。重新运行时这些节点再次发出请求，`AgentflowTurnExecutor` 先按请求 ID 对应到已登记的请求；没有对应时按节点路径与发出的次序，对应到上一个 Worker 在本分段登记、checkpoint 中没有的请求。对应上的请求沿用原来的交互 ID，不重新发布；已有回答时立即回应。

上一个 Worker 中断时正在执行的实例（Open，没有实例存档）重新执行后可以给出不同的输出。它在中断之前没有完成，依赖它的执行与模型调用都还没有发生，也没有保存的值。

- 同一个分段中 `coding` 执行过两次、第一次已经完成、第二次已受理一条 Steer 时：重新运行的第一次调用找到第一次的行，返回保存的结果，这个实例仍然是已结束，对它首次发送 Steer 得到 `SteerNoActiveTurn`；第二次调用找到第二次的行并收到那条 Steer。同一个节点路径上始终最多一行 Open。
- 上一个分段结束时就在等待的实例由恢复出来的 `agw_execution_wait` 给出，按同一张表处理。
- Turn 因核对输入失败而结束时，还没有被再次到达的行保持上一个 Worker 写入的状态，由终态提交关闭并交还剩余的 Steer。
- InProcess 没有接管，进程结束时 Turn 一并结束。

#### 2.6 【新增】节点入口排队

同一个节点路径同一时刻只有一个未结束的执行实例。实例等待期间，另一个分支的输出可能到达同一个节点；节点响应中有未回应的请求时下游收不到结果，前一个实例的结果必须在一次单独的响应中交给下游。排队因此放在 agent host 之前，由 Workflow 的消息完成：

- 【新增】`AgentNodeInboxExecutor`（`ChatProtocolExecutor`）：编译器为每个 Agent 节点、嵌套 Workflow 节点与协作块节点在 agent host 之前增加入口 executor `{nodeId}.inbox`，指向该节点的边改为指向它。
- 入口 executor 有空闲与占用两个状态和一个输入队列。空闲时收到一批输入（消息与 `TurnToken`）：转给 agent host，进入占用。占用时收到输入：加入队列，这次处理随即结束，不占用 Superstep。
- 【修改】节点的输出 executor（现有的 `{nodeId}.agent-output`）在收到 `TurnToken`、把结果交给下游的同时，向入口 executor 发送完成通知。入口 executor 收到通知后，队列不空时把最早的一批输入转给 agent host 并保持占用，队列为空时回到空闲。
- 前一个实例因此先完成一次只含 `FinalResponse` 的响应并发出 `TurnToken`，下游收到它的结果；排队的输入在之后的 Superstep 才到达 agent host，开始下一次执行（新的 `executionId`，执行序号加一）。下游收到第一个结果不依赖第二个实例的任何请求。
- agent host 有未回应的请求时不会收到新的输入，它对这种情况的处理方式不影响本设计。
- 状态与队列经 `Executor.OnCheckpointingAsync` 与 `OnCheckpointRestoredAsync` 随 Workflow 的 checkpoint 保存与恢复；Distributed 的分段恢复、接管后的重新运行与命名存档恢复读到的都是存档时的队列。
- 协作块内部由 MAF 的编排逐个调用成员，成员在请求未回应时不会收到新的输入；块作为一个节点使用自己的入口 executor。

#### 2.7 【新增】从命名存档恢复

`CheckpointMarker` 的存档在 Superstep 完成时记录（`RecordCheckpointAsync`），此时可以有未结束的执行实例，Workflow 的 checkpoint 中留有它们的 `agw_execution_wait`。用户之后停止这个 Turn，再从存档恢复时使用新的 `ResumeTurnId`，原来的实例已经不存在，需要在新的 Turn 中重建。

- 【修改】记录存档时，`AgentflowTurnExecutor` 为 checkpoint 中每个未回应的 `agw_execution_wait` 保存对应实例的恢复点，与存档一起写入（InProcess 写入 `AgentflowRuntime` 保留的存档，Distributed 写入现有的存档存储）。恢复点包含节点路径、执行序号、原 `executionId` 与实例输入（节点输入消息与宿主选项，1.1），并按实例当时的状态带有下面的内容：
  - 实例存档：System Agent 的实例正在一个审批批次或提问上等待，使用此刻的实例存档。它的模型历史来自 agw 的历史行，可以回到存档的位置。
  - 只有实例输入：其余未结束的实例，包括外部引擎在回调中的等待（Claude Code、Codex、Pi）、A2A 的 `reply`、Distributed 中等待审批的 ACP 实例，以及记录存档时正在执行的实例。外部引擎与 A2A 的实例即使在 Distributed 中保存了实例存档，恢复点也不使用它：实例存档对应的是原生会话在等待时的状态，恢复之后这些实例使用的原生会话不含这次执行的内容（见下）。
  - 最终响应：实例已经结束而请求还没有回应。
- 恢复后的 Turn 中，Workflow 从 checkpoint 恢复并重新发出这些请求。`AgentflowTurnExecutor` 按调用 ID 中的原 `executionId` 找到恢复点，为每个实例分配新的 `executionId` 并登记到本 Turn，记录原 `executionId` 与新实例的对应：
  - 实例存档：从它继续，宿主选项由实例输入还原，这一批请求以新 Turn 的交互 ID 重新登记并写给客户端，用户回答后实例继续。
  - 只有实例输入：以保存的节点输入与宿主选项重新执行这一次执行，实例重新提出它的问题。Codex 的实例在分出的 thread 中执行，其余外部引擎与 A2A 的实例在新的原生会话中执行（见下）；A2A 的远端 Task 在旧 Turn 停止时已经取消（第 4 节）。
  - 最终响应：直接使用。
- 重建的实例结束时，`AgentflowTurnExecutor` 回应恢复出来的那个请求（调用 ID 是原来的），`AgentExecutionNodeAgent` 按对应关系找到新实例并返回它的 `FinalResponse`。
- 每个未结束实例的模型历史回到它的恢复点：记录存档时为这些实例保存节点历史范围与恢复点的历史边界，恢复时现有的历史截断对这些范围使用各自的边界。
- 【新增】外部 Agent 的原生会话。外部引擎的会话内容保存在引擎一侧（Claude Code 的 session、Codex 的 thread、Pi 的 session、ACP 的 session、A2A 远端的 context），存档之后的执行继续向同一个会话写入：用户的回答、之后的 Step、之后各次执行。恢复之后不再使用写入过存档位置之后内容的会话。Codex 的 thread 可以在指定的原生 Turn 处分出新的 thread，存档位置之前的内容保留下来；Claude Code、Pi、ACP 与 A2A 没有回到指定位置的途径，恢复之后开始新的会话：
  - 受影响的节点：恢复时遍历存档固定的 revision 中全部外部 Agent 节点，计算各自的节点会话键与节点历史范围，找出原生会话写入过存档位置之后内容的节点：存档中有它的未结束实例的恢复点，或者它的节点历史范围在边界之后有历史行（它在存档之后执行过）。这项查找在删除边界之后的历史行之前完成。
  - Claude Code、Pi、ACP 与 A2A 节点：同一个恢复事务删除它们的原生会话记录，即 Claude Code、Pi、ACP 节点在 `project_conversation_binding` 中的行，A2A 节点在 `agent_session_state` 中的行（其中保存远端的 `ContextId` 与 Task）。这些节点之后的第一次执行开始新的原生会话（新的 session、`session/new`、新的 `ContextId`），与节点第一次执行、以及普通运行中原生会话不可用时相同。它读不到存档位置之后的内容，也读不到这个节点在存档之前写入原生会话的内容；节点的输入、上游交给它的消息与工作目录中的文件不受影响。
  - Codex 节点：绑定改为指向按原生 Turn 边界分出的新 thread，规则见下一项。
  - InProcess 中 `AgentflowRuntime` 为受影响的节点保留的运行实例同时释放。
  - 存档之后没有执行过、存档时也没有未结束实例的外部节点保留原来的会话，其中只有存档之前的内容。
  - System Agent 节点的模型历史来自 agw 的历史行，由边界截断，不涉及原生会话。
- 【新增】Codex 节点按原生 Turn 边界分出新的 thread。Codex 只在 InProcess 中运行（1.3），下面的步骤也只在 InProcess 的恢复中进行：
  - 记录原生 Turn：Codex 节点的执行实例每开始一个原生 Turn（app-server 的 `turn/started` 通知），`CodexProviderSessionTrackingAgent` 把 `turnId` 与本实例的 `executionId` 追加到这个节点绑定行的 `provider_turns_json`，与 thread 绑定的保存走同一条路径；保存失败时本次执行失败。
  - 记录存档时，`AgentflowTurnExecutor` 读取本对话各 Codex 节点绑定行中 `provider_turns_json` 的项数，连同节点会话键写入存档。没有绑定行的节点按 0 计。
  - 第一个需要排除的原生 Turn：恢复时在受影响 Codex 节点的 `provider_turns_json` 中，取第一个满足下面任一条件的项。位置不小于存档记录的项数（它在存档之后开始）；或者 `executionId` 是存档中这个节点未结束实例的原 `executionId`（实例在恢复后从实例输入重新执行，它开始过的 Turn 都不保留）。
  - 分支：【新增】`CodexThreadFork` 按该 Agent 的 Codex 配置启动 `CodexAppServerClient`，调用 `ThreadForkAsync`，参数为绑定的 `threadId`、`beforeTurnId`（上一步取到的 Turn）与 `excludeTurns = true`，得到新的 thread。新的 thread 含有这个 Turn 之前的全部内容，不含它与之后的内容。
  - 绑定：恢复事务把这个节点绑定行的 provider session 改为新的 thread，并从 `provider_turns_json` 中移除取到的项与它之后的项。节点之后的执行经绑定恢复新的 thread：读得到存档位置之前已经完成的对话，读不到之后的输入与回答。
  - 列表中没有需要排除的项时，thread 中没有存档位置之后的内容，绑定不变。
  - `Agent.Extra` 配置了 `threadId` 与 `isResume = true` 的 Agent 使用同一条规则。这类节点第一次执行时恢复配置的 thread 并在其中开始 Turn，绑定指向配置的 thread。恢复之后绑定指向分出的 thread，`CodexAgentRuntimeOptionsMapper` 有绑定时按绑定选择 thread，配置的 thread 不会被再次选中。节点在存档之前没有执行过时，取到的是它开始的第一个 Turn，分出的 thread 就是配置的 thread 在这个节点执行之前的内容。
  - 分支在恢复事务之前完成。请求失败（thread 已经不存在、Codex 进程无法启动）时恢复以 `AgwException(AgentExecutionFailed)` 结束，消息带节点路径，历史行、存档与绑定都不改变；已经分出而没有绑定的 thread 不被任何执行使用。
- 入口 executor 的队列随 checkpoint 恢复（2.6），排队的输入在重建的实例结束后照常处理。
- HumanGate、计划审核与存档标记的请求随 checkpoint 重新发出，按 2.8 的规则识别。恢复所用存档的标记按节点路径对应，直接回应，不再记录一次。

#### 2.8 【修改】流程请求：HumanGate、计划审核与存档标记

流程自己向用户或运行环境提出的请求有三种：HumanGate、Magentic 块的计划审核（2.2）与 `CheckpointMarker` 的存档请求。PromptAdapter、ClearMessages 等其余非 Agent 节点不变。

**顶层流程**：HumanGate 与 `CheckpointMarker` 是根 Workflow 的请求端口，`RequestInfoEvent` 的端口 ID 直接给出节点，处理方式不变。

**嵌套 Workflow 与协作块内部**：子流程经 `Workflow.AsAIAgent()` 绑定为父流程的一个节点，协作块的内部 Workflow 同样如此。内部 Workflow 的请求端口发出请求时，这个请求以一个没有结果的函数调用出现在节点响应中，函数名是内部端口的 ID，agent host 把它作为外层节点端口上的 Workflow 请求发出。嵌套多级时请求逐级向外转出，到达根 Workflow 时函数名仍然是最里面那个端口的 ID。子流程中名为 `choose` 的 HumanGate 因此以名为 `choose` 的函数调用出现在嵌套 Workflow 节点的端口上。

- 【修改】请求来源：嵌套 Workflow 节点与协作块的外层包装（`AgentflowNodeScopedAgent` 中保留的部分）转出内部 Workflow 的请求（响应更新的 `RawRepresentation` 是 `RequestInfoEvent`）时，在函数调用上写入 `additionalProperties["Agw.FlowRequest"]`，内容为 `nodePath` 与 `portId`：
  - 请求来自这一层内部 Workflow 自己的端口：`portId` 为端口 ID，`nodePath` 为端口所属节点的节点路径。嵌套 Workflow 节点按子流程的编译结果由端口找到 HumanGate 或 `CheckpointMarker` 节点，路径为本节点的节点路径加上该节点的路径段；Magentic 块的 `RequestPlanReview` 端口属于块自己，路径为块的节点路径。路径由 `AgentflowNodePathRules` 生成。
  - 请求来自更里面一层（`RequestInfoEvent` 中请求的数据是已经带有请求来源的函数调用）：原样写入里层的请求来源。
  - 等待句柄不写请求来源，它按调用 ID 识别（2.4）。
- 【修改】`AgentflowWorkflowMetadata` 新增按节点路径索引的流程请求节点：本流程与各级子流程中的 HumanGate（节点名与 `HumanGateOptions`）、`CheckpointMarker`（存档名）与 Magentic 块（块名）。`AgentflowRuntimeFactory.CreateAiWorkflow` 创建嵌套 Workflow 之后，把子流程的条目加上本节点的路径段并入父流程的元数据；嵌套 Workflow 作为块成员时路径段为 `{块的 nodeId}.{memberId}`。
- 【修改】`AgentflowTurnExecutor` 收到 `RequestInfoEvent` 时依次判断：
  1. 数据是 `ToolApprovalRequestContent`，调用 ID 为 `agw_execution_wait:{executionId:N}`：等待句柄（2.4）。
  2. 端口属于顶层的 HumanGate 或 `CheckpointMarker`：现有处理。
  3. 数据是带请求来源的 `FunctionCallContent`：按 `nodePath` 在元数据中找到节点，并核对 `portId` 与节点的类型相符（HumanGate 的端口 ID 等于它的 `nodeId`，`CheckpointMarker` 为 `GetCheckpointRequestPortId(nodeId)`，Magentic 块为 `RequestPlanReview`）。
  4. 其余请求：抛出 `AgwException(AgentExecutionFailed)`，与现有规则相同。
- 请求的数据从函数调用的参数中读取：HumanGate 与 `CheckpointMarker` 是到达该节点的消息（`List<ChatMessage>`），计划审核是 `MagenticPlanReviewRequest`。
- 【修改】回应：函数调用形式的请求，它的端口接受的回应是 `FunctionResultContent`。`AgentflowTurnExecutor` 以 `externalRequest.CreateResponse(new FunctionResultContent(call.CallId, payload))` 回应，`call` 是收到的函数调用，`payload` 是内部端口的回应：HumanGate 为 `CreateHumanGateResponseMessages` 得到的消息，计划审核为 `MagenticPlanReviewResponse`，`CheckpointMarker` 为请求中的消息。各级内部 Workflow 按调用 ID 把它转回原请求的回应，最里面的端口收到 `payload`，子流程从该节点继续。

**嵌套 Workflow 中的 HumanGate**

- 映射为 `WorkflowGateInteraction`：`Prompt`、`Choices` 与 `AllowResponseText` 来自这个关卡的节点配置，`InputPreview` 为请求消息中最后一条的文字。来源的 `nodeId` 为收到请求的顶层节点，`nodePath` 为关卡的节点路径，`nodeName` 为关卡的节点名。交互 ID 为 `InteractionIdentity.ForProviderRequest(关卡的节点路径, 请求 ID)`。
- 登记、发布、等待与回答的校验和顶层 HumanGate 相同：`agentflow-node-status(waiting)` 写在收到请求的顶层节点上并带交互 ID，客户端用现有的流程关卡卡片显示；Distributed 中在 `RequestInfoEvent` 到达时登记与发布（2.5）；`FullAccess` 不代替用户回答。
- 用户选择之后，子流程按所选的 `choiceId` 沿关卡的出边继续，与这个子流程单独运行时相同。
- 拒绝时停止流程并写出 `HumanGateRejected` 消息；没有交互通道时停止流程并写出 `HumanGateUnavailable` 消息。两条消息中的节点信息取自这个关卡。
- 同一个顶层节点之下可以同时有多个关卡等待（子流程中的并行分支），每个请求有自己的交互 ID，分别回答。

**嵌套 Workflow 中的 `CheckpointMarker`**

- 存档请求的处理与顶层的相同：请求保留到根 Workflow 的当前 Superstep 完成，`RecordCheckpointAsync` 记录命名存档，随后回应请求，子流程从标记之后继续。
- 【修改】存档标记按节点路径区分：`AgentflowCheckpointMarker` 与 `AgentflowCheckpointMarkerInfo` 新增 `NodePath`，`NodeId` 为收到请求的顶层节点；顶层标记的节点路径等于它的 `nodeId`。等待中的存档请求与存档中的标记都按节点路径对应；恢复时需要直接回应的标记由 `ResumeCheckpointNodeIds` 改为 `ResumeCheckpointNodePaths`。
- 从这个存档恢复时，根 Workflow 从 checkpoint 恢复并重新发出这个请求，`AgentflowTurnExecutor` 按请求来源识别后直接回应（2.7）。

### 3 提问工具

#### 3.1 各引擎的提问路径

| 引擎 | 普通运行与节点（本设计之后相同） | 本设计的变更 |
| --- | --- | --- |
| System Agent | `ask_user_question` 为审批边界，同一 Step 的请求作为一批展示 | 节点改用共用执行核心 |
| Claude Code | `AskUserQuestion` 经 `ClaudeCodeAskUserQuestionBridge` | 无 |
| Pi | 扩展界面请求经 `PiExtensionUiBridge` | 【修改】绑定时捕获来源 |
| Codex | 【新增】`request_user_input` 经 `CodexRequestUserInputBridge` | 见 3.2 |
| A2A | 【修改】`input-required` 时在本轮内等待回复；实例不接受交互时结束本次执行，下一次输入继续同一个 Task | 见第 4 节 |
| ACP | 协议没有提问请求 | 无 |

外部引擎的回调来自各自 SDK 的读取循环，执行时不在实例作用域中。桥接在每次运行开始时捕获交互通道与 `HumanInteractionContextAccessor.Source`，请求 `Source` 带 `nodeId`、`nodePath`、`nodeName` 与【新增】`executionId`。【修改】`PiExtensionUiBridge` 改为同样捕获，请求 `Source` 为捕获的值加上 `ToolName = "PiExtensionUI"`、`CallId = request.Id`。

#### 3.2 【新增】Codex `request_user_input` 桥接

**装配**

- `CreateCodexAgent` 在 `CodexAppServerClient.StartAsync` 之后创建 `CodexRequestUserInputBridge(_humanInteractionContextAccessor, allowInteraction: !isBackground)`，调用 SDK 的 `RegisterItemToolRequestUserInputHandler`。处理函数返回 `Task<ToolRequestUserInputResponse>`。
- 用 MAF builder 的 `Use(runFunc, runStreamingFunc)` 在每次运行开始时捕获通道与来源，运行结束时解除绑定；包装位于 `ExternalSteerAgent` 内层。
- 【修改】`CodexAgentRuntimeOptionsMapper` 在非后台 Agent 的 thread 配置中加入 `features.default_mode_request_user_input = true`；`Agent.Extra` 显式设置同名键时以用户的值为准。映射结果新增 `RequestUserInputEnabled`，取合并后的有效值，后台 Agent 为 false。

**请求映射**

| Codex 字段 | `questions` 载荷字段 |
| --- | --- |
| `id` | 【新增】`id` |
| `header` | `header` |
| `question` | `question` |
| `options[].label`、`options[].description` | `options[].label`、`options[].description`；为 null 时为空数组 |
| `isOther` | 【新增】`allowOther` |
| `isSecret` | 【新增】`secret` |
| 无 | `multiSelect = false` |

`Source` 为捕获的来源加上 `ToolName = "request_user_input"`、`CallId = itemId`。同一请求中问题文字重复时，以 JSON-RPC 错误回复。

**回答映射**

```json
{ "answers": { "<question id>": { "answers": ["<所选 label 或填写的文字>", "user_note: <备注>"] } } }
```

- 备注只在用户填写时追加，前缀与 Codex 使用的 `user_note: ` 相同。
- 用户取消：回复 `answers` 为空对象的结果。
- 没有交互通道（后台 Agent、Jobs、ResultOnly 生效的实例）：以 JSON-RPC 错误回复 `request_user_input requires an active interactive channel.`。
- 保密问题的答案与备注只交给 Codex。agw 写入转录与历史的这次调用结果中，保密问题的答案与 `user_note` 都替换为 `******`。

#### 3.3 【新增】节点提问说明

交互式运行中，执行实例的运行实例 `AsksUserQuestions = true` 且 `instanceResultOnly = false` 时，节点输入在节点指令后追加：

```text
You are the "{nodeName}" step of a workflow. Your final reply is passed to the next step, and the user cannot reply to it.
When you need an answer or a decision from the user before you can finish, ask with your tool for asking the user questions, then continue with the answer.
Do not end your reply with a question for the user.
```

【新增】`AgentRuntime.AsksUserQuestions` 按有效配置计算：

| 引擎 | 规则 |
| --- | --- |
| System Agent | `AgentCapabilityComposer` 实际装配的工具集合（含项目提供的工具）包含 `ask_user_question` |
| Claude Code | 非后台，且有效的 `DisallowedTools` 不含 `AskUserQuestion` 或 `*` |
| Codex | `CodexAgentRuntimeOptionsMapper` 输出的 `RequestUserInputEnabled` |
| Pi、A2A、ACP | false（Pi 取决于扩展，A2A 的输入发给远端，ACP 没有提问请求） |

【修改】`AgentflowMessageTransforms.ApplyInstructions(messages, instructions, guidance)` 把节点指令与说明合并为同一条 System 消息，仍标记为 AIContextProvider 来源，不写入历史。

#### 3.4 【修改】回答在提交时校验

`InteractionRules.ValidateAndNormalize` 对 `UserInputInteraction` 按 `inputKind` 校验 `ResponseData`，InProcess（移除 pending 之前）与 Distributed（保存回答之前）共用。校验失败抛出 `AgwException(InvalidParam)`，pending 保留，卡片保持可回答。

| `inputKind` | 规则 |
| --- | --- |
| `questions` | 与 `AskUserQuestionTool.ValidateAnswers` 相同：每个问题都有答案；另外 `allowOther = false` 时答案必须是选项之一，`options` 为空时答案必须是非空文字 |
| `reply` | `input` 能经 `AgwMessageUtil.CreateUserChatMessage` 转换，内容非空，并满足普通输入的图片数量与大小限制 |
| 其他 | 保持现有规则 |

`ask_user_question` 与 Claude Code `AskUserQuestion` 也走 `questions` 规则：不合格的回答在提交时被拒绝。合格回答的接受范围不变；工具与桥接中的原有校验保留。

### 4 【新增】A2A 在本轮内等待回复

等待回复、继续原来的 Task 与取消都在共用执行核心中，普通 A2A Agent 与 A2A 节点使用同一段逻辑。Agentflow 只决定何时把结果交给下游：实例完成之后。

**触发条件**：`AgentExecutionRunner` 的一个 Step 结束、模型不再请求工具时，运行实例的会话实现 `IUserReplyAwaitingSession` 且 `AwaitingUserReply = true`（【修改】`A2ARemoteAgentSession` 只在 Task 状态为 `input-required` 时返回 true；`auth-required` 不触发提问，实例按完成处理，下一次输入继续同一个 Task，与现有行为相同），并且实例接受交互（1.3）。此时实例尚未完成：执行核心登记 `reply` 请求并等待，回答作为下一个 Step 的输入。实例不接受交互时（无人值守、ResultOnly 生效）按实例完成处理，下一次输入继续同一个 Task，与现有普通运行相同。

**InProcess**（普通运行与节点）

```mermaid
sequenceDiagram
    participant R as AgentExecutionRunner
    participant A as A2ARemoteAgent
    participant S as InProcessInteractionSession
    participant C as Client

    R->>A: Step（实例输入）
    A-->>R: 响应（Task = input-required）
    R->>S: RequestAsync(reply)
    S-->>C: interaction-request(inputKind = reply)
    Note over C: 输入框切换为回复模式
    C->>S: HumanResponseCommand(responseData.input)
    R->>A: Step（回复作为 user 消息，同一会话与 Task）
    A-->>R: 响应（Task = completed）
    Note over R: 实例完成：普通运行写出 turn-finished，节点把 FinalResponse 交给下游
```

- 【新增】`AgentUserReply` 创建 `UserInputRequest("reply", prompt, payload)`：`prompt` 为 `"{name} is waiting for your reply."`（节点使用节点名，普通运行使用 Agent 名），`payload = { "message": "<远端最后一条 Agent 文字>" }`，`Source` 为实例来源，`ToolName = "agw_user_reply"`，`CallId` 为新的 UUIDv7。
- 等待经实例绑定的交互通道进行（1.3）。节点在等待期间按 2.4 让出 Workflow，`agent-execution-status(waiting)` 带这个请求的 `interactionId`；普通运行的 Turn 保持运行。
- 回答 `responseData = { "input": <AgwUserInput> }`，内容类型（文字、图片、URI）与普通输入相同，提交时按 3.4 校验。回复作为同一个执行实例下一个 Step 的输入，运行实例与 `executionId` 不变，A2A 以同一个 TaskId 发送。远端再次进入 `input-required` 时重复上述过程。
- 【新增】等待回复记录：登记 `reply` 请求时，执行核心把调用 ID、`executionId` 与提问时远端状态的标识写入会话的等待回复记录（`IUserReplyAwaitingSession`）并保存会话。远端状态的标识是 Task 状态消息的 `MessageId` 与状态时间，远端没有给出的项为空。记录表示远端 Task 正在等待回复，并且回复还没有交给远端。用户提交回答时记录不变；带着回复的那个 Step 把消息发给远端并收到远端的响应之后，`A2ARemoteAgent` 在更新会话中 Task 状态的同时清除记录，会话随这个 Step 保存。远端再次进入 `input-required` 时，新的 `reply` 请求写入新的记录。
- 【新增】回复的 `MessageId`：执行核心取到回答、调用带回复的 Step 之前，为这条回复生成 A2A 的 `MessageId`（UUID 的 N 格式）并写入等待回复记录。`A2ARemoteAgent.CreateRequest` 在会话带有这条记录时使用其中的 `MessageId`，其余请求仍然每次生成新的值。同一条回复无论发送几次，`MessageId` 都相同。

**Distributed**（普通运行与节点）

Distributed 的交互通道不建立等待，执行核心返回 `Result.Status = WaitingForHuman`：

1. 在 `scope.InteractionRequests` 登记 `UserInputInteraction(inputKind = "reply")`，交互 ID、来源与载荷固定；调用 ID 与 `executionId` 写入会话的等待回复记录并保存会话。它是 `PendingInteractions` 中的一项，自己构成一个恢复单元。
2. 普通运行按现有 Agent Turn 的等待边界保存存档并结束分段。节点保存实例存档、立即登记与发布这个请求，并返回等待句柄（2.4、2.5）；`reply` 请求不经过 Workflow，Workflow 中只有 `agw_execution_wait`。
3. 回答到达后，执行核心从存档继续：在第一个 Step 之前识别会话中的等待回复记录，经 `ResolvedHumanInteractionChannel` 严格读取已保存的回答，作为同一实例下一个 Step 的输入。发送之前按下面“回复只交给远端一次”的规则处理。记录在这个 Step 收到远端的响应之后清除，规则与 InProcess 相同。
4. `agw_user_reply` 只是这个请求来源中的工具名，不产生函数调用内容，不写入历史，也不发给远端 Agent。页面重新载入后，这个请求由重新订阅时的补发恢复（2.5）。

**【新增】回复只交给远端一次**（Distributed，普通运行与节点）

回复发给远端之后、远端的响应保存之前，Worker 可能中断。远端这时可能已经收到回复并提出了下一个问题，接管的 Worker 读到的会话仍然带着等待回复记录，得到的仍然是同一条回复。发送结果未知时先核对远端，再决定是否发送：

1. 首次发送之前保存 `MessageId`：执行核心生成回复的 `MessageId` 之后，经 `IExecutionWriteGuard` 在租约检查事务中把它写入这个 `reply` 请求在 `pending_interactions_json` 中的 `replyMessageId`，提交之后才发送。请求与回答保留到实例保存下一个存档或结束（2.5），这个值随它们保留；普通 Agent Turn 的 `reply` 请求保存在同一处。
2. 是否发送过：从存档继续时，这个请求的 `replyMessageId` 为空，表示回复从未发出，按第 1 步写入后发送。已有值表示上一个 Worker 可能已经发出：执行核心把它写回会话的等待回复记录，并在发送之前调用 `IUserReplyAwaitingAgent.ReconcileUserReplyAsync(session)`。
3. 核对远端（`A2ARemoteAgent` 实现）：以 `GetTaskRequest` 读取远端 Task 与它的全部历史，按顺序判断：
   - Task 的历史中有 `MessageId` 等于这条回复的消息：远端已经收到。
   - Task 的状态不是 `input-required`：Task 已经离开这个问题（远端收到了回复，或自己结束了 Task）。
   - 状态是 `input-required`，状态的标识与记录中提问时的标识都存在并且不同：远端已经收到回复，并提出了新的问题。
   - 状态是 `input-required`，两个标识相同：远端仍然停在原来的问题上，没有收到回复。
   - 状态是 `input-required`，远端没有返回历史，也没有可以比对的标识：无法判断，抛出 `AgwException(A2ARemoteAgentRequestFailed)`，消息为 `The remote A2A agent did not report whether it received the reply.`。实例按失败结束，Turn 进入终态时按等待回复记录放弃远端 Task。
4. 没有收到：以同一个 `MessageId` 发送回复，之后与正常路径相同。
5. 已经收到，或 Task 已经离开这个问题：不再发送。这个 Step 的响应取自远端 Task，`A2ARemoteAgent` 处理读到的 Task，Task 仍在进行时继续订阅或轮询它，与流中断后读取 Task 再继续的现有路径（`RecoverClosedStreamAsync`）相同；响应到达后清除等待回复记录。远端此时停在新的问题上时，这个 Step 以 `input-required` 结束，执行核心登记新的 `reply` 请求并写入新的记录，用户看到第二个问题。第一条回复不会被发到第二个问题上。

InProcess 没有接管，进程结束时 Turn 一并结束，不做核对；留在会话中的等待回复记录由下一个执行实例放弃（见下）。

**【新增】回复没有交给远端而 Turn 结束**

Turn 进入终态时会话中还留有等待回复记录，远端 Task 的问题就不会再由这个 Turn 回答。判断条件只看这条记录，与 Turn 当时的状态、用户是否已经提交回答都无关，下面三种情况相同：

- 用户还没有回答。
- 回答已经保存，执行处于 Resuming，Worker 还没有领取。
- Worker 或进程内的实例已经取到回答，还没有把它发给远端。

用户停止 Turn，或另一个分支失败使流程结束，都按下面的规则立即放弃远端 Task。远端 Task 的问题只由提出它的执行实例的 `reply` 回答：

- 【新增】`IUserReplyAwaitingAgent.AbandonUserReplyAsync(session)` 由 `A2ARemoteAgent` 实现：对会话中的 Task 调用 `tasks/cancel`，把会话中的 Task 状态记录为 `Canceled`，清除等待回复记录；请求失败时清除会话中的 Task。请求使用现有的 `CancelTaskTimeout`，不受 Turn 取消的影响，与活动中的远端 Turn 被中断时 `CancelRemoteTaskAsync` 的处理相同。
- InProcess：Turn 因中断或失败结束时，实例随 Turn 的取消结束。执行核心在退出之前检查会话，留有属于本实例的等待回复记录时调用 `AbandonUserReplyAsync` 并保存会话。实例仍在等待回答，或已经取到回答而请求还没有发出，都在这个范围内；请求已经发出、远端 Turn 正在进行时，由现有的 `CancelRemoteTaskAsync` 取消。普通运行与节点相同；流程之后是否再次经过这个节点不影响这次取消。
- Distributed：由提交终态的一方处理。【新增】`DurableUserReplyAbandonment` 读取执行中仍然保留的 `reply` 请求，包括已经有回答的（回答保存后，请求与回答保留到该实例保存下一个存档或结束，2.5）。对每个请求按来源找到 Agent 与它的会话（普通运行的会话，或节点会话键对应的会话）；会话中留有这个请求的等待回复记录时，创建 A2A 运行实例，调用 `AbandonUserReplyAsync` 并保存会话。它在两处调用，都在提交终态之前：
  - 【修改】`DurableExecutionCoordinator.InterruptAsync`：执行处于任何非终态（WaitingForHuman、Resuming、Running）时都处理。节点 B 的问题已经答齐、执行进入 Resuming 或 Running，而 A2A 节点 A 的 `reply` 仍未回答时，用户停止 Turn，A 的远端 Task 同样收到 `tasks/cancel`。用户已经提交 A 的回复、执行进入 Resuming 而 Worker 尚未领取时停止 Turn，远端仍停在 `input-required`，会话中的等待回复记录还在，远端同样收到 `tasks/cancel`。
  - 【修改】Worker 提交分段的失败结果时：另一个分支失败使流程结束，而某个 A2A 实例的 `reply` 仍未回答。
- 新的 Turn 在执行进入终态之后才能受理，读到的是放弃之后的会话。
- 进程在等待期间结束时（InProcess），没有代码可以执行取消，会话中留有等待回复记录。同一个会话上新的执行实例开始时，执行核心发现记录属于其他 `executionId`，在发送本次输入之前调用 `AbandonUserReplyAsync`。
- 放弃之后的输入在同一个 `ContextId` 下开始新的 Task，不会被远端当作上一个问题的回答。
- 实例不接受交互时没有 `reply` 请求，会话中没有等待回复记录，下一次输入继续同一个 Task。

### 5 【修改】Steer

#### 5.1 接收方

执行实例。每个实例按 1.3 绑定自己的 Steer 集合，规则与普通 Turn 相同：模型调用前送达；模型不再请求工具时 `TakePendingOrClose`，有输入就继续同一个实例，没有就关闭。块成员各自接收，循环再次进入同一节点时是新的实例，前一个实例的集合已经关闭。送达后的 user 消息只进入转录与历史，不在 `FinalResponse` 中。

#### 5.2 【修改】`SteerCommand`

```csharp
public class SteerCommand : AgentRunCommand
{
    public Guid ConversationId { get; set; }
    public Guid TurnId { get; set; }
    public Guid SteerId { get; set; }

    // Agentflow Turn 中目标执行实例；Agent Turn 必须为空。
    // Target execution instance of an Agentflow turn; must be null for an Agent turn.
    public Guid? ExecutionId { get; set; }

    public AgwUserInput Input { get; set; }
}
```

`ExecutionConnectionContext.SteerTurnAsync` 的校验顺序：

1. `ConversationReadOnly` 检查。
2. `ConversationId` 与连接配置一致。
3. 按 `TurnId` 找到 Turn 的 Steer 接收方：活动 Turn，或 Host 保留的最近结束的 Turn。找不到时 `SteerNoActiveTurn`。
4. Agent Turn 带 `executionId`，或 Agentflow Turn 缺少 `executionId`：`InvalidParam`。
5. 同一个 `steerId` 已在这个 Turn 受理过（`ITurnSteerReceiver.FindAccepted`）：目标相同时直接返回已受理，结果按原来的送达或交还消息为准；目标不同时 `InvalidParam`。这一步在 Turn 是否结束与实例状态的检查之前，客户端在连接中断后用同一个 `steerId` 重发时，即使目标实例或整个 Turn 已经结束也得到已受理。
6. Turn 已结束（执行任务完成或已写出 `turn-finished`）：`SteerNoActiveTurn`。
7. 目标实例的 `executionId` 没有在本 Turn 登记过：`InvalidParam`；已结束：`SteerNoActiveTurn`；没有 Steer 集合：`SteerNotSupported`。InProcess 查 `AgentExecutionRegistry`，Distributed 查 `execution_instance`（5.3）。
8. 内容校验与数量上限（`Execution:Steer:MaxPendingPerTurn`，按实例计数）沿用现有规则。

Agent Turn 与 Agentflow Turn 使用同一个顺序。不新增错误码。

**【修改】`InProcessTurnHost`**：Turn 结束后保留它的 `turnId` 与 `ITurnSteerReceiver`，到下一个 Turn 开始或 Host 释放为止，供第 3 步与第 5 步使用。保留的接收方已经关闭，只回答 `FindAccepted`。

**【新增】`AgentExecutionRegistry`**：InProcess Agentflow Turn 的 `ITurnSteerReceiver`，保存本 Turn 全部实例的 `executionId` → 节点信息、状态与 `SteerInbox`，以及本 Turn 已受理的全部 `steerId` → `executionId`。实例开始时登记；结束时把实例项标记为已结束并关闭它的 `SteerInbox`，实例项保留到 Turn 结束，第 7 步据此区分“实例已结束”（`SteerNoActiveTurn`）与“`executionId` 不属于本 Turn”（`InvalidParam`），结果与 Distributed 查 `execution_instance` 的 Closed 行相同。`SteerInbox` 的关闭与受理在同一把锁内完成，关闭后到达的新提交得到 `SteerNoActiveTurn`。实例失败或取消时剩余的输入以 `steer-returned` 交还，消息带 `executionId` 与 `nodePath`。`SteerInbox` 也实现 `ITurnSteerReceiver`，`executionId` 必须为空。

#### 5.3 【修改】Distributed

- 【新增】`DurableExecutionInstanceStore`：一次执行开始时经 `IExecutionWriteGuard` 在租约检查事务中按 `(turn_id, agentflow_node_id, activation_index)` 读取实例行。没有行时写入 Open 行（带当前的 `segment_index` 与实例输入 `input_json`），同一个事务读取并删除节点的模式请求，核对 `agent_id` 后把读到的模式写入 `requested_mode`（6.7）。已有行时是接管后再次到达这一次执行，先核对节点输入与 `input_json` 相同，再按 2.5 的表处理：沿用 `executionId`、`steerable` 与 `requested_mode`，行的 Open 或 Closed 状态保持不变，不读取模式请求。实例等待时写入 `checkpoint_json`（2.5）；实例完成时在一个事务中写入 `result_json` 并把行置为 Closed。从实例存档继续的实例同样不读取模式请求。
- 【修改】`DurableSteerInbox.TakePendingOrCloseAsync`：在租约检查事务中先锁定实例行，取走该实例的 Pending 行；没有时把实例行置为 Closed。
- 【修改】`DurableSteerStore.OfferAsync`：接受 Agentflow manifest，`executionId` 必填。授权检查之后先查 `execution_steer` 中同一个 `steerId`：已存在且 `turn_id`、`execution_id` 相同时直接返回已受理，不同时 `InvalidParam`；这一步在 Turn 终态与实例状态检查之前。不存在时，事务中先锁定实例行，在锁内以 `AsNoTracking` 重新读取后判断：不存在或不属于本 Turn 为 `InvalidParam`，Closed 为 `SteerNoActiveTurn`，`steerable = false` 为 `SteerNotSupported`；判断通过后写入带 `execution_id` 的 Steer 行再提交。关闭与受理因此在同一行锁上排队，每条 Steer 只有一个终态。
- 【修改】`DurableSteerStore.TakePendingAsync(turnId, executionId, stepIndex, segmentIndex)` 增加 `execution_id` 条件，仍在租约检查事务中置为 Delivered，同时写入 `segment_index`。`step_index` 写入这条输入加入模型输入时所在的 Step：模型调用之前取走的写当前 Step，`TakePendingOrCloseAsync` 取走的写下一个 Step。
- 【新增】重新执行时重建 Step 的输入。一个实例在分段中开始执行或从实例存档继续时，`DurableSteerInbox` 读取该实例 `segment_index` 等于当前分段、状态为 Delivered 的行。这些行由同一个分段的上一个 Worker 写入，或由本次运行在这个实例上一次等待之前写入；后一种已经随实例存档进入模型历史。读到的行按下面的规则重新加入：
  - 模型消息（`MessageId` 等于 `steerId`）已经在这次读到的模型历史中的行不再加入。
  - 其余的行在 `step_index` 对应的 Step 的模型调用之前，与新取走的 Pending 行一起按受理顺序加入模型输入，行的状态保持 Delivered。
  - 实例关闭之前（`TakePendingOrCloseAsync`）仍有没有加入的行时，把它们作为输入返回，实例继续执行。
  - `steer-delivered` 以原来的 `steerId` 再次写出，客户端按 `steerId` 识别，不重复显示。
- 上面的规则对 Agent Turn 相同，行按 `turnId` 读取，`execution_id` 为空。普通 Agent Turn 被接管后，已经记录为送达而模型没有收到的 Steer 同样重新加入。
- 实例失败时关闭实例行；终态提交关闭本 Turn 的全部实例行，并交还剩余的 Steer 行。
- 【修改】Agent manifest 的 `OfferAsync` 同样在授权检查之后、Turn 终态检查之前查询同一个 `steerId`：已存在且 `turn_id` 相同时直接返回已受理。

#### 5.4 送达后的消息与可接收判断

- 【修改】`SteerMessages.CreateUserMessage` 在实例作用域中带 `executionId`、`nodeId`、`nodePath`、`nodeName`。
- 【修改】`ExecutionInputCapabilities`：【删除】`ForAgentflow()`；【新增】`ForAgentflow(IEnumerable<EngineKind> engines, ExecutionProvider provider)`，任一引擎按 `ForEngine` 支持即为支持，否则返回原因 `No node in this Agentflow accepts input while it is running.`。
- 【修改】`ExecutionInputService`：`type=1` 接受可选的 `agentflowRevision`，取值规则与 permission-capabilities 相同：省略时使用已发布的 revision，小于等于 0 或用于 Agent 目标时 `InvalidParam`。经 `IAgentflowRevisionSnapshotReader.CreateRevisionSnapshotAsync` 取得该 revision 的快照，沿用 permission-capabilities 对嵌套图与协作块的遍历，收集 Agent 引擎后调用 `ForAgentflow`。编辑器以指定 revision 运行时，查询到的是正在运行的那个 revision。
- 【新增】`AgentNodes`：同一次遍历列出每个 Agent 节点的节点路径、节点名、`agentId`、是否支持模式、默认模式、是否接收 Turn 输入（6.7、6.8）。
- 运行期间以 `agent-execution-status.steerable` 为准，它与实例是否绑定 Steer 集合使用同一个判断。

### 6 【修改】客户端

#### 6.1 待回答请求

- `chat.tsx` 的 `pendingInteraction` 改为 `pendingInteractions`，按 `interactionId` 去重、按到达顺序保存。收到 `interaction-request` 加入；回答提交成功移除该项；`turn-finished`、清空对话、切换对话清空。
- `conversation-render-model.ts` 改为接收 `pendingInteractions`，每个 `user-input` 请求放回对应的工具调用位置，找不到时依次放在末尾。同一 Step 的两个问题同时显示，分别回答。
- 【修改】`matchesHumanInteractionCall` 在 `streamingScopeId`、`nodePath` 与 `callId` 之外同时匹配 `executionId`：请求来源（`source.executionId`）与消息的 `additionalProperties.executionId` 都存在时必须相等。同一个 Turn 中循环再次进入同一节点、SDK 再次使用同一个调用 ID 时，第二次的问题卡片放在第二次执行的工具调用上。普通运行的请求与消息都不带 `executionId`，匹配规则不变。
- `submitInteractionResponse` 按 `interactionId` 查找，`kind` 必须一致。
- 【新增】Distributed 中重新订阅后的恢复：服务端在订阅开始时补发仍待回答的 `interaction-request`（2.5），客户端按收到新请求的同一条路径处理，重建 `pendingInteractions`。补发的事件位置不大于已确认的 cursor，`execution-session.ts` 确认位置时 cursor 不后退；连接恢复而页面没有重新载入时，已有的请求按 `interactionId` 去重，不出现重复的卡片。`reply` 请求恢复后输入框回到回复模式（第 4 节）。
- Mobile 的 `native-workspace-provider.tsx` 与 `conversation-history.tsx` 做相同修改。

#### 6.2 执行实例状态

- 【修改】`agentflow-node-run-state.ts`：按 `executionId` 保存实例状态与未回答的 `interactionIds`；waiting 登记这批 ID，running 移除带回的 ID。顶层节点显示等待的条件：它自己或它内部的 HumanGate、计划审核在等待（`agentflow-node-status` 写在顶层节点上），或其下任一实例有未回答的请求。
- 【修改】识别正在执行的块成员时，按 `/` 取出 `nodePath` 的最后一个路径段，先把 `%2F` 还原为 `/`、把 `%25` 还原为 `%`，再去掉 `{nodeId}.` 前缀。客户端不自己连接节点路径：发给服务端的 `nodePath` 都取自服务端给出的值（`agentNodes`、`agent-execution-status`、`mode-status`）。
- 快照恢复时读取实例状态；请求的内容来自补发的 `interaction-request`（6.1）。

#### 6.3 `questions` 卡片

- 问题没有选项时只显示文字输入框；`allowOther = false` 时不显示“其他”。
- `secret = true` 时使用密码输入，提交后的结果区域显示掩码。
- 提交前做 3.4 的同样检查，不满足时提交按钮禁用。

#### 6.4 【新增】回复模式（A2A `reply`）

回复模式对 Agent 目标与 Agentflow 目标相同。下文的 `{nodeName}` 在 Agentflow 中是节点名，在普通 A2A Agent 的运行中是 Agent 名。

**Web 与 Desktop**

- 有未回答的 `reply` 请求时，composer 的发送按钮变为“回复 {nodeName}”，输入框上方显示 `payload.message`。提交时把输入框内容（文字、图片）组成 `AgwUserInput`，以 `HumanResponseCommand` 发送，`responseData = { input }`。
- 多个 `reply` 请求同时等待时，发送按钮左侧显示目标选择，默认是最早的请求。
- 一个请求的回复提交成功后，若仍有未回答的 `reply` 请求，保持回复模式并切换到其中最早的一个；没有时回到普通模式。
- Queue 与 Steer 仍可从菜单选择。停止按钮行为不变。

**Mobile**

- 【修改】`chat-native` 的 composer 在执行期间仍禁用普通提交；有未回答的 `reply` 请求时启用回复模式：输入框上方显示 `payload.message`，可以输入文字并经现有 `image-picker.ts` 添加图片，发送按钮为“回复 {nodeName}”，提交方式与 Web 相同。
- 多个 `reply` 请求同时等待时，输入框上方显示目标切换，默认是最早的请求。
- 回复提交成功后按剩余的未回答 `reply` 请求决定：仍有时保持回复模式并切换到其中最早的一个；没有时回到禁用状态，直到 Turn 结束或出现新的 `reply` 请求。

#### 6.5 Steer 目标

- 目标列表：`agent-execution-status` 中状态为 running 或 waiting 且 `steerable = true` 的实例。【修改】Agentflow 运行期间 Steer 是否可用只看目标列表：列表非空时可用，为空时 Steer 选项置灰，原因为 `No running agent accepts input right now.`。能力查询的 `supportsSteer` 不参与运行期间的判断；活动实例报告 `steerable = true` 时，即使查询结果来自发布之前的 revision，Steer 也可用。
- 只有一个目标时自动使用，主按钮旁显示“→ {nodeName}”；多个目标时显示下拉框，项目显示 `nodeName` 与所在路径，默认是最近开始的实例。所选实例结束后回到默认值。
- `ExecutionSessionManager.submit(submission, mode, options?: { executionId; nodeName; nodePath })`，`SteerRecord` 保存这些字段，重连重发沿用原 `steerId` 与原目标；服务端按 5.2 第 5 步把重发识别为已受理。
- 【修改】`handleSteerFailure`：Agentflow 的 Steer 被 `SteerNoActiveTurn` 拒绝（目标实例已结束）时，不加入普通队列，经 `onSteerRejected` 把文字与图片放回输入框，并带回原目标的 `nodePath` 与 `nodeName`。Agent Turn 的现有规则不变。
- 【修改】Agentflow 中收到 `steer-returned` 时同样放回输入框并带回原目标，不转为队首的 Queue 条目；Queue 会从 Input 节点开始新的 Turn，与用户指向某个节点的意图不同。
- 放回的内容在输入框上方显示“未送达 {nodeName}（已结束）”。此时若有同一 `nodePath` 的实例正在运行（例如循环再次进入），Steer 目标默认选中它；用户也可以改选其他目标、改用 Queue，或直接修改内容。

#### 6.6 保密回答不进入通信事件

- 【修改】`ExecutionSession` 保存本会话收到的 `interaction-request`（按 `interactionId`），回答提交或请求结束后移除。
- `submitHumanResponse` 交给 Hub 的参数是原值。交给通信观察者（`ExecutionTrafficObserver.request`）之前，执行会话按 `response.interactionId` 找到已登记的请求：请求为 `questions` 且有 `secret = true` 的问题时，副本中这些问题的 `responseData.answers[问题]` 替换为 `******`，`responseData.annotations[问题]` 的 `notes` 与 `preview` 同样替换为 `******`。备注会作为 `user_note` 交给 Codex，与答案按同一规则处理。
- 所有提交入口（问题卡片、Desktop 扩展 `execution-service.ts` 的 `respond`、Mobile）都经过同一个执行会话，不需要调用方传入遮蔽信息。
- 找不到已登记请求的回答（请求已结束）按原样交给 Hub，副本中 `responseData` 整体替换为 `******`。

#### 6.7 【新增】节点模式选择

- 【修改】`GET /api/agents/input-capabilities?type=1` 的 `agentNodes` 中，`supportsMode = true` 的节点可以选择模式。判断规则与普通 Agent 的 `/mode_set` 命令建议相同：按 Agent 与 Project 的工具值解析结果判断是否含有 Mode 工具块。请求带可选的 `projectId`（缺省时使用默认 Project）。这份结果只取决于目标、revision 与 Project：
  - 【修改】响应新增 `agentflowRevision`，给出这次计算使用的 revision；请求省略 revision 时它是当前已发布的 revision。
  - `ChatHttpClient.fetchInputCapabilities` 的缓存键为服务端地址、目标类型、目标 Id、响应中的 `agentflowRevision`、`projectId`。请求带明确的 revision 时先读取缓存；请求省略 revision 时每次都向服务端查询，再按响应中的 revision 写入缓存，发布新的 revision 之后不会读到旧 revision 的结果。
  - Turn 开始时（`turn-start` 带 `agentflowRevision`），客户端用这个 revision 查询，节点模式菜单、节点权限菜单与输入框建议使用正在运行的 revision 的 `agentNodes`。
  - `chat.tsx` 与 Mobile 的查询键加入同样的值。
- 【新增】`GET /api/agents/agentflow-node-modes?conversationId=&agentflowId=`：返回这个对话中指定流程各节点尚未应用的模式选择（节点路径与模式），读取 `agentflow_node_mode_request` 中 `agentflow_id` 相同的行。结果属于具体对话，客户端不缓存：打开或切换对话时读取，之后由本对话的 `mode-status` 消息更新（`pending = true` 记下该节点的选择，`pending = false` 清除）。切换对话后显示的是新对话自己的选择。
- 【修改】`SetModeCommand` 新增 `nodePath`、`agentflowId` 与 `agentflowRevision`。Agentflow 目标必须带 `nodePath` 与 `agentflowId`（根 Agentflow），`agentflowRevision` 可选，取值规则与 `ExecCommand.agentflowRevision` 相同：省略时使用已发布的 revision；`agentId` 为该节点的 Agent。Agent 目标这三项必须为空。命令自己带有目标流程，连接还没有受理过 Turn（`_target` 为空）时也可以保存选择。
- 【修改】`ExecutionConnectionContext.SetModeAsync`：Agentflow 目标的请求经写入检查后，由 `AgentflowNodeModeService` 校验：`agentflowId` 属于当前用户；该 revision 的快照中 `nodePath` 是一个 Agent 节点（含协作块成员与嵌套 Workflow 的内部节点），它引用的 Agent 等于 `agentId`，并且支持模式（与 `agentNodes.supportsMode` 相同的判断）。任一项不成立时返回 `InvalidParam`。校验通过后以 `{agentflowId:N}:{节点路径的散列}` 为节点会话键，按 `(对话, 节点会话键)` 写入 `agentflow_node_mode_request`（同时保存 `agentflow_id`、`node_path` 与 `agent_id`），覆盖该节点之前的选择，然后写出带 `nodePath` 与 `pending = true` 的 `mode-status`。两个流程在同一个路径引用同一个 Agent 时，两者的节点会话键不同，选择互不影响。选择不随 Turn 受理清空，也不随连接断开丢失。
- 应用时机：新的执行实例开始时（2.1 第 1 步分配新的 `executionId`）读取并删除该节点的请求。请求中保存的 `agent_id` 等于节点现在引用的 Agent 时，把模式作为 `AgentExecutionInput.RequestedMode` 交给执行核心，由它在第一个 Step 之前调用 `IAgentRuntimeFactory.SetModeAsync`（1.1），模式随会话保存。`agent_id` 不相等时（新的 revision 更换了这个节点的 Agent）只删除请求，不应用。Distributed 中读取、删除与写入 `execution_instance.requested_mode` 在同一个租约检查事务中完成（5.3）。
- 请求只应用这一次：
  - 本 Turn 没有执行该节点时，请求保留到它下一个新的执行实例。
  - 同一 Turn 中循环再次进入时请求已经删除，不会覆盖 Agent 经 `mode_set` 修改后的模式。
  - 从实例存档继续的实例不读取请求。用户在节点等待审批或等待回复时选择 plan，Distributed 中继续这个实例时为同一个 `executionId` 重建运行实例，这次选择仍留在表中，到该节点下一个新的执行实例开始时应用。
  - Worker 接管后重新执行的实例使用 `requested_mode`，不读取它开始之后保存的选择。
- 正在运行或等待中的实例不受新选择影响，与普通 Agent“活动 Turn 结束后应用”的规则相同。
- 普通 Agent Turn 的选择经同一个 `AgentExecutionInput.RequestedMode` 应用，InProcess 与 Distributed 相同（1.1）。
- 执行实例开始时写出带 `nodePath` 的 `mode-status`（`pending = false`），给出实际使用的模式。
- Web 与 Desktop 的 `chat-input-toolbar.tsx`：`agentNodes` 中有 `supportsMode = true` 的节点时，菜单中显示“节点模式”，列出这些节点及其模式，每项可以切换 plan 与 execute。显示规则：本对话有尚未应用的选择时显示它并标记“下次执行时生效”；否则显示该节点最近一次 `mode-status` 的模式，没有时显示默认模式。
- 【修改】Mobile 的 `chat-native` `composer.tsx`：在现有 Plan mode 行的位置，Agentflow 目标显示“节点模式”行，进入后列出同一组节点，每项的切换与显示规则与 Web 相同。

#### 6.8 【新增】输入框建议

输入框的 `/` 建议与“+”菜单中的 Skills、Tools 按输入的接收方提供。来源仍是 `GET /api/agents/suggestions?agentId=&projectId=`，每个 Agent 的结果与它作为普通目标时相同：System Agent 返回 Skills 与 Tools，Claude Code 为 `claudeCode`，其他外部引擎为 `unsupported`。

- 【修改】`getAgentSuggestionQueryParams` 返回接收方的查询参数列表：
  - Agent 目标：一项，规则不变。
  - Agentflow 目标，输入作为 Steer 发送：接收方是目标实例，`agentId` 使用它的 `agent-execution-status.agentId`。
  - Agentflow 目标，输入开始新的 Turn（空闲时发送或 Queue）：接收方是 `agentNodes` 中 `receivesTurnInput = true` 的节点，每个节点一项。
  - 回复模式（A2A `reply`）：接收方是 A2A 节点，结果为 `unsupported`，与普通 A2A Agent 相同。
- 【新增】`receivesTurnInput` 由 `ExecutionInputService` 在遍历节点时计算，不计算边上的条件：从没有入边的节点出发沿边向后；经过 Input、PromptAdapter、HumanGate、CheckpointMarker 时继续；到达 Agent 节点时把它作为接收节点并停止；到达协作块时把它的全部 Agent 参与成员作为接收节点并停止；到达嵌套 Workflow 时对子流程按同一规则计算，节点路径加上父路径；到达 ClearMessages 与 Output 时停止。
- 显示：只有一个接收方时，`/` 列表与“+”菜单和普通 Agent 相同。多个接收方时条目按节点名分组，每组的内容是该节点 Agent 的建议；选择后写入输入框的文字与普通 Agent 相同。
- 接收方随输入方式、Steer 目标与 Turn 的开始和结束变化，列表随之重新计算；查询沿用现有按 `(projectId, agentId)` 的查询键。
- Mobile 的 `native-workspace-provider.tsx` 使用同一个 `getAgentSuggestionQueryParams`，分组显示规则相同。

#### 6.9 【新增】权限模式选择

- Agentflow 目标的权限模式选择器分为两部分：
  - Turn 的权限模式：列出 `permission-capabilities` 返回的 `supportedPermissionModes`，规则与现有选择器相同。
  - 【新增】节点权限菜单：列出 `agentNodes` 中的每个 Agent 节点，每个节点的选项是它自己的 `supportedPermissionModes`，与该 Agent 作为普通目标时选择器列出的相同；只支持一种模式的节点显示该模式与 `reason`，不可切换。节点没有选择时显示“跟随 Turn”与 Turn 的权限模式。
- 节点的选择保存在 `chat.tsx` 的 `nodePermissionModes` 状态中，与 Turn 的权限模式保存在同一处。每一项带 `agentflowId`、`nodePath`、`agentId` 与 `permissionMode`，以 `(agentflowId, nodePath)` 为键；随执行设置（`SettingCommand`）发给服务端，修改时发送带这三个标识的 `SetPermissionModeCommand`。`permission-status` 的 `nextNodePermissionModes` 更新这份状态。
- 菜单只显示当前目标流程的选择：`agentflowId` 等于当前流程、`agentId` 等于 `agentNodes` 中该节点的 Agent。在同一个对话中从流程 A 切换到流程 B 时，为 A 的 `review` 节点选择的模式不显示在 B 的 `review` 节点上，服务端也不会把它用于 B（1.5）。
- 客户端按当前 revision 的 `agentNodes` 整理当前流程的选择：节点路径不在列表中、`agentId` 与节点的 Agent 不同，或选择的模式不在该节点的 `supportedPermissionModes` 中时，删除这一项。其他流程的选择保留，切换回去时仍然有效。
- System Agent 与 Codex 在同一个流程中：Turn 的权限模式只有 `Full access` 可选；用户在节点权限菜单中为 System 节点选择 `Always ask`，Codex 节点显示 `Full access`。
- 受理返回按节点校验的 `InvalidParam` 时，错误消息带节点名，显示在现有的发送失败提示中。
- 运行期间，节点使用的权限模式来自 `agent-execution-status.permissionMode`，显示在该节点的状态旁。
- Web 与 Desktop 在 `chat-input-toolbar.tsx`，Mobile 在 `chat-native` 的 `composer.tsx`，规则相同。

### 7 可观测性

- 日志：执行实例开始、等待、继续、完成带 `TurnId`、`ExecutionId`、`NodePath`、`Engine`；Steer 的受理、送达、交还带 `SteerId` 与 `ExecutionId`；Codex 提问桥接带 `InteractionId`、`ItemId`；A2A 等待回复带 `InteractionId` 与远端 `TaskId`，放弃远端 Task 带 `TaskId` 与 `tasks/cancel` 的结果；节点模式请求带 `NodePath` 与模式；接管后沿用实例带 `ExecutionId`、`NodePath`、`ActivationIndex` 与 `LeaseEpoch`；重新加入已送达的 Steer 带 `SteerId`、`ExecutionId` 与 `SegmentIndex`；返回等待句柄与回应它带 `ExecutionId` 与 `NodePath`；Distributed 中继续已答齐的实例带 `ExecutionId` 与 `SegmentIndex`；节点入口排队与取出带 `NodePath` 与队列长度；命名存档恢复时重建实例带原来与新的 `ExecutionId` 及恢复点的类型；节点模式请求因 Agent 更换而没有应用带 `NodePath` 与两个 `AgentId`；运行实例的复用或重新创建带 `NodePath`、原因与节点权限版本；实例再次进入等待后分段结束带 `ExecutionId` 与 `SegmentIndex`；接管后核对输入不相同带 `NodePath`、`ActivationIndex` 与 `ExecutionId`；沿用已保存的 manager 响应带块的 `NodePath`、`SegmentIndex` 与调用次序；沿用上一个 Worker 登记的流程请求带 `NodeId` 与 `InteractionId`；计划审核的请求与回答带 `InteractionId` 与块的 `NodePath`；放弃已经回答而尚未发送的回复带 `InteractionId` 与远端 `TaskId`；命名存档恢复时删除原生会话记录带 `NodePath`、引擎与原因（有未结束实例，或存档之后执行过）；Distributed 拒绝不支持的引擎带 `NodePath` 与引擎；嵌套 Workflow 与块内部的流程请求带请求来源的 `NodePath`、端口与 `InteractionId`；重新订阅时补发请求带 `TurnId` 与补发的数量；A2A 回复的核对带 `InteractionId`、远端 `TaskId`、回复的 `MessageId` 与核对的结论；沿用已保存的 Output 摘要带 `NodePath`、`SegmentIndex` 与调用次序；Codex 的 thread 分支带 `NodePath`、原 thread、`beforeTurnId` 与新的 thread。保密答案不写入日志。
- 指标：`agw_steer_total{engine, outcome, runtime_type=agent|agentflow}`；Pending 到终态的耗时直方图增加相同标签。

## 接口文档

### 基础信息

- 认证与授权：沿用 Hub 认证与管理 API 认证。
- 管理 API 使用 Bens.Results 信封，标识放在 query。
- Hub 协议：`DispatchCommand(AgentRunCommand)`，输出 `ReceiveMessage(AgwMessage)`。
- 【修改】命令、消息与接口中的 `nodePath` 都是名词解释中的节点路径：各级路径段编码后以 `/` 连接。节点 ID 不含 `%` 与 `/` 时取值与现有的相同；顶层节点 `left/coding` 的路径是 `left%2Fcoding`。客户端使用服务端给出的值。

### 接口列表

**【修改】Hub 命令 `SteerCommand`**

```json
{
  "type": "SteerCommand",
  "conversationId": "0197f0c2-0000-7000-8000-000000000001",
  "turnId": "0197f0c2-0000-7000-8000-000000000002",
  "steerId": "0197f0c2-0000-7000-8000-000000000003",
  "executionId": "0197f0c2-0000-7000-8000-000000000020",
  "input": { "contents": [{ "type": "text", "text": "migration 两份都生成" }] }
}
```

`executionId`：Agentflow Turn 必填，Agent Turn 省略。成功返回表示已受理；错误见 5.2。

**【修改】Hub 命令 `SetModeCommand`**

```json
{
  "type": "SetModeCommand",
  "agentId": "0197f0c2-0000-7000-8000-000000000030",
  "mode": "plan",
  "agentflowId": "0197f0c2-0000-7000-8000-000000000040",
  "agentflowRevision": 3,
  "nodePath": "left/coding"
}
```

`agentflowId` 与 `nodePath`：Agentflow 目标必填，Agent 目标省略。`agentflowRevision`：可选，省略时使用已发布的 revision。`agentflowId` 不属于当前用户、`nodePath` 在该 revision 中没有对应的 Agent 节点、节点引用的 Agent 与 `agentId` 不同或不支持模式时返回 `InvalidParam`。

**【修改】Hub 命令 `SetPermissionModeCommand`**

```json
{
  "type": "SetPermissionModeCommand",
  "permissionMode": "alwaysAsk",
  "agentflowId": "0197f0c2-0000-7000-8000-000000000040",
  "nodePath": "review",
  "agentId": "0197f0c2-0000-7000-8000-000000000031"
}
```

`agentflowId`、`nodePath`、`agentId`：三项都带时设置该节点的权限模式，`permissionMode` 为空表示清除该节点的选择；三项都省略时设置 Turn 的权限模式，行为不变；只带其中一部分时返回 `InvalidParam`。

**【修改】Hub 命令 `SettingCommand` 的执行设置**：新增 `nodePermissionModes`，Agent 目标省略：

```json
[
  {
    "agentflowId": "0197f0c2-0000-7000-8000-000000000040",
    "nodePath": "review",
    "agentId": "0197f0c2-0000-7000-8000-000000000031",
    "permissionMode": "alwaysAsk"
  }
]
```

列表可以含有多个流程的选择；一个 Turn 只使用 `agentflowId` 等于它的根 Agentflow、`agentId` 等于节点现在引用的 Agent 的项。每一项的权限版本由服务端维护，不出现在命令与 `permission-status` 中：服务端把收到的列表与现有的列表逐项核对，只有发生变化的项得到新的版本。

**【修改】消息 `permission-status`**：`additionalProperties` 新增 `activeNodePermissionModes` 与 `nextNodePermissionModes`，结构与执行设置的 `nodePermissionModes` 相同，含义与现有的 `activePermissionMode`、`nextPermissionMode` 对应。

**【修改】消息 `mode-status`**：节点的状态在 `additionalProperties` 增加 `nodePath` 与 `pending`。`pending = true` 表示请求已保存、尚未应用；`pending = false` 表示执行实例实际使用的模式。

**【修改】消息 `steer-returned`**：Agentflow 中增加 `executionId` 与 `nodePath`。

**【新增】消息 `agent-execution-status`**：字段见 2.3。只在 Agentflow Turn 中为节点执行实例写出；属于控制消息，`stream = false` 时即时发送。

**【修改】消息 `agentflow-node-status`**：waiting 与回答后的状态只为 HumanGate（含嵌套 Workflow 内部的）与 Magentic 块的计划审核写出，`nodeId` 为收到请求的顶层节点。

**【修改】`interaction-request`：嵌套 Workflow 中的 HumanGate**

结构与顶层 HumanGate 的请求相同。`nodeId` 为包含它的顶层节点，`nodePath` 为关卡的节点路径，`nodeName` 为关卡的节点名：

```json
{
  "kind": "workflow-gate",
  "interactionId": "0197f0c2-0000-7000-8000-000000000051",
  "source": { "nodeId": "review-flow", "nodePath": "review-flow/choose", "nodeName": "Choose" },
  "prompt": "Human approval is required to continue.",
  "choices": [{ "choiceId": "accept", "label": "Accept" }, { "choiceId": "rework", "label": "Rework" }],
  "allowResponseText": false,
  "inputPreview": "审核结论……"
}
```

**【修改】`agentflow-checkpoint` 消息与 Hub 方法 `GetAgentflowCheckpoints`**：存档标记新增 `nodePath`。嵌套 Workflow 中的标记，`nodeId` 为包含它的顶层节点，`nodePath` 为标记的节点路径；顶层标记的 `nodePath` 等于 `nodeId`。

**【修改】`SubscribeTurnCommand`**：命令的字段不变。cursor 不为空时，服务端在送出 cursor 之后的事件之前，先补发仍待回答的 `interaction-request` 事件，消息 ID 与 Turn 位置和原事件相同，位置不大于 cursor（详细设计 2.5）。

**【新增】`interaction-request`：计划审核**

Magentic 块开启计划审核时发出，使用现有流程关卡请求的结构，`nodePath`、`nodeName` 为块的节点路径与块名，`nodeId` 为收到请求的顶层节点（块在顶层时是块自己）：

```json
{
  "kind": "workflow-gate",
  "interactionId": "0197f0c2-0000-7000-8000-000000000050",
  "source": { "nodeId": "research", "nodePath": "research", "nodeName": "Research team", "toolName": "RequestPlanReview" },
  "prompt": "Review the plan for Research team.",
  "choices": [{ "choiceId": "approve", "label": "Approve" }, { "choiceId": "revise", "label": "Revise" }],
  "allowResponseText": true,
  "inputPreview": "1. 收集资料……"
}
```

回答带 `choiceId`；选择 `revise` 时 `responseText` 必填，为空返回 `InvalidParam`。字段名以 `InteractionMessageMapper` 对流程关卡请求的现有投影为准，本设计只新增这一种来源。

**【修改】Hub 方法 `GetAgentflowNodeStatuses`**：返回值新增执行实例状态列表，每项为 `executionId`、`nodeId`、`nodePath`、`nodeName`、`activationIndex`、`agentId`、`status`、`steerable`、`permissionMode`、未回答的 `interactionIds`。

**【修改】`interaction-request` 的 `questions` 载荷**

```json
{
  "questions": [
    {
      "id": "migration",
      "header": "Migration",
      "question": "是否生成 SQLite 和 PostgreSQL 的 migration？",
      "options": [{ "label": "确认生成两份 migration", "description": "" }, { "label": "先完成其余实现", "description": "" }],
      "multiSelect": false,
      "allowOther": true,
      "secret": false
    }
  ]
}
```

`id`、`allowOther`、`secret` 可选，默认分别为空、true、false；`ask_user_question` 不写这三个字段。`options` 可以为空数组。

**【新增】`interaction-request`，`inputKind = "reply"`**

请求载荷 `{ "message": "<远端最后一条 Agent 文字>" }`，来源带 `executionId`、`toolName = "agw_user_reply"`、`callId`；节点的请求另带 `nodeId`、`nodePath`、`nodeName`，普通 A2A Agent 的请求不带节点字段。回答：

```json
{
  "kind": "user-input",
  "interactionId": "0197f0c2-0000-7000-8000-000000000010",
  "cancelled": false,
  "responseData": { "input": { "contents": [{ "type": "text", "text": "见截图" }, { "type": "image", "uri": "data:image/png;base64,..." }] } }
}
```

字段名以 `InteractionMessageMapper` 与 `AgwUserInput` 的现有投影为准，本设计只新增 `inputKind` 取值与载荷。

**【修改】`GET /api/agents/input-capabilities`**

- 查询：`type`（0 为 Agent，1 为 Agentflow）、`id`、【新增】可选 `agentflowRevision`（只用于 `type=1`，省略时为已发布的 revision，小于等于 0 或用于 `type=0` 时 `InvalidParam`）、【新增】可选 `projectId`（省略时使用默认 Project）。
- `type=1` 响应（解包后）：

```json
{
  "supportsSteer": true,
  "reason": null,
  "agentflowRevision": 3,
  "agentNodes": [
    {
      "nodePath": "left/coding",
      "nodeName": "coding",
      "agentId": "0197f0c2-0000-7000-8000-000000000030",
      "supportsMode": true,
      "defaultMode": "execute",
      "receivesTurnInput": true
    }
  ]
}
```

- 【新增】`agentflowRevision`：这次计算使用的 revision；请求省略 revision 时是当前已发布的 revision。客户端按它写入缓存（6.7）。
- `type=0` 时 `agentNodes` 为空数组、`agentflowRevision` 为空，普通 Agent 的模式选项沿用命令建议。

**【新增】`GET /api/agents/agentflow-node-modes`**

- 查询：`conversationId`、`agentflowId`（根 Agentflow）。只返回当前用户在这个对话中、属于这个流程的行，外来或不存在的对话返回空数组。
- 响应（解包后）：

```json
[{ "nodePath": "left/coding", "mode": "plan" }]
```

**【修改】`GET /api/agents/permission-capabilities`**

- 查询参数不变。`type=1` 的顶层字段不变（可以作为 Turn 权限模式的取值），【新增】`agentNodes`，列出每个 Agent 节点自己支持的权限模式。System Agent 节点 `review` 与 Codex 节点 `coding` 组成的流程：

```json
{
  "supportedPermissionModes": ["fullAccess"],
  "supportsNoTools": false,
  "reason": "The current Codex SDK integration supports Full access only.",
  "agentNodes": [
    {
      "nodePath": "review",
      "nodeName": "review",
      "agentId": "0197f0c2-0000-7000-8000-000000000031",
      "supportedPermissionModes": ["fullAccess", "alwaysAsk", "allowSameArguments"],
      "supportsNoTools": true,
      "reason": null
    },
    {
      "nodePath": "coding",
      "nodeName": "coding",
      "agentId": "0197f0c2-0000-7000-8000-000000000030",
      "supportedPermissionModes": ["fullAccess"],
      "supportsNoTools": false,
      "reason": "The current Codex SDK integration supports Full access only."
    }
  ]
}
```

- `type=0` 时 `agentNodes` 为空数组。

**【修改】Agentflow 定义的读写接口**

- Magentic 块（`AgentflowDefinitionDto` 中的块定义）新增 `managerModelProviderId`（必填）与 `managerInstructions`（可空）；块成员【删除】`isManager`。
- 保存时 Magentic 块缺少 `managerModelProviderId` 报告问题 `block-manager-invalid`；模型配置不存在或对当前用户不可见时按 Output 摘要模型的现有规则报告。
- 后端接口变化后运行 `pnpm gen:api`。

## 测试计划

### 一致性验收

用同一份 Agent 定义与同一组操作，分别以四种位置运行：普通 Agent、单个顶层节点、Concurrent 协作块成员（与另一个成员并行）、嵌套 Workflow 的内部节点。对 System Agent、Codex、Claude Code、Pi、A2A、ACP 中各环境可用的引擎逐一执行。每种位置核对：

| 操作 | 核对项 |
| --- | --- |
| 同一 Step 发出两个 `ask_user_question` | 用户回答前两个请求同时可见；两个回答都到齐后实例继续 |
| 运行中对该实例 Steer | 只有该实例收到；模型最后一轮输出期间到达时，实例继续执行后才完成；下游只收到最终响应 |
| 连续两个 Turn 运行同一位置 | 第二次继续第一次的原生会话（Codex thread、Claude Code session、Pi session、ACP sessionId）；InProcess 中外部进程没有重新启动 |
| ACP 服务不声明 `session/resume` 与 `session/load`，InProcess 连续两个 Turn | 只有一次 `session/new`，第二个 Turn 在同一个 session 中继续 |
| 连续两个 Turn 运行同一位置的 System Agent | 第二次的模型历史只含这个位置的对话 |
| 启用用户记忆的外部 Agent | 每个执行实例的第一条请求带用户记忆与附加目录说明 |
| 为 System Agent 选择 `AlwaysAsk` | 工具调用逐次请求审批；流程中另有 Codex 节点时结论相同 |
| 为 Codex 选择 `AlwaysAsk` | 受理返回 `InvalidParam`，消息相同；流程中的消息另带节点名 |
| A2A 远端进入 `input-required`，交互式运行 | Turn 保持运行并显示回复请求；回复继续同一个 TaskId；等待期间停止 Turn，远端立即收到 `tasks/cancel`，之后的输入开始新的 Task |
| A2A 远端进入 `input-required`，无人值守 | 本次执行结束，下一次输入继续同一个 TaskId |
| 工作目录不存在时运行 A2A Agent | 运行完成，目录没有被创建 |
| 输入框输入 `/` | 列出该 Agent 的 Skills 与 Tools（节点是 Turn 输入的接收节点或 Steer 目标时） |
| 用户在运行前选择 plan | 该位置的执行使用 plan，之后的 Turn 从会话恢复；InProcess 与 Distributed 相同 |
| Agent 调用 `mode_set` 切换到 plan | 下一个 Turn 从会话恢复 plan |
| 对启用 Summary 的 Agent 开启 ResultOnly | 两种入口都拒绝提问、Steer 不可用，客户端只显示该 Agent 的 Result；流程没有 Output 摘要时结论相同 |
| 配置 `ResponseSchema` 的 System Agent 输出 `{"status":"approved"}`，运行中 Steer 改为 rejected | 节点后的 `result` 条件分支按 rejected 选择；普通运行的 Result 也是 rejected |
| 在 `Agent.Extra` 关闭 Codex 的 `default_mode_request_user_input` | 两种入口都不追加节点提问说明，Codex 不发出提问 |
| 实例完成 | 最终结果在实例完成后才交给下游（节点）或写出 `turn-finished`（普通运行） |

额外场景：

- Concurrent 协作块：对成员 A Steer 时成员 B 不会取走；循环再次进入同一节点时，前一个实例的 Steer 不会被新实例取走。
- Handoff 协作块：成员 A 调用交接工具后，成员 B 接着执行。
- 同一个子流程被父流程的 `left` 与 `right` 引用：两个位置各自跨 Turn 恢复自己的会话，互不继续对方的会话；两个位置的 System Agent 互相读不到对方的模型历史。
- 循环再次进入同一节点，两次执行的审批请求使用同一个 SDK 请求 ID：第二次的请求正常登记并得到回答。
- 一个流程中有两个启用用户记忆的 Codex 节点并行运行：两个节点的第一条请求都带用户记忆。
- System Agent 与 Codex 在同一个流程中：Turn 的权限模式只有 `FullAccess` 可选；用户在节点权限菜单中为 System 节点选择 `AlwaysAsk` 后，System 节点逐次审批，Codex 节点按 `FullAccess` 运行。把 Turn 的权限模式经命令设置为 `AlwaysAsk` 且 Codex 节点没有选择时，受理返回 `InvalidParam`。
- “启用摘要的 Agent → 未启用摘要的 Output”开启 ResultOnly：客户端只显示该 Agent 的 Result。
- `A → B → Output` 开启 ResultOnly，A 启用摘要：A 的正文不作为 B 的输入显示给客户端；B 的模型输入包含 A 的全部最终响应。
- A、B 并行，C 只依赖 B，A 提问并等待：用户回答 A 之前 C 已经开始执行。InProcess 中 A 分别使用 System Agent（审批批次）、Claude Code（`AskUserQuestion`）与 A2A（`reply`）；Distributed 中 A 分别使用 System Agent 与 A2A。
- 节点 A 等待回答期间，另一个分支的输出到达 A，第二次执行也会提问：用户回答第一个问题后，A 的下游在第二个问题得到回答之前已经收到第一次执行的结果；第二次执行在这之后开始，执行序号加一。InProcess 与 Distributed 各验证一次。
- 一次等待只产生一个 Workflow 请求：节点提问、A2A 节点等待回复时，`AgentflowTurnExecutor` 各只收到一个 `agw_execution_wait` 的 `RequestInfoEvent`，没有因为无法映射的请求而失败。
- Distributed 中 A 提问后 B 还要执行很久：A 的请求在提问时就写出并可以回答；回答后 A 在 B 执行期间继续并完成，A 的结果在 B 所在的 Superstep 结束后交给下游。
- A 等待用户时另一个分支经过 `CheckpointMarker` 并记录存档，用户停止 Turn 后从这个存档恢复：A 的问题在新的 Turn 中重新出现，回答后 A 继续执行，流程完成。InProcess 中 System Agent（从实例存档继续）、Claude Code（重新执行）与 A2A（重新执行并开始新的 Task）各验证一次；Distributed 中 System Agent 与 A2A 各验证一次。
- Turn 使用 `AlwaysAsk`，System 节点选择 `AllowSameArguments`：批准一次工具调用后，这个节点以相同参数再次调用同一个工具时不再询问，InProcess 与 Distributed 相同；该 Agent 单独以 `AllowSameArguments` 运行时结论相同。
- 同一个对话先运行流程 A 并为它的 `review` 节点选择 `FullAccess`，再运行流程 B（也有 `review` 节点，Turn 使用 `AlwaysAsk`）：B 的 `review` 节点使用 `AlwaysAsk`，菜单不显示 A 的选择；切换回 A 时选择仍在。
- 流程中有 System 节点 A 与不支持 `session/resume`、`session/load` 的 ACP 节点 B：修改 A 的节点权限后再次运行，B 没有调用 `session/new`，继续原来的 session。
- A2A 节点 A 等待 `reply`，节点 B 的问题已经答齐、执行处于 Running 时用户停止 Turn：A 的远端 Task 收到 `tasks/cancel`。另一个分支失败使流程结束时结论相同。
- 流程发布新的 revision，旧 revision 只含 A2A 节点，新 revision 增加一个 System 节点：发布后不刷新页面直接运行，节点运行期间 Steer 可用。
- A2A 远端进入 `auth-required`：两种入口都不显示回复请求，本次执行结束，下一次输入继续同一个 Task。
- `stream = false` 运行流程：节点完成之前客户端已经收到 `agent-execution-status(running)`，Steer 目标可见，发送的 Steer 被受理并送达。
- 同一个 Turn 中循环两次进入同一节点，两次都提问并使用同一个调用 ID：第二次的问题卡片显示在第二次执行的工具调用上。
- 只含 A2A 节点的流程在工作目录不存在时运行：流程完成，目录没有被创建。A2A 节点之后有 Codex 节点、工作目录不可用时：A2A 节点完成，Codex 节点失败。
- 新连接还没有受理过 Turn 时为流程的节点选择 plan：选择被保存，该节点第一次执行使用 plan。两个流程在路径 `coding` 引用同一个 Agent：为其中一个流程选择 plan，另一个流程不受影响。
- 为节点选择 plan 之后发布新的 revision，把该节点换成另一个 Agent：新节点的第一次执行不应用这个选择，请求被删除。
- InProcess 中 Steer 送达后目标实例与整个 Turn 相继结束，客户端用同一 `steerId` 重发：得到已受理。
- 向已经结束的实例首次发送 Steer：InProcess 与 Distributed 都返回 `SteerNoActiveTurn`，内容回到输入框。
- Distributed 中节点等待审批时用户选择 plan：回答审批后本实例的模式不变，该节点下一个新的执行实例使用 plan。
- Distributed 中 Worker 在节点首次等待之前中断，另一个 Worker 接管：重新执行的实例 `executionId` 不变，已受理的 Steer 送达它。
- Distributed 中 `coding` 在同一个分段执行两次，第一次已经完成，第二次已受理一条 Steer，此时 Worker 中断：接管后第一次调用使用第一次的 `executionId` 并直接返回保存的结果，这个实例保持已结束，对它首次发送 Steer 得到 `SteerNoActiveTurn`；第二次调用使用第二次的 `executionId` 并收到那条 Steer。同一个路径上始终只有一个可以接收 Steer 的实例。
- Distributed 中 Steer 已经记录为 Delivered、模型还没有收到输入时 Worker 中断：接管后这条 Steer 在同一个 Step 重新加入模型输入。普通 Agent Turn 与节点各验证一次。
- A2A 节点等待回复时停止 Turn：远端立即收到 `tasks/cancel`；之后的 Turn 没有经过这个节点时，远端已经收到这次取消；再次经过这个节点的输入开始新的 Task。InProcess 与 Distributed、普通 A2A Agent 与节点各验证一次。
- InProcess 中 A2A 实例等待回复时进程结束：同一个会话上下一次执行在发送输入之前对原 Task 调用 `tasks/cancel`。
- 编辑器运行尚未发布的 revision，它比已发布的 revision 多一个 System 节点：Steer 可用，节点模式菜单列出这个节点。
- 两个对话使用同一个流程：在对话 A 为节点选择 plan，切换到对话 B 不显示这个选择。
- 两个节点各需 17 批审批：两种入口都能完成，第 33 批不会因为共享集合失败。
- Magentic 协作块：manager 由块配置的模型创建，不出现在 Steer 目标与节点模式、节点权限菜单中；块的每个成员都是执行实例，可以提问、审批与接收 Steer。没有配置 manager 模型的 Magentic 块不能保存为可运行的定义。
- Mobile 回答 A2A 节点的 `reply`，带一张图片；两个 A2A 节点同时等待时，Mobile 依次回答两个请求。
- Distributed 中 Concurrent 成员 A、B 各提一个问题：只回答 A 后 A 继续执行并完成，B 仍在等待；A 执行期间回答 B，B 在同一个分段中继续，不需要等分段结束。
- 同一个节点在循环中再次执行并提问：恢复时读到的是本次执行的回答。
- 连接中断时已送达的 Steer：目标实例结束后客户端用同一 `steerId` 重发，得到已受理，流程不会再运行一次。
- 用户为节点选择 plan 后，本轮流程没有经过该节点：下一轮该节点执行时使用 plan；同一轮循环再次进入时不覆盖 Agent 经 `mode_set` 修改的模式。Web 与 Mobile 都能选择。
- 节点路径超过 479 个字符的嵌套节点：会话与原生会话跨 Turn 恢复。
- 顶层节点 `left/coding` 与子流程 `left` 中的节点 `coding` 引用同一个 Agent：两个位置各自跨 Turn 恢复自己的会话，模型历史互不可见；为其中一个选择节点权限与模式，另一个不受影响。
- System 节点 A 与 B 都以 `AllowSameArguments` 批准过一次工具调用：修改 A 的节点权限后再次运行，B 以相同参数调用同一个工具时不再询问；B 自己切换到 `AlwaysAsk` 再切回后，再次询问。InProcess 与 Distributed 各验证一次。
- Distributed 中 A 回答后继续执行，B 完成最后一个 Superstep，随后 A 再次提问：分段以 `WaitingForHuman` 结束，执行不再计入 Worker 正在运行的数量；回答 A 的第二个问题后流程完成。
- Distributed 中 Magentic 块的 manager 让成员 A 审核文件 X，A 完成后 Worker 中断：接管后 manager 的这次规划没有再次调用模型，A 收到的输入与原来相同，直接使用保存的结果。
- Distributed 中 HumanGate 在分段中途得到回答后 Worker 中断：接管后这个请求没有再次显示，流程按原来的回答继续。
- A2A 节点等待 `reply`，用户提交回复之后、Worker 领取之前停止 Turn：远端收到 `tasks/cancel`，之后的输入开始新的 Task。InProcess 中在回答受理之后、请求发出之前中断，结论相同。
- Distributed 中 Handoff 块的成员 A 提问，分段结束后由另一个 Worker 继续：回答后 A 调用 `handoff_to_*`，成员 B 接着执行。
- Magentic 块开启计划审核：计划作为流程关卡请求显示；批准后成员开始执行；选择修改并填写意见后 manager 给出新的计划并再次请求审核；选择修改而不填写文字时提交被拒绝。InProcess 与 Distributed 各验证一次。无人值守时流程停止并写出不可用消息。
- InProcess 中 Claude Code 节点 A 提问时另一个分支记录存档，用户回答后 A 又执行了一步，再停止 Turn 并从存档恢复：A 在新的 session 中重新执行并重新提出问题，没有读到此前的回答。Pi 节点验证一次；A2A 节点在 InProcess 与 Distributed 各验证一次，恢复后使用新的 `ContextId`。ACP 节点在存档之后执行过一次，恢复后它的下一次执行调用 `session/new`，InProcess 与 Distributed 各验证一次。存档之后没有执行过的外部节点继续原来的会话。
- Distributed 中以 Claude Code、Codex、Pi Agent 为目标运行，以及运行含这些引擎节点的流程：两种入口都得到同一条 `AgentExecutionFailed` 错误，普通运行的 Turn 结束，流程中该节点失败。
- InProcess 中 Codex 节点完成两次执行后另一个分支记录存档，之后这个节点又执行一次，停止 Turn 并从存档恢复：节点的下一次执行使用新的 thread，模型读得到前两次的对话，读不到第三次的输入与回答。节点在记录存档时正在提问的情况验证一次：恢复后它重新提出问题，thread 中没有这次执行此前的内容。
- `Agent.Extra` 配置了 `threadId` 与 `isResume = true` 的 Codex 节点，存档之后第一次执行，再从存档恢复：节点的下一次执行使用分出的 thread，其中只有配置的 thread 原有的内容；配置的 thread 没有被再次恢复。
- Codex 的 thread 已经不存在时从存档恢复：恢复返回 `AgentExecutionFailed`，历史行、存档与绑定都没有改变。
- Magentic 块开启计划审核，分别位于顶层与嵌套 Workflow 内部：批准与修改的回答都送达块的内部 Workflow，流程继续，没有出现回应类型不符的异常。
- 子流程中有名为 `choose` 的 HumanGate，父流程经嵌套 Workflow 节点引用它：关卡作为流程关卡卡片显示，`nodePath` 为 `{嵌套节点}/choose`，顶层节点显示等待；用户选择后子流程沿所选的出边继续，流程完成。拒绝时流程停止并写出拒绝消息。InProcess 与 Distributed 各验证一次，两级嵌套验证一次。
- 父流程与子流程各有一个 `nodeId` 相同的 HumanGate，或同一个子流程被引用两次：每个关卡的请求各自对应到自己的节点，回答互不影响。
- 子流程中有 `CheckpointMarker`：流程经过它时记录命名存档并继续；停止 Turn 后从这个存档恢复，子流程从标记之后继续，没有再次记录同一个存档。
- Distributed 中用户看到 A2A 节点的问题后重新载入页面：问题卡片与回复输入恢复，提交的回复交给原来的 Task。System 节点的审批、HumanGate 与计划审核、普通 A2A Agent 的回复各验证一次；连接短暂中断后恢复时，卡片不重复出现。
- Distributed 中 A2A 远端收到第一条回复并提出第二个问题，Worker 在保存这次响应之前中断：接管后远端没有再次收到第一条回复，用户看到第二个问题，回答后 Task 完成。远端没有收到第一条回复时接管：回复以同一个 `MessageId` 发送一次。远端既不返回历史也不给出状态标识时接管：实例失败，远端 Task 收到 `tasks/cancel`。普通 A2A Agent 与节点各验证一次。
- Distributed 中 `Input → Agent A → Output（启用摘要）→ Agent B`，B 开始执行后 Worker 中断：接管后摘要没有再次调用模型，B 的输入核对通过，流程完成，客户端只看到一条摘要。

### 单元测试

xUnit v3 与 Node test runner，使用真实实现，不使用 mock。

| 用例 | 目的 |
| --- | --- |
| `AgentExecutionRunner_AgentTurnAndNode_ProduceSameMessages` | 同一输入在两种作用域下产生相同的消息与结果 |
| `AgentExecutionRunner_HostOptions_PassedOnEveryStep` | 宿主运行选项在每个 Step 都传给 Agent |
| `AgentExecutionRunner_SteerCorrectsAnswer_FinalResponseIsLastStepOnly` | 最终响应只含最后一个 Step |
| `AgentExecutionRunner_StructuredResult_IncludedInFinalResponse` | 最终响应带 `type = result`、`resultFormat = json` 的 Result |
| `AgentflowResultCondition_SteerCorrectsStructuredResult_RoutesByFinalResult` | 条件分支按最终结果选择 |
| `AgentExecutionRunner_DurableWaiting_ReturnsPendingInteractionsAndSavesInstanceCheckpoint` | 等待时返回待回答请求并保存实例存档，节点作用域同样保存 |
| `AgentTurnExecutor_AfterExtraction_ExistingTurnTestsPass` | 抽出核心后普通运行行为不变（运行现有 Agent Turn 测试） |
| `DecideBatch_NodeScope_UsesNodeProviderScope` | 节点请求按节点来源校验 |
| `PendingInteractionSet_RoundsCountedPerExecution` | 两个实例各 17 批不触发上限 |
| `InteractionIdentity_SameRequestIdDifferentExecutions_DoNotMatch` | 两个实例的请求互不匹配 |
| `InteractionIdentity_ForProviderRequest_IncludesExecutionId` | 单个请求的交互 ID 按实例区分 |
| `InteractionRequestRegistry_SameRequestIdDifferentExecutions_RegistersBoth` | 登记表按实例区分 |
| `NodeAgent_LoopReentry_SameProviderRequestId_SecondBatchRegistered` | 循环再次进入、SDK 再次使用同一个请求 ID |
| `AgentflowMessageMapper_ExecutionWaitRequest_ReadsExecutionIdFromCallId` | `agw_execution_wait` 请求按调用 ID 识别 |
| `NodeAgent_Waiting_EmitsSingleWorkflowRequest` | 节点响应只含一个顶层 `ToolApprovalRequestContent`，Workflow 只发出一个请求；System Agent 提问与 A2A `reply` 各一例 |
| `CreateRuntime_NodeSessionKey_InitializesNodeHistoryScope` | 节点以节点历史范围初始化历史 |
| `NodeHistory_SameSubflowReferencedTwice_ReadsOwnRowsOnly` | 两个位置的模型历史互不可见 |
| `ConversationHandoffProvider_NodeHistoryScope_ResolvesRootAgentflow` | 节点历史范围中读到根 Agentflow Id |
| `AgentflowRuntime_InProcess_ReusesNodeRuntimeAcrossExecutions` | InProcess 保留节点的运行实例 |
| `AgentflowRuntime_NodeAgentDefinitionChanged_RecreatesRuntime` | 复用条件不成立时重新创建 |
| `ExecutionScope_MemoryInjection_OncePerExecutionInstance` | 用户记忆按实例加入一次 |
| `ExecutionPermissionService_Agentflow_ListsAgentNodes` | 能力查询列出每个 Agent 节点自己支持的模式，顶层字段不变 |
| `ExecutionPermissionService_ValidateAgentflow_NodeModeUnsupported_Rejected` | Codex 节点的节点权限模式为 `AlwaysAsk` 时返回 `InvalidParam`，消息带节点名 |
| `ExecutionPermissionService_NodePermissionMode_OtherAgentflowOrAgentMismatch_UsesTurnMode` | 其他流程的选择、节点的 Agent 已更换的选择都不使用 |
| `PendingInteractionSet_AnswerNormalizedByInstancePermissionMode` | Turn 为 `AlwaysAsk`、节点为 `AllowSameArguments` 时批准回答规范化为 `AlwaysArguments`，InProcess |
| `DurableExecutionStore_SubmitHumanResponse_UsesRequestPermissionMode` | 同上，Distributed |
| `AgentflowRuntime_OtherNodePermissionChanged_ReusesNodeRuntime` | 修改节点 A 的权限后节点 B 的运行实例继续使用 |
| `NodeAgent_MixedEngines_NodePermissionModesAppliedPerNode` | System 节点使用 `AlwaysAsk` 逐次审批，Codex 节点使用 `FullAccess` |
| `AgentflowRuntime_NodePermissionModeChanged_RecreatesThatNodeRuntime` | 节点自己的权限模式变化时重新创建它的外部运行实例 |
| `NodeAgent_InstanceResultOnly_OutputForwardDropsHiddenMessages` | 实例隐藏的消息经 Output 转发时不显示 |
| `NodeAgent_InstanceResultOnly_InputEventSkipsHiddenMessages` | 实例隐藏的消息不作为下游节点的输入显示，下游的模型输入仍包含它 |
| `AgwMessageClassifier_AgentExecutionStatus_IsControl` / `TurnPipeline_NonStreaming_ForwardsAgentExecutionStatusImmediately` | `stream = false` 时执行实例状态即时发送 |
| `NodeAgent_Waiting_OtherBranchAdvancesBeforeAnswer` | A 等待回答时，只依赖 B 的 C 已经开始执行；InProcess 与 Distributed |
| `NodeAgent_Waiting_FinalResponseDeliveredAfterInstanceCompletes` | 实例结束后回应 `agw_execution_wait`，节点响应只含最终响应，下游收到它；请求事件与结束通知的两种到达顺序 |
| `AgentNodeInbox_InputWhileBusy_QueuedUntilPreviousTurnToken` | 占用期间到达的输入排队，前一次执行的 `TurnToken` 之后才交给 agent host |
| `AgentNodeInbox_SecondExecutionAsks_DownstreamGetsFirstResultBeforeSecondAnswer` | 第二次执行的请求得到回应之前，下游已经收到第一次执行的结果 |
| `AgentNodeInbox_QueueSurvivesCheckpointRestore` | 队列随 Workflow 的 checkpoint 保存与恢复 |
| `NamedCheckpoint_WaitingSystemInstance_ResumesFromInstanceCheckpoint` | 命名存档恢复后重新登记请求，回答后继续 |
| `NamedCheckpoint_ExternalOrA2AInstance_ReexecutesFromNodeInput` | 没有实例存档的实例重新执行并重新提问 |
| `NamedCheckpoint_FinishedInstanceWithPendingWait_UsesSavedFinalResponse` | 实例已经结束而请求未回应时直接使用最终响应 |
| `AgentflowTurn_A2AOnlyNodes_MissingWorkspace_CompletesWithoutCreatingDirectory` | 只含 A2A 节点的流程不检查也不创建工作目录 |
| `NodeAgent_LocalEngine_WorkspaceUnavailable_FailsNode` | 本地引擎的节点在实例开始时检查工作目录 |
| `AgentExecutionRunner_RequestedMode_AppliedBeforeFirstStep` | 模式请求由执行核心应用 |
| `AgentTurn_Durable_RequestedModeFromManifest_Applied` | Distributed 的普通 Agent Turn 应用用户选择的模式 |
| `NodeSessionKey_SameSubflowReferencedTwice_DistinctKeys` | 节点会话键按完整路径区分 |
| `NodeSessionKey_LongPath_FitsColumnLength` | 长路径的键仍为 97 个字符 |
| `NodePath_NodeIdWithSlash_DiffersFromNestedPath` | 顶层节点 `left/coding` 与子流程 `left` 中的 `coding` 得到不同的路径、节点会话键与节点历史范围 |
| `NodePath_EncodedSegments_RoundTrip` | 含 `%` 与 `/` 的节点 ID 编码后可以还原为各级的标识 |
| `NodePermissionVersion_OtherNodeChanged_Unchanged` | 修改节点 A 的选择或 Turn 的权限模式（节点 B 有自己的选择）时，B 的节点权限版本不变 |
| `NodePermissionVersion_SwitchedAndReturned_Changes` | 节点切换权限后切回原值、清除选择后回到 Turn 的权限模式，版本都变为更大的值 |
| `MafSessionApprovalState_NodeScope_OtherNodeChanged_KeepsGrants` | 节点 B 已保存的工具授权不因节点 A 的修改而清除；B 自己切换后切回时清除 |
| `ExecutionBindings_Distributed_UnsupportedEngine_SameErrorForTurnAndNode` | Distributed 中 Claude Code 在普通运行与节点得到同一条 `AgentExecutionFailed` |
| `AgentflowTurnExecutor_Durable_InstanceWaitsAgainAfterLastSuperstep_EndsSegment` | 实例再次进入等待时没有新的 Superstep，分段仍然以 `WaitingForHuman` 结束 |
| `NodeAgent_Durable_Takeover_InputDiffers_FailsWithoutUsingSavedResult` | 接管后节点输入与 `input_json` 不同时抛出 `AgentExecutionFailed`，保存的结果没有返回；只有 `MessageId` 与时间不同时视为相同 |
| `RecordedModelCallChatClient_Rerun_ReturnsSavedResponsesInOrder` | 重新运行分段时按调用次序返回保存的响应，不调用模型；没有记录的调用照常调用并保存 |
| `MagenticBlock_Durable_Takeover_MemberReceivesSameInstruction` | 接管后成员收到与原来相同的调度指令，已完成成员的结果被沿用 |
| `AgentflowTurnExecutor_Durable_Takeover_ReusesRegisteredGateRequestAndAnswer` | 重新运行时 HumanGate 与计划审核沿用已登记的交互 ID 与回答，不重新发布 |
| `AgentExecutionHostOptions_HandoffTools_RoundTrip` | 宿主选项中的指令与工具声明保存后还原，名称、描述与参数 schema 不变；含可调用函数时保存失败 |
| `NodeAgent_Durable_HandoffMemberContinuedFromCheckpoint_HandsOff` | 从实例存档继续的 Handoff 成员带有交接工具，回答后交接给下一个成员 |
| `AgentflowMessageMapper_PlanReviewRequest_MapsToWorkflowGate` | 计划审核请求映射为带批准与修改两个选项的流程关卡请求 |
| `InteractionRules_PlanReviewReviseWithoutText_Rejected` | 选择修改而没有文字时返回 `InvalidParam`，请求保留 |
| `MagenticBlock_PlanSignoff_ApproveAndRevise_ContinueWorkflow` | 批准后成员执行；修改后 manager 重新规划并再次请求审核 |
| `NamedCheckpoint_ExternalNodeAdvancedAfterCheckpoint_StartsNewProviderSession` | 存档之后执行过或存档时未结束的外部节点，恢复后绑定被删除，下一次执行开始新的原生会话；A2A 节点使用新的 `ContextId` |
| `NamedCheckpoint_ExternalNodeUntouchedAfterCheckpoint_KeepsProviderSession` | 存档之后没有执行过的外部节点保留原来的会话 |
| `A2ARemoteAgentSession_ReplyDelivered_ClearsAwaitingRecord` | 回复发给远端并收到响应之后清除等待回复记录；用户提交回答时记录不变 |
| `DurableInterrupt_AnsweredButUndeliveredA2AReply_CancelsRemoteTask` | 回复已经保存、执行处于 Resuming 而 Worker 尚未领取时中断，远端收到 `tasks/cancel` |
| `AgentExecutionRunner_A2AReplyAcceptedBeforeSend_InterruptCancelsRemoteTask` | InProcess 中回答受理之后、请求发出之前中断，远端收到 `tasks/cancel` |
| `ResolvedHumanInteractionChannel_SameNodeDifferentExecution_DoesNotMatch` | 回答读取匹配 `ExecutionId` |
| `DurableExecutionStore_OneResumeUnitAnswered_EntersResuming` | 一个恢复单元答齐即恢复 |
| `DurableExecutionStore_PartialBatchAnswered_StaysWaiting` | 批次未答齐不恢复 |
| `NodeAgent_Durable_Waiting_RegistersAndPublishesRequestsImmediately` | 节点实例提问时写入待回答请求并发布，不等分段结束 |
| `DurableExecutionStore_AnswerWhileRunning_AcceptedForRegisteredRequest` | 分段运行期间提交的回答被受理 |
| `AgentflowTurnExecutor_Durable_AnsweredUnitWhileRunning_ContinuesInstanceInSameSegment` | 续租时读到答齐的恢复单元，实例在另一个分支执行期间继续 |
| `AgentflowTurnExecutor_Durable_SegmentEndsOnlyWhenNothingCanProgress` | 分段结束条件：只剩等待用户的请求、没有正在执行的实例、没有答齐的恢复单元 |
| `AgentflowTurnExecutor_Durable_ResumeSegment_ContinuesAnsweredInstancesOnly` | 恢复分段只继续已答齐的实例，其余保持等待 |
| `CreateRuntime_NodeSessionKey_ResumesProviderSessionPerNode` | 节点按节点会话键恢复原生会话，与普通运行的绑定互不影响 |
| `AcpNode_InProcessSecondInvocation_ReusesSessionAndProcess` | 替换现有断言两次 `session/new` 的测试 |
| `AcpNode_AfterRuntimeRebuild_RestoresSavedSession` | 运行实例重建后按节点会话键恢复原生会话 |
| `NodeAgent_TwoQuestionsInOneStep_BothPendingBeforeAnswer` | 同一 Step 两个提问 |
| `NodeAgent_ConcurrentMembers_SteerReachesTargetOnly` | 成员之间不互相取走 |
| `NodeAgent_LoopReentry_NewExecutionIdAndClosedPreviousInbox` | 循环再次进入 |
| `NodeAgent_HandoffMember_ReceivesHandoffTools` | Handoff 交接 |
| `NodeAgent_Durable_PauseAndResumeSameExecutionId` | Distributed 暂停与恢复，`executionId` 不变 |
| `MagenticBlockBuilder_ManagerFromBlockModel_AllMembersAreExecutionInstances` | manager 由块的模型创建，全部成员绑定 `AgentExecutionNodeAgent` |
| `AgentflowBehavior_MagenticBlockWithoutManagerModel_ReportsProblem` | Magentic 块缺少 manager 模型 |
| `AgentflowDefinitionMapper_MagenticBlock_RoundTripsManagerModelAndInstructions` | 定义读写 |
| `ExecutionBindings_ResultOnlyPerInstance_MatchesStandalone` | ResultOnly 按实例判断交互与 Steer |
| `NodeAgent_InstanceResultOnly_FiltersProcessMessages` | 实例的过程消息按实例的 ResultOnly 过滤 |
| `AgentflowOutputFilter_DoesNotFilterInstanceMessages` | 流程输出过滤只作用于 Output 节点转发的消息 |
| `InProcessAgentflow_ResponseRouting_ReachesBatchOrSession` | 响应提交的路由 |
| `AgentExecutionStatus_WaitingAndRunning_CarryInteractionIds` | 状态事件成对带 ID |
| `NodeStatusSnapshot_ReturnsExecutionStatuses` | 快照 |
| `SteerTurnAsync_AgentflowWithoutExecutionId_Rejected` | 5.2 第 4 步 |
| `SteerTurnAsync_ClosedExecution_Rejected` | InProcess 已关闭实例 |
| `SteerTurnAsync_ResendAfterInstanceClosed_ReturnsAccepted` | InProcess 重发识别在实例状态检查之前 |
| `SteerTurnAsync_ResendAfterTurnFinished_ReturnsAccepted` | InProcess 重发识别在 Turn 是否结束的检查之前，Agent Turn 与 Agentflow Turn 各一例 |
| `SteerTurnAsync_FirstSteerToFinishedInstance_ReturnsNoActiveTurn` | 已结束实例的登记项保留，首次迟到的 Steer 得到 `SteerNoActiveTurn` |
| `SteerTurnAsync_UnknownExecutionId_ReturnsInvalidParam` | 没有登记过的 `executionId` |
| `DurableSteerStore_OfferToClosedInstance_Rejected` | Distributed 已关闭实例 |
| `DurableSteerStore_ResendAfterInstanceClosed_ReturnsAccepted` | Distributed 重发识别 |
| `DurableSteerStore_AgentTurnResendAfterTerminal_ReturnsAccepted` | Agent Turn 的重发识别在终态检查之前 |
| `DurableSteerStore_CloseAndOfferConcurrently_EachSteerHasOneOutcome` | 关闭与受理并发；“先提交后保存”的顺序 |
| `DurableSteerStore_TakePending_FiltersByExecution` | Distributed 按实例取走 |
| `ExecutionInputService_Agentflow_UsesNodeEngines` | 能力查询 |
| `ExecutionInputService_Agentflow_UsesRequestedRevision` | 指定 revision 时按该 revision 的节点计算 |
| `ExecutionInputService_Agentflow_ListsAgentNodesWithProjectTools` | Agent 节点列表与模式支持 |
| `ExecutionInputService_Agentflow_MarksTurnInputReceivers` | `receivesTurnInput`，含协作块、嵌套 Workflow 与 ClearMessages |
| `AgentflowNodeModeService_ReturnsPendingModesOfConversation` | 按对话与流程读取尚未应用的选择，其他用户的对话返回空 |
| `SetModeAsync_AgentflowBeforeFirstTurn_SavesRequestForCommandAgentflow` | 连接没有受理过 Turn 时按命令中的流程保存选择 |
| `SetModeAsync_SamePathInTwoAgentflows_RequestsAreSeparate` | 两个流程在同一个路径引用同一个 Agent |
| `SetModeAsync_NodeAgentMismatchOrUnknownPath_ReturnsInvalidParam` | 写入时校验节点与 Agent |
| `NodeModeRequest_NodeAgentChanged_DeletedWithoutApplying` | 应用时核对保存的 `agent_id` |
| `NodeModeRequest_NodeSkippedThisTurn_AppliedOnNextExecution` | 请求保留到节点下一个新的执行实例 |
| `NodeModeRequest_LoopReentry_NotReappliedOverModeSet` | 请求只应用一次 |
| `NodeModeRequest_ResumeSuspendedInstance_NotApplied` | 从实例存档继续的实例不读取请求 |
| `NodeModeRequest_ConversationCleared_Deleted` | 对话清空时删除请求 |
| `NodeAgent_Durable_Takeover_OpenInstanceWithoutCheckpoint_ReexecutesWithSteerAndMode` | 接管后尚未结束的实例沿用 `executionId`，取到 Pending 的 Steer 行，再次应用 `requested_mode` |
| `NodeAgent_Durable_Takeover_MatchesByActivationIndex` | 同一个分段执行两次的节点：每一次调用找到自己的行，第一次不取走第二次的 Steer |
| `NodeAgent_Durable_Takeover_ClosedInstanceWithResult_ReturnsSavedResultAndStaysClosed` | 已完成的实例不再执行，保持已结束，首次 Steer 得到 `SteerNoActiveTurn` |
| `NodeAgent_Durable_Takeover_ClosedInstanceWithoutResult_ReexecutesWithoutAcceptingSteer` | 关闭之后、保存结果之前中断的实例重新执行，只使用已受理的输入 |
| `NodeAgent_Durable_Takeover_WaitingInstance_ContinuesFromInstanceCheckpoint` | 等待中的实例从实例存档继续，使用保留的回答 |
| `NodeAgent_Durable_ActivationIndex_CountsRowsOfEarlierSegments` | 执行序号由之前分段的行数与本次运行的次数得到 |
| `DurableSteerInbox_Reexecution_ReinjectsDeliveredOfSameSegment` | 本分段已送达的输入在所属 Step 重新加入；历史中已有的不再加入 |
| `DurableSteerInbox_NormalResume_DoesNotReinjectEarlierSegments` | 正常恢复的分段不重新加入之前分段送达的输入 |
| `AgentTurn_Durable_Takeover_ReinjectsDeliveredSteer` | 普通 Agent Turn 使用同一条规则 |
| `AgentExecutionRunner_A2AInputRequired_WaitsForReplyAndContinuesSameTask` | 普通运行与节点在本轮内等待回复，含图片 |
| `AgentExecutionRunner_A2AReplyWaitInterrupted_CancelsRemoteTask` | 等待因中断结束时立即调用 `tasks/cancel`，普通运行与节点各一例 |
| `DurableInterrupt_UnansweredA2AReply_CancelsRemoteTaskInAnyActiveStatus` | Distributed 中断时有未回答的 `reply`：WaitingForHuman、Resuming、Running 各一例 |
| `DurableSegmentFailure_UnansweredA2AReply_CancelsRemoteTask` | 另一个分支失败使流程结束时放弃远端 Task |
| `A2ARemoteAgentSession_AuthRequired_DoesNotAwaitUserReply` | `auth-required` 不触发回复请求 |
| `A2ARemoteAgent_ReplyWithAwaitingRecord_UsesRecordedMessageId` | 回复使用等待回复记录中的 `MessageId`，重复发送时相同；其余请求每次生成新的值 |
| `A2ARemoteAgent_ReconcileUserReply_HistoryContainsReply_DoesNotResend` | Task 历史中已有这条回复时不再发送，以读到的 Task 作为响应 |
| `A2ARemoteAgent_ReconcileUserReply_NewQuestion_RegistersSecondReplyRequest` | 远端已经提出新的问题时登记新的 `reply` 请求，第一条回复没有再次发出 |
| `A2ARemoteAgent_ReconcileUserReply_SameQuestion_SendsOnce` | 状态标识相同时以同一个 `MessageId` 发送 |
| `A2ARemoteAgent_ReconcileUserReply_Undeterminable_Throws` | 没有历史也没有可以比对的标识时抛出 `A2ARemoteAgentRequestFailed` |
| `AgentExecutionRunner_A2AReply_Durable_SavesReplyMessageIdBeforeSend` | `replyMessageId` 在发送之前提交；为空时不核对远端，普通运行与节点各一例 |
| `DurableExecutionAttachment_AttachWithCursor_ReplaysUnansweredRequests` | 补发仍待回答、位置不大于 cursor 的请求；已有回答的不补发；cursor 为空时不补发 |
| `AgentflowTurnExecutor_PlanReview_RespondsWithFunctionResult` | 计划审核以 `FunctionResultContent` 回应，批准与修改各一例 |
| `AgentflowTurnExecutor_NestedHumanGate_MapsByRequestSourceAndResponds` | 嵌套 Workflow 中的 HumanGate 按请求来源映射为流程关卡请求，回答送回原端口；两级嵌套一例 |
| `AgentflowTurnExecutor_NestedHumanGate_SameNodeIdInParentAndChild_Distinguished` | 父流程与子流程中 `nodeId` 相同的关卡各自对应 |
| `AgentflowTurnExecutor_NestedHumanGate_Rejected_StopsFlow` / `AgentflowTurnExecutor_NestedHumanGate_NoChannel_WritesUnavailable` | 拒绝与无人值守 |
| `AgentflowTurnExecutor_NestedCheckpointMarker_RecordsAndContinues` | 嵌套 Workflow 中的存档标记记录命名存档，标记带节点路径 |
| `AgentflowCheckpointStore_ResumeFromNestedMarker_RespondsWithoutRecording` | 从嵌套标记的存档恢复时直接回应 |
| `AgentflowTurnExecutor_UnknownFunctionCallRequest_Throws` | 没有请求来源或来源找不到节点的请求抛出 `AgentExecutionFailed` |
| `AgentflowWorkflowCompiler_SummaryOutput_Durable_SavesBeforeForwarding` | Output 摘要在转发之前保存 |
| `AgentflowWorkflowCompiler_SummaryOutput_Durable_Rerun_ReusesSavedSummary` | 重新运行时使用保存的摘要，不调用摘要服务 |
| `CodexProviderSessionTrackingAgent_TurnStarted_AppendsProviderTurn` | 原生 Turn 开始时追加 `turnId` 与 `executionId` |
| `NamedCheckpoint_CodexNode_ForksBeforeFirstExcludedTurn` | 按存档记录的项数与未结束实例的 `executionId` 取第一个需要排除的 Turn，绑定改为分出的 thread |
| `NamedCheckpoint_CodexNodeWithConfiguredThread_BindsFork` | `Agent.Extra` 配置了 thread 的节点恢复后按绑定选择分出的 thread |
| `NamedCheckpoint_CodexNodeWithoutExcludedTurn_KeepsBinding` | 没有需要排除的 Turn 时绑定不变 |
| `NamedCheckpoint_CodexForkFails_RestoreChangesNothing` | 分支失败时恢复失败，历史行、存档与绑定不变 |
| 客户端 `execution-session` 测试（补发） | 重新订阅后收到位置不大于 cursor 的 `interaction-request`：照常交给处理函数，cursor 不后退 |
| 客户端 `execution-session-manager` 测试（补发） | 页面重新载入后由补发的请求重建待回答请求；连接恢复时按 `interactionId` 去重 |
| 客户端 `chat-http-client` 测试（已发布 revision） | 省略 revision 的查询不读取缓存，按响应中的 revision 写入 |
| 客户端 composer 测试（Steer 可用条件） | 能力查询为 `supportsSteer = false` 而实例报告 `steerable = true` 时 Steer 可用 |
| 客户端 composer 测试（节点权限） | 选择按 `agentflowId` 与 `nodePath` 保存；切换流程后不显示另一个流程的选择 |
| `AgentExecutionRunner_A2AStaleReplyRecord_AbandonsBeforeNewInput` | 会话中留有其他执行实例的等待回复记录 |
| `AgentExecutionRunner_A2ANonInteractive_NextInputContinuesTask` | 实例不接受交互时下一次输入继续同一个 Task，普通运行与节点各一例 |
| `CodexRequestUserInputBridge_MapsQuestionsAndAnswers` | 映射，含 `user_note` |
| `CodexRequestUserInputBridge_NoChannel_RespondsWithError` | 无交互通道 |
| `CodexRequestUserInputBridge_SecretAnswer_MaskedInHistory` | 保密答案不进入历史 |
| `CodexRuntimeOptions_ExtraDisablesRequestUserInput_EffectiveValueFalse` | 有效配置 |
| `AgentRuntime_ProjectProvidedAskUserQuestion_AsksUserQuestions` | 按实际装配的工具判断 |
| `AgentRuntime_ClaudeCodeDisallowsAskUserQuestion_DoesNotAsk` | Claude Code 有效配置 |
| `NodeAgent_Guidance_AppendedAndNotPersisted` | 节点提问说明 |
| `InteractionRules_QuestionsAnswerNotInOptions_RejectedAndPendingKept` | `questions` 校验 |
| `InteractionRules_ReplyWithImage_Accepted` / `InteractionRules_EmptyReply_Rejected` | `reply` 校验 |
| `PiExtensionUiBridge_NodeRun_RequestCarriesExecutionSource` | Pi 请求来源 |
| `NodeAgent_A2AInputRequired_InProcess_DownstreamReceivesAfterReply` | A2A 节点回复之后才把结果交给下游 |
| `AgentExecutionRunner_A2AInputRequired_Durable_WaitsAndResumes` | A2A Distributed，普通运行与节点各一例 |
| 客户端 `conversation-render-model` 测试 | 多个待回答请求的放置 |
| 客户端 `human-interaction` 测试 | `matchesHumanInteractionCall` 在 `executionId` 不同时返回 false，普通运行的匹配不变 |
| 客户端 Agentflow 编辑器测试（`agentflow-document`、`agentflow-editor-store`、`agentflow-clipboard`） | Magentic 块的 manager 模型与指令；成员没有 manager 标记 |
| 客户端 `agentflow-node-run-state` 测试 | 实例状态与顶层节点等待（含计划审核）；路径段含编码字符时仍能识别块成员 |
| 客户端 composer 测试 | Steer 目标、回复模式（Agent 目标与 Agentflow 目标，含两个请求依次回答）、节点模式菜单、目标结束后的回退、按节点分组的建议、节点权限菜单（每个节点列出自己的模式，按 `agentNodes` 整理已有的选择） |
| 客户端 `chat-http-client` 测试 | `fetchInputCapabilities` 的缓存键含 `agentflowRevision` 与 `projectId`；`getAgentflowNodeModes` 每次请求服务端 |
| 客户端 `suggestions` 测试 | Agent 目标、Steer 目标、Turn 输入接收节点三种情况的查询参数 |
| 客户端 `execution-session-manager` 测试 | Agentflow 的 Steer 被 `SteerNoActiveTurn` 拒绝或被退回时回到输入框并带回原目标，不进入队列；Agent Turn 的规则不变 |
| 客户端 `execution-session` 测试 | 卡片与 Desktop 扩展两种入口提交时，通信事件中保密问题的答案与备注都被遮蔽，Hub 收到原值 |
| Mobile `composer` 测试 | 执行期间只在有 `reply` 请求时可提交（Agent 目标与 Agentflow 目标），带图片；两个请求依次回答；节点模式行；节点权限菜单 |

### 集成测试

- Distributed（需要 `AGW_TEST_POSTGRES_CONNECTION_STRING`）：节点实例在 `WaitingForHuman` 后恢复同一 `executionId`，Steer 行在恢复后的第一次模型调用前送达；实例关闭与 Steer 提交并发；迟到的 attempt 不能把行置为 Delivered；ACP 节点恢复原生会话；租约过期后由另一个 Worker 接管，重新执行的实例沿用 `executionId` 并取到已受理的 Steer；同一个分段执行两次的节点在接管后每一次找到自己的行，已经完成的那一次不再执行并保持已结束；已经记录为 Delivered 的 Steer 在接管后重新加入模型输入（普通 Agent Turn 与节点）；节点提问时请求立即可以回答，回答后实例在另一个分支执行期间继续；回复尚未交给远端的执行（没有回答，或已经回答而 Worker 尚未领取）被中断或因另一个分支失败而结束时远端收到 `tasks/cancel`；实例回答后再次提问、此时没有新的 Superstep，分段仍然以 `WaitingForHuman` 结束并空出 Worker 的执行名额；Magentic 块在接管后沿用 manager 的响应与已完成成员的结果，成员收到的调度指令与原来相同；HumanGate 在分段中途得到的回答在接管后沿用；Handoff 成员提问后由另一个 Worker 继续，回答后完成交接；不支持的引擎在普通运行与节点得到同一条错误；从命名存档恢复后回答等待中的实例，流程完成；普通 Agent Turn 应用清单中的 `RequestedMode`；中断等待回复的 A2A 执行时远端收到 `tasks/cancel`；A、B 并行而 C 只依赖 B 时，A 等待期间 C 在同一个分段中执行；回复发出之后、响应保存之前使租约过期，接管的 Worker 核对远端后不再发送同一条回复；启用摘要的 Output 之后还有 Agent 节点的流程在接管后沿用保存的摘要；带 cursor 重新订阅时收到仍待回答的请求；嵌套 Workflow 中的 HumanGate 跨分段等待并在回答后继续。
- Codex 真实进程：`request_user_input` 卡片、回答、取消、保密问题；`Agent.Extra` 关闭功能键；命名存档恢复时按原生 Turn 分出 thread，含 `Agent.Extra` 配置了 thread 的 Agent。在有 Codex 环境时运行。
- Web e2e：Agentflow 运行中对协作块成员 Steer；A2A 节点与普通 A2A Agent 的回复模式；节点模式选择（含第一个 Turn 之前的选择）；节点权限菜单；编辑器中配置 Magentic 块的 manager 模型（`agentflow-inspector.spec.ts`）；Magentic 块的计划审核卡片（批准，以及填写意见后修改）；嵌套 Workflow 中 HumanGate 的卡片与选择。

### 回归测试

- `dotnet test tests/Agw.Architecture.Tests`（新增实体、实体列、持久化访问、模块边界变化）。
- `dotnet test tests/Agw.Agents.Tests`、`tests/Agw.A2A.Tests`、`tests/Agw.Events.Tests`。
- `pnpm test:boundaries` 与 `pnpm test`。

## 待验证事项

- Codex：在 thread 配置中写入 `features.default_mode_request_user_input = true` 后，默认协作模式下模型可以调用 `request_user_input`。0.172.0 的二进制中有该功能键，`CodexSdk.AppServer` 10.0.4 的 `RegisterItemToolRequestUserInputHandler` 回调返回 `Task<ToolRequestUserInputResponse>`，真实进程中能否触发该请求尚未确认。验证方法：用真实 Codex 进程发起要求先询问用户的任务，检查是否收到 `item/tool/requestUserInput`。
- Codex：回复空 `answers` 时 Codex 交给模型的内容；Codex 历史适配层中 `request_user_input` 调用结果的记录位置（3.2 的遮蔽在这里实现）。
- 等待句柄（2.4）：节点响应只含一个顶层 `ToolApprovalRequestContent`、函数调用放在它的 `ToolCall` 中时，agent host 只发出一个 Workflow 请求并结束这次调用，Superstep 随后完成；`SendResponseAsync` 之后 agent host 带着回应再次调用同一个 `AIAgent`，节点响应只含最终响应时发出 `TurnToken`。Concurrent、GroupChat、Handoff 与 Magentic 的成员的请求经块的内部 Workflow 向外转出，调用 ID 保持不变。验证方法：在 `AgentflowTurnExecutorTests` 中构造 A、B 并行而 C 只依赖 B 的流程，A 分别为顶层节点与四种块的成员，检查请求的数量、A 等待期间 C 的 `ExecutorInvokedEvent` 与 A 的下游收到结果的时机。
- Distributed 的恢复分段：MAF 从 checkpoint 恢复后以原请求 ID 重新发出全部未回应的请求，只对其中一部分调用 `SendResponseAsync` 时，其余请求保持未回应，Superstep 完成信息的 `HasPendingRequests` 与 `HasPendingMessages` 按 2.5 的结束条件变化。验证方法：在 `AgentflowTurnExecutorTests` 中用两个并行节点各提一个问题，分两次回答并检查每段的结束状态与 checkpoint。
- 节点入口 executor（2.6）：自定义 `ChatProtocolExecutor` 的状态与队列经 `OnCheckpointingAsync`、`OnCheckpointRestoredAsync` 随 checkpoint 保存与恢复；输出 executor 在同一次处理中既向下游转发又向入口 executor 发送完成通知。验证方法：在 `AgentflowWorkflowCompilerTests` 中让两个上游分支在不同的 Superstep 向同一个 Agent 节点发送消息，第一批输入的实例处于等待，检查第二批输入到达 agent host 的时机，并在排队期间保存、恢复 checkpoint。
- 命名存档恢复时的模型历史（2.7）：现有的存档恢复按存档记录的边界截断历史，需要确认它可以对指定的节点历史范围使用单独的边界。验证方法：在存档测试中让实例 A 在记录存档之后继续写入历史，恢复后检查 A 的节点历史只到恢复点。
- Distributed 续租时读取回答（2.5）：回答的保存与 Worker 的读取之间最多相隔一个 `LeaseRenewSeconds`；分段结束的提交在事务中重新读取回答，回答与分段结束同时发生时不会停在 WaitingForHuman。验证方法：在 Postgres 集成测试中在分段即将结束时提交回答，检查执行继续运行或直接进入 Resuming。
- 实例消息改为由实例直接输出后，Output 节点转发的消息与实例消息按 `messageId` 合并，不重复显示。验证方法：两节点流程的 Web e2e 检查转录。
- 节点提问说明经 System 消息到达 Claude Code 与 Codex：沿用节点指令的现有路径，用真实进程检查模型请求中包含该说明。
- MAF 保留 `AdditionalProperties`：`ChatMessage` 上的 `Agw.ResultOnlyHidden` 经 Workflow 的边到达 Output 节点与下游节点的输入、跨 checkpoint 后仍在。验证方法：用“Agent → Agent → Output”流程跨分段检查 `WorkflowOutputEvent` 的消息与下游节点收到的输入。
- MAF 对同一个 executor 的调用不并发（节点入口 executor 的状态与队列依赖它）。验证方法：让两个上游节点在同一个 Superstep 向同一个 Agent 节点发送消息，检查入口 executor 先后处理两批输入，第二批进入队列，`AgentExecutionNodeAgent` 的两次调用先后发生。
- Distributed 接管：首个分段被接管后从清单输入重新开始，其余分段从上一个等待边界的存档恢复；重新运行时每一次执行按执行序号找到原来的 `execution_instance` 行，并按 2.5 的表处理四种状态。验证方法：在 Postgres 集成测试中让一个节点在同一个分段执行两次后使租约过期，由第二个 Worker 领取，检查 `execution_instance` 与 `execution_steer` 的行、已完成实例没有再次调用模型，以及对它首次发送 Steer 的结果。
- Distributed 接管后读到的模型历史：分段的历史缓冲经写入入口提交，上一个 Worker 中断之前可能已经提交了一部分 Step。5.3 按 `MessageId` 等于 `steerId` 判断一条 Steer 是否已在历史中。验证方法：在 Postgres 集成测试中分别让 Worker 在 Steer 记录为 Delivered 之后、模型调用之前，以及该 Step 的历史提交之后中断，检查重新执行时模型输入中这条 Steer 恰好出现一次。
- Magentic：manager 使用不带工具的 `ChatClientAgent` 时，规划与进度判断正常；参与成员返回的 `ToolApprovalRequestContent` 经块向外转出。验证方法：在 `AgentflowWorkflowCompilerTests` 与 `AgentflowTurnExecutorTests` 中运行 Magentic 块，让一个成员提问。
- 计划审核（2.2）：`MagenticPlanReviewRequest` 经 `workflow.AsAIAgent()` 到达块的端口时是名为 `RequestPlanReview` 的函数调用，参数中可以读出计划的文字与 `IsStalled`；以 `FunctionResultContent(call.CallId, MagenticPlanReviewResponse)` 回应这个 Workflow 请求后，块按批准或修改意见继续。验证方法：在 `AgentflowTurnExecutorTests` 中运行开启 `RequirePlanSignoff` 的 Magentic 块，检查 `RequestInfoEvent` 的内容，分别以 `Approve()` 与 `Revise(text)` 的结果回应并检查之后的事件。
- 嵌套 Workflow 与块内部的流程请求（2.8）：外层包装能从响应更新的 `RequestInfoEvent` 读到内部请求的端口与数据；写在函数调用 `AdditionalProperties` 上的请求来源随 agent host 的请求到达上一层，跨 checkpoint 恢复后仍在；HumanGate 与 `CheckpointMarker` 的请求消息可以从函数调用的参数中读出；以 `FunctionResultContent(call.CallId, List<ChatMessage>)` 回应后，消息逐级转回原端口，两级嵌套时同样如此。验证方法：在 `AgentflowTurnExecutorTests` 中用含 HumanGate 与 `CheckpointMarker` 的子流程构造一级与两级嵌套，检查根 Workflow 收到的 `RequestInfoEvent`、回应之后子流程的走向，并在请求等待期间保存、恢复 checkpoint。
- manager 的模型调用（2.2、2.5）：manager 在一个块中依次调用模型，没有并发的调用；`RecordedModelCallChatClient` 以保存的响应返回（含流式调用）时，manager 的解析与之后的调度与原来相同。验证方法：在 `AgentflowTurnExecutorTests` 中运行 Magentic 块并保存响应，从同一个 checkpoint 再运行一次，检查没有模型调用、成员收到的消息内容与第一次相同。
- 接管后的节点输入（2.5）：从同一个 checkpoint 重新运行、沿用保存的结果与回答时，各节点收到的输入在角色、作者与内容上与原来相同，只有 `MessageId` 与时间可以不同。验证方法：在 Postgres 集成测试中对顺序、并行、循环与四种协作块的流程各做一次接管，检查没有出现输入核对失败。
- 流程请求在重新运行时的身份（2.5）：HumanGate 与计划审核在重新运行中再次发出请求时，请求 ID 与原来相同或是新的值，两种情况下都能按请求 ID 或按节点与次序对应到已登记的请求。验证方法：在 Postgres 集成测试中让 HumanGate 在分段中途登记并得到回答，使租约过期后由第二个 Worker 领取，检查没有新的 `interaction-request`、流程按原来的回答继续。
- 宿主选项（1.1）：Handoff 块交给成员的宿主选项中，交给模型的内容只有附加指令与只有声明的工具（`handoff_to_*`）；按名称、描述与参数 schema 还原的工具被模型调用后，agent host 在实例结束时照常完成交接。验证方法：在 `AgentflowTurnExecutorTests` 中读取 Handoff 成员收到的 `options`，保存、还原后让成员从实例存档继续并调用交接工具。
- 实例再次进入等待时的分段结束（2.5）：最近一个 Superstep 完成之后没有调用 `SendResponseAsync` 时，Workflow 不产生新的事件，保留的 checkpoint 可以用于恢复。验证方法：在 `AgentflowTurnExecutorTests` 中让 A 回答后继续并再次提问，以保留的 checkpoint 结束分段，再从它恢复并回答第二个问题。
- 命名存档恢复后的原生会话（2.7）：外部引擎的每次执行都在节点历史范围写入历史行，恢复时可以据此找出存档之后执行过的节点；删除绑定之后 Claude Code、Pi 与 ACP 开始新的会话，A2A 在没有保存的会话时使用新的 `ContextId`。验证方法：对 Claude Code、Pi、ACP 与 A2A 节点各运行一次本文测试计划中的恢复场景，检查恢复后使用的会话标识与模型收到的上下文。
- Codex 的 thread 分支（2.7）：节点的执行实例能从 app-server 的通知中得到每个原生 Turn 的 `turnId`；`thread/fork` 带 `beforeTurnId` 时得到的 thread 不含该 Turn 与之后的内容，`beforeTurnId` 是 thread 的第一个 Turn 时得到不含任何 Turn 的 thread；分出的 thread 可以经 thread resume 继续，并应用当前的工作目录与 provider 配置；源 thread 中有一个被中断的 Turn 时分支仍然成功。验证方法：用真实 Codex 进程在一个 thread 中完成三个 Turn，分别以第一个与第三个 Turn 作为 `beforeTurnId` 分支，恢复分出的 thread 并让模型复述此前的对话。
- A2A 回复的核对（第 4 节）：远端的 `tasks/get` 返回的历史中含有客户端发送的消息及其 `MessageId`；远端进入 `input-required` 时状态带消息 `MessageId` 或时间，再次提问时这两个值会变化。两项都不具备的远端在接管时按无法判断处理。验证方法：对一个真实的 A2A 服务连续完成两次 `input-required` 的问答，每次读取 Task 并比对历史与状态。
- 重新订阅时的补发（2.5）：客户端收到 Turn 位置不大于已确认 cursor 的 `interaction-request` 时照常处理，cursor 不后退，用量统计不重复计入。验证方法：`execution-session` 与 `conversation-token-usage` 的客户端测试，以及 Distributed 的 Web e2e（提问后重新载入页面再回答）。
- Output 摘要的保存（2.5）：摘要保存的 Result 消息还原后，与原消息在角色、作者、内容与附加属性上相同，下游节点的输入核对通过。验证方法：在 Postgres 集成测试中运行“Agent → Output（启用摘要）→ Agent”，在第二个 Agent 保存输入之后使租约过期并由另一个 Worker 接管。
- Distributed 中断回复尚未交给远端的执行：`InterruptAsync` 在提交之前按会话中的等待回复记录调用 `tasks/cancel`，执行处于 WaitingForHuman、Resuming 或 Running 时都如此，回复已经保存而 Worker 尚未领取时也如此；Worker 正在发送回复时到达的中断仍然提交，Worker 之后的写入被租约检查拒绝，远端 Task 由中断一方或 Worker 的 `CancelRemoteTaskAsync` 取消，对已经取消的 Task 再次调用 `tasks/cancel` 不影响会话的最终状态。验证方法：在 Postgres 集成测试中并发提交回答与中断，检查执行的终态、远端收到的请求与会话中的 Task 状态。
- A2A：远端对处于 `input-required` 的 Task 接受 `tasks/cancel`，取消后同一个 `ContextId` 下可以开始新的 Task。验证方法：对一个真实的 A2A 服务，在 Task 进入 `input-required` 后调用 `tasks/cancel`，再用同一个 `ContextId` 发送消息。
