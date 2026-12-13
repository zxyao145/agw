# 完善 Agent Summary 和 Result 生成规则

## 背景

用户请 Agent 提出三个问题，通过 `ask_user_question` 逐一回答，Agent 根据答案给出了周末计划。生成 Summary 时，模型只收到用户最初的请求和 Agent 最后一条文字回复，因此判断三个问题仍未完成。

Agentflow 的下游节点和聊天界面的 `Only Turn Result` 都需要明确的最终结果。关闭 Summary 时，Agent 可以直接使用最后一条完整回复生成 Result。

## 设计目标

### 功能目标

- Summary 覆盖当前 Turn 内的完整执行历史。Agentflow 按当前节点汇总本轮历次执行。
- 独立 Agent 和 Agentflow 节点使用相同的 Result 生成规则。已有 Result 时保留原消息，关闭 Summary 且缺少 Result 时追加最终回复的副本。
- `Only Turn Result` 适用于所有 Agent。开启后自动拒绝提问和工具审批，仍允许支持 Steer 的 Agent 接收追加输入。

### 技术目标

- 复用现有历史存储、缓冲区和消息协议，在 `InProcess`、`Distributed` 和 Checkpoint 恢复时按相同规则选取消息。
- 保留问答和工具调用的顺序及对应关系。每条历史消息只计入一次，复制最终回复无需调用模型。

## 详细设计

### Summary 的上下文范围

在 [AgentExecutionRunner](../../src/server/Agw.Agents.Execution/Agents/Turns/AgentExecutionRunner.cs) 中，通过 `IConversationHistoryStore.ReadAsync` 读取当前会话的历史，传入当前历史缓冲区，合并已提交和待提交的消息。按消息顺序选取本轮记录。

- 独立 Agent 使用当前 `TurnId` 筛选消息，通过 `InputMessageId` 识别受理时写入的初始用户输入。
- Agentflow 同时限定当前 `TurnId` 和节点的 `HistoryScope`。节点范围由根 Agentflow 和完整节点路径确定。同一节点在本轮循环中多次执行时，Summary 包含该节点截至本次完成时的全部记录。同一个 Agent 出现在多个节点时，各节点的历史独立。

在 [AgentTurnSummaryService](../../src/server/Agw.Agents.Execution/Summaries/AgentTurnSummaryService.cs) 中按执行顺序构造 Summary 模型的输入。

1. 保留初始输入、已送达的 Steer 消息和 Agent 的每条文字回复。
2. 使用 `CallId` 关联 `FunctionCallContent` 和 `FunctionResultContent`，提供工具名称、参数和完整返回结果。
3. 对 `ask_user_question`，按原始提问顺序呈现问题、选项、对应答案和用户备注。用户取消问卷时明确记录取消状态。
4. 过滤历史 Result、内部控制消息和模型推理内容。上游节点传入并已转换为当前节点输入的内容按输入处理。

### Result 生成规则

所有 Agent 统一遵循以下规则，适用于独立运行和 Agentflow 节点。

| 条件 | Result 内容 |
|---|---|
| 本次执行已有 Result | 保留已有 Result |
| 开启 Summary，配置了 ResponseSchema | 提取最终回复中的 JSON |
| 开启 Summary | 使用 Summary 模型总结完整的本轮历史 |
| 关闭 Summary | 原样复制模型最后一条完整文字回复 |
| 没有有效的最终文字回复 | 跳过生成 |

复制回复时保留原始消息，追加一条独立的 `result` 消息，使用新的 `MessageId`，通过 `resultSourceMessageId` 关联原始回复。复制过程无需调用模型。

`AgentExecutionRunner` 通过 `AgwMessageClassifier.IsResult` 识别本次执行已有的 Result。执行成功后，仅在本次执行缺少 Result 且有有效的最终文字回复时，才根据 `EnableSummary` 和 `ResponseSchema` 生成 Result。Agentflow 中每次节点执行独立判断。

流式回复在聚合完成后生成 Result。服务端将新增的 Result 写入历史并发送给客户端。Agentflow 下游优先接收当前节点的 Result，流程级 Output Summary 继续根据流入 Output 的消息生成。详见 [Agentflow 节点 Result 透传](2026-11-29-Agentflow节点Result透传.md)。

### Only Turn Result

在 [Conversation Settings](../../src/clients/packages/chat/src/ui-web/pages/chat/chat-workspace.tsx) 中将开关命名为 `Only Turn Result`，默认关闭。用户从左侧对话列表顶部的信息按钮进入设置。开关说明应注明支持 Steer 的 Agent 仍可接收追加输入。

开启后，服务端仅推送 Result、控制消息和错误消息，自动拒绝提问及工具审批。独立 Agent 和 Agentflow 节点均根据引擎能力及交互策略判断是否允许 Steer。

[AgentExecutionBindings](../../src/server/Agw.Agents.Execution/Agents/Turns/AgentExecutionBindings.cs) 根据上述规则绑定 Steer 输入通道。[AgentExecutionNodeAgent](../../src/server/Agw.Agents.Execution/Agentflows/Context/AgentExecutionNodeAgent.cs) 使用同一规则设置 `Steerable`。已送达的输入进入本轮历史，生成 Summary 时按送达顺序纳入。未送达的输入退回客户端。

## 数据库及接口

沿用现有数据库结构和通信协议。客户端继续通过 `resultOnly` 传递设置，服务端使用 `ResultOnly`。Result 使用已有的消息类型、格式和来源字段。

## 测试计划

### 单元测试

- 在 `AgentTurnSummaryServiceTests` 中验证三个问题分别对应“做点喜欢的事”“创作与表达”“陌生的小城”。检查发送给 Summary 模型的内容，覆盖选项、多选、自定义回答、备注和取消状态。
- 验证多次工具调用的名称、参数和完整结果按 `CallId` 对应，连续问答、Steer 和 Agent 回复顺序正确。
- 在 `AgentTurnExecutorTests` 中覆盖已有原生 Result、关闭 Summary、开启 Summary、结构化 JSON 和缺少最终文字回复。验证复制的正文与原文一致，消息 ID 独立且来源正确。

### 集成与回归测试

- 在 `InProcess` 和 `Distributed` 中验证跨 Turn 隔离、人工回答后继续执行以及 Checkpoint 恢复，检查本轮历史完整且没有重复。
- 覆盖 Agentflow 循环、并发、嵌套和同一 Agent 出现在多个节点的情况。检查当前节点的历史范围、下游收到的 Result 及流程级 Output Summary。
- 验证流式与非流式输出、历史回放和原生 Result 的保留。关闭 Summary 时，普通模式显示原始回复和追加的 Result。
- 开启 `Only Turn Result`，覆盖 System Agent、External Agent 和 Agentflow 节点。检查输出过滤、提问和审批的自动拒绝，以及 Steer 的接收、送达、历史记录和退回。
- 运行相关后端单元测试、集成测试和客户端测试，检查 Conversation Settings 中的开关名称、说明、默认值及设置传递。
