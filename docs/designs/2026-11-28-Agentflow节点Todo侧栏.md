# Agentflow 节点 Todo 侧栏

## 名词解释

- **Agent 调用**指叶节点关联的 Agent 从进入运行方法到返回、失败或取消的一次执行。同一节点在一个 Turn 内可以执行多次。
- **`runId`** 是服务端为每次 Agent 调用分配的唯一标识。`nodeId` 指向 Turn 的顶层节点，`nodePath` 标识实际调用发生的位置，包括嵌套 Agentflow 和 Block 成员。

## 背景

`ChatAside` 通过 `getCurrentTurnTodoItems` 读取同一个 Turn 内最新的 `tool-todo-snapshot`。Agentflow 的多个节点共用该 Turn，因此节点切换后会继续显示前一个节点的列表，直到有新快照送达。节点状态已经通过独立的执行事件送达客户端。 [侧栏数据来源](../../src/clients/packages/chat/src/ui-web/components/message/chat.tsx) · [Todo 投影](../../src/clients/packages/chat-core/src/conversation-render-model.ts)

## 设计目标

### 功能目标

1. 在 Web 和 Desktop 的 Chat 侧栏显示当前 Agent 调用的 Todo。新节点开始时清空，收到新调用的快照后显示。Turn 结束后隐藏卡片。
2. 支持节点重复执行、嵌套 Agentflow、Block 成员切换和并行执行。
3. 恢复仍在执行的 Agentflow 时，按服务端记录恢复当前列表。聊天记录中的 Todo 工具卡片继续按历史消息展示。

### 技术目标

- 复用执行 Hub、`turnSequence`、InProcess 广播和 Distributed 事件存储。运行期间通过现有推送更新，侧栏切换无需额外请求。
- 通过 `turnId` 和 `runId` 确认快照归属，使实时推送、重复投递和断线恢复得出一致的状态。

## 总体设计

`AgentflowNodeScopedAgent` 在叶节点运行边界报告开始、Todo 更新和结束。`AgentflowTurnExecutor` 将报告写入现有 Turn 事件流。`ExecutionSessionManager` 按会话维护活动调用，`ChatAside` 渲染其中最近开始且仍然活动的一次调用。现有 `agentflow-node-status` 继续驱动节点状态区。它只标识顶层节点，还用于表示审批状态。

独立 Agent 的执行边界就是 Turn。侧栏读取活动 `turnId` 下现有的 Todo 快照。Agentflow 使用调用级状态，这样节点切换可以在下一条聊天消息出现前生效。

## 数据库设计

Distributed 使用 `execution_stream_entry` 保存 `agentflow-todo` 事件，恢复查询使用现有 `(turn_id, message_type, turn_sequence)` 索引。InProcess 从同一 Turn 的 `TurnBroadcast` 读取事件。侧栏状态随执行事件的现有保留周期清理，数据库结构保持原样。

## 详细设计

### 显示当前 Agent 的 Todo

- 独立 Agent 从 `agw-turn-start` 确定当前 `turnId`，仅接受该 Turn 的 Todo 快照。分离和重新挂接视图时，可从会话管理器中匹配 `turnId` 的活动消息恢复。若重新连接后手头没有该 Turn 的快照，卡片保持隐藏，直到收到同一活动 Turn 的快照。
- Agentflow 的每次调用以空列表开始。只有属于该次调用的快照可以更新列表。空快照清空卡片。调用结束、Turn 完成、失败或中断时清理相应状态。没有活动 Agent 的关卡，以及只执行流程控制的节点，显示空白。
- 并行执行时显示最近开始且尚未结束的 Agent。后一调用刚开始时显示空白，即使先前调用仍在更新 Todo。后一调用结束后，如果先前调用仍在运行，则显示它的最新列表。
- 仅使用现有会产生 Todo 快照的工具和 Engine。调用首次发布的快照可以包含这次调用从自己的 Agent 会话中读取的已有任务。切换节点时清理的是侧栏显示状态，Agent 的 Todo 会话状态继续由工具和 Engine 管理。
- 侧栏读取事件时处理的是列表快照，每次完整替换。System Agent 使用现有 `AgwTodoProvider` 的全量状态。`todos_get_remaining` 的聊天工具卡片仍展示未完成项，侧栏从同一工具调用时点的全量状态更新。ACP 的 `acp_plan` 使用 Engine 返回的完整列表。

### 生成并归属执行事件

1. `AgentflowNodeScopedAgent` 在叶节点的流式和非流式路径共用调用报告逻辑。准备好节点作用域后，在调用 `InnerAgent` 前生成 `runId` 并报告 `started`。服务端从节点执行作用域读取 `nodeId` 和 `nodePath`。嵌套 Agentflow 和 Block 容器转发内部叶节点的输出，容器本身不建立 Todo 列表。
2. 在叶节点处理输出时，使用该次调用捕获自己的 Todo 快照并报告 `updated`。从现有 `tool-todo-snapshot` 转换出侧栏数据，System Agent 生成 `todos_get_remaining` 的快照时一次读取全量状态，再生成未完成项和全量两份视图。侧栏事件只携带展示字段，不保存完整工具参数或结果。
3. 调用收尾时报告 `ended`。审批如果在调用内部等待，列表保留到调用返回。如果审批使调用返回，则清空，继续执行时产生新的 `runId`。Agentflow 执行进入新运行段时发布 `reset`。运行段挂起时也发布 `reset`，这样 checkpoint 续跑或 Durable worker 接管时不会继续使用前一段的活动调用。用户从 checkpoint 开启新分支时使用新 `turnId`。
4. 复用 `AgentflowInputMessages` 连接节点包装层与 `AgentflowTurnExecutor` 的方式。将上述报告通过同一个 Turn 内观察通道依序交给 Runner。开始事件先于该次调用的快照，结束事件在该次调用最后一份快照之后。Runner 正常结束时消费已入队的报告，取消时释放等待中的生产者并由 Turn 结束消息清理侧栏。Runner 为每次报告分配独立的 `messageId`，因此 ACP 多次更新同一个 Plan 时，每次更新都能送达。聊天中原有的 `tool-todo-snapshot` 继续用于工具卡片和历史保存。

`ExecutionSessionManager` 在消息批处理前应用这些执行事件，并通过现有会话订阅通知 Chat。状态按 `runId` 存放活动调用、开始顺序及最新列表。`updated` 只更新已经开始且仍活动的调用，`ended` 删除对应调用，`reset` 清空该 Turn 的所有调用。新的 `agw-turn-start` 建立新状态，`agw-turn-finished` 关闭状态。每条事件都校验 Turn 归属，重复或过期序号不更新侧栏。即使两个调用的 Todo 条目 ID 都从 `1` 开始，也各自用本次调用的列表渲染。

聊天过程事件沿用 `ResultOnly` 和非流式输出的过滤规则。侧栏事件不进入模型输入和对话历史，也不改变已有 `tool-todo-snapshot` 的历史渲染。

### 断线恢复及兼容性

- 扩充现有 `GetAgentflowNodeStatuses` 的响应，增加可选的 `todo` 字段。快照从 `agw-turn-start`、`agentflow-todo` 和 `agw-turn-finished` 依序计算，返回截至 `throughSequence` 仍活动的所有调用，按开始顺序排列。`throughSequence` 取本次计算所读取的最后一条相关事件序号。读取时遇到结束事件则返回 `null`。继续使用 Hub 当前用户、项目、对话和 Turn 的校验。
- Distributed 沿用先取得恢复快照、再订阅的顺序。恢复快照的版本只作用于侧栏，原来的 Durable cursor 继续控制消息回放。重播时侧栏跳过已包含在快照中的事件，其他消息按原流程处理。快照到达时，如果执行已结束、Turn 已变更，或侧栏已经应用了更新序号，则保留客户端当前状态。对没有 cursor 的订阅，按原流程从头重播。
- InProcess 重新打开页面后，在原连接存活期间，通过现有恢复轮询刷新 Todo 和节点状态。来自旧连接或旧 Turn 的快照会被丢弃。确认原执行结束后清空卡片。
- 新版客户端收到旧版服务端的快照或重播旧事件时，Agentflow 侧栏在取得带调用身份的事件前保持空白。旧版客户端继续读取原有节点字段，通过已有的 `presentation: "control"` 隐藏新消息。新消息的节点归属放在 `source` 内，避免触发旧客户端对聊天消息的 Block 成员识别。缺少调用归属的历史 `tool-todo-snapshot` 仍可用于聊天工具卡片。

## 接口文档

`/api/hubs/exec` 的 `ReceiveMessage(AgwMessage)` 增加系统消息类型 `agentflow-todo`。`contents` 为空数组，Turn 事件流统一写入 `turnId` 和 `turnSequence`。附加属性示例如下。

```json
{
  "type": "agentflow-todo",
  "presentation": "control",
  "turnId": "0195f3a2-6b90-7c11-8d3e-5a4b3c2d1e0f",
  "turnSequence": 16,
  "phase": "updated",
  "runId": "0195f3a2-6b90-7c11-8d3e-5a4b3c2d1e11",
  "source": { "nodeId": "review", "nodePath": "review/check" },
  "items": [{ "id": 1, "title": "检查变更", "isComplete": false }]
}
```

- `started`、`updated`、`ended` 携带 `runId` 及 `source`。`items` 只在 `updated` 发送，条目保留 `id`、`title`、可选 `description` 和 `isComplete`。
- `reset` 携带 `type`、`presentation`、`phase`、`turnId` 和 `turnSequence`。
- `GetAgentflowNodeStatuses(projectId, conversationId, turnId)` 可返回 `todo: { throughSequence, activeRuns }`。`activeRuns` 的元素包含 `runId`、`source` 和 `items`，还未发布快照的调用使用空列表。

## 测试计划

### 单元测试

- `chat-core` 验证 A 有 Todo，切到 B 后立即清空，B 有新快照后显示 B；B 一直没有快照时保持空白。覆盖同一节点重复运行、两个节点使用相同 Todo ID、空快照和并行调用结束顺序。
- `chat-runtime` 验证重播序号重叠、过期查询响应、`reset`、Turn 结束、会话切换和独立 Agent 活动 Turn 的 Todo 选择。历史消息加载不能改变 Agentflow 侧栏。
- 服务端验证 `started`、`updated`、`ended` 的顺序，确认快照只返回活动调用，并覆盖嵌套路径、审批续跑、取消及 Durable 运行段接管。

### 集成测试

- 在 InProcess 和 Distributed 分别执行含两个 Agent 的线性 Agentflow。让第二个节点在输出 Todo 之前等待，核对切换时卡片已隐藏，再验证它只显示第二个节点的新快照。
- Distributed 在两个节点之间断开，分别从已有 cursor 和空 cursor 恢复。InProcess 在原执行活动时重新打开页面。两种模式都验证恢复后的列表与持续连接一致，并验证其他用户或其他对话无法取得快照。

### 回归测试

- 在 Web 和 Desktop 共用的 `ChatAside` 组件测试中验证有数据时显示条目和完成计数，空列表时隐藏卡片。验证聊天工具卡片、节点状态区和 `ResultOnly` 输出仍遵循各自现有规则。
