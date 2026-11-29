# Agentflow 节点 Result 透传

## 背景

`AgentflowNodeScopedAgent` 在流式和非流式执行中将生成的 Result 附加到节点过程消息之后。`AgentflowWorkflowCompiler` 的 `agent-completed` 路径收到 `TurnToken` 后转发消息，普通路由桥接器默认转发整批消息，Fan-in 也会收集整批消息。所以下游节点可能同时收到上游的普通回答、工具过程和最终 Result。

## 设计目标

### 功能目标

- 源节点本轮产生 Result 时，已选中的每条出边只向下游节点传递该 Result。没有 Result 时，保持现有消息传递行为。
- 保持现有分支选择、工具审批、人工确认、历史记录和实时展示行为。

### 技术目标

- 复用现有工作流执行器和 `ChatMessage` 格式，不增加模型调用、数据库变更或公共协议字段。
- 筛选函数不保存运行状态；单次从消息列表尾部扫描，最坏时间复杂度为 O(n)。

## 详细设计

### 选择当前节点的 Result

在 `AgentflowMessageTransforms` 增加 `SelectNodeResultForHandoff`，输入为源节点本轮已完成的消息批次和源节点的完整 `nodePath`。

1. 从末尾向前查找同时满足以下条件的消息：`Role == ChatRole.Assistant`、`AdditionalProperties[TypeKey] == ResultType`、`NodePathKey` 与源节点完整路径精确匹配。沿用 `AgwMessageClassifier` 常量和现有归属字段。完整路径与 `AgentflowNodeScopedAgent` 使用同一节点作用域规则；不使用名称、路径前缀或仅使用最后一级节点 ID 匹配。
2. 命中时返回只含最后一条匹配消息的新列表，保留消息 ID、正文、`resultFormat`、节点归属及其余元数据。不修改原列表或消息；下游 Agent 继续使用 `CreatePortableAgentInput` 将该消息转换为模型输入。
3. 没有匹配项时原样传递当前批次。普通文本即使包含 JSON 也不算 Result；已有 Result 标记的文本和结构化 JSON 均可传递。摘要服务已有的失败占位消息也带有 Result 标记，按同一规则处理；本方案不改变摘要服务的错误处理。

筛选的调用边界是 `agent-completed` 所代表的本轮输出，不能使用会话历史或跨轮聚合列表。来自上游的输入以及 Block 成员、嵌套工作流内部节点的 Result 不代表外层节点自身的产出。用同一节点连续执行两轮的集成测试约束此边界：第一轮产生 Result、第二轮没有 Result 时，第二轮不得重新选中上一轮的 Result。

### 在路由决定后筛选

- **Direct、Fan-out、Choice、Switch**：保留 `BuildEdgeCondition` 和各路由策略当前接收的原始消息批次。在选中的 `ChatRoutingBridgeExecutor` 发送消息前调用筛选函数。`contains`、`author`、`minMessages`、`result` 等条件的输入和求值顺序保持不变。桥接器仍按原顺序发送消息和 `TurnToken`。
- **Fan-in**：在 `BindLoopBarrierSource` 构造 `LoopBarrierInput` 时，按每条入边的源节点独立筛选，再交给 `LoopBarrierExecutor` 排队和合并。每个来源保留自己的 Result 或原消息批次，已有来源顺序、循环迭代和可复用 Input 规则保持不变。
- **源节点类型**：只对使用 `agent-completed` 的 Agent、`WorkflowAsAgent` 和 Block 配置选择器；后两者须具有归属外层节点自身的 Result 才会触发。保留 Input、`PromptAdapter`、`ClearMessages`、`HumanGate`、`CheckpointMarker` 原有职责和转发逻辑。人工回环的反馈压缩逻辑继续执行。
- **显式 Output 与隐式最终输出**：显式 Output 是下游节点，其输入也遵循筛选规则；若启用了 Output 汇总，汇总服务消费筛选后的输入。无下游节点时，`AddWorkflowOutputs` 创建的隐式输出继续接收终点原始消息批次，保持工作流返回行为。

例如，A 本轮输出普通回答、工具过程和 `{"status":"ok"}` Result，`contains` 条件仍可检查普通回答；选中的下游节点只接收该 JSON Result。B 没有产生 Result 时，B 的出边沿用原有转发行为。

### 执行、恢复与可观测性

- `AgentflowNodeScopedAgent` 的 Result 生成、流式事件和历史记录路径保持原样。下游的节点输入事件自然反映筛选后的输入，源节点的过程事件和历史记录完整保留。
- 继续通过 `agent-completed` 等待 `TurnToken`；工具调用未完成、等待审批或取消时沿用原调度规则。Result 筛选不参与审批恢复或工具协议处理。
- 保留执行器 ID、消息类型和 checkpoint 状态结构。旧 checkpoint 中已经排队的消息保持原样；恢复后重新经过路由桥接器的已完成批次按新规则处理。不迁移已保存的消息。复用现有 Trace 查看节点输入和输出，不增加包含正文的日志。

## 数据库及接口

无需 Migration、OpenAPI、SignalR 协议或客户端配置变更。既有流程启用新行为后，依赖上游过程消息的节点指令应改用 Result 中的对应字段；路由条件保持既有行为。

## 测试计划

- **选择函数**：覆盖文本、JSON、多个同节点 Result 取最后一条、无 Result、同名但不同路径、上游输入及 Block 成员 Result。断言原始列表和元数据不变。
- **普通路由**：在 `AgentflowWorkflowCompilerTests` 验证 Direct、Fan-out、Choice、Switch 仍选择同样的目标，并校验目标收到的消息；至少使用一条依赖过程文本的 `contains` 条件和一条结构化 `result` 条件。
- **Fan-in 与循环**：一路有 Result、另一路没有 Result，两路各自保留正确内容；同一节点连续运行两轮，第二轮没有 Result 时不得选中旧 Result。覆盖可复用 Input 和人工反馈回环。
- **运行与恢复**：在 InProcess 和 Distributed 验证等待工具或审批时不会提前调度，恢复后仅传递本轮 Result，checkpoint 前后的节点输入符合预期；同时校验源节点实时事件及历史记录仍保留过程消息。
- **输出**：验证显式 Output 收到筛选后的输入并继续支持汇总；隐式最终输出行为不变。
