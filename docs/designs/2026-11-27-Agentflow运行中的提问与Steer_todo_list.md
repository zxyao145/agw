# Agentflow 运行中的提问、等待回答与 Steer 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标：** Agentflow 中每个 Agent 节点的每次执行都是一个 Agent 执行实例，与普通运行共用执行核心（运行实例创建、Step 循环、审批批次、Steer、交互策略、Result、会话保存）；Agentflow 只负责路由。节点可以提问、等待回答、接收 Steer，行为与普通运行一致。

**架构：** 从 `AgentTurnExecutor` 抽出 `AgentExecutionRunner`，普通 Turn 与 `AgentExecutionNodeAgent`（Agent 节点 executor 使用的 `AIAgent`）都调用它。实例进入等待时节点只向 Workflow 交出一个等待句柄 `agw_execution_wait`，实例由 Turn 驱动（InProcess 留在 `AgentExecutionRegistry`，Distributed 存入 `execution_instance`），结束后才回应句柄并把最终响应交给下游。节点会话、原生会话与模型历史按逐级编码的完整节点路径保存；权限模式与模式按节点选择。

**技术栈：** ASP.NET Core / EF Core（.NET 10）、Microsoft.Agents.AI（MAF 1.21）Workflows、SignalR、A2A SDK 1.0.0-preview2、CodexSdk.AppServer 10.0.4、xUnit v3；React、React Native、node:test + tsx、Jest、Playwright。

**设计文档：** `docs/designs/2026-11-27-Agentflow运行中的提问与Steer.md`。每个任务都以设计文档对应章节为准（任务标题后注明章节），本计划只写设计文档没有确定的实现决定：文件、签名、测试与命令。

## 全局约束

- 工作区中与本功能无关的未提交改动不修改、不格式化。开始任务 1 之前运行一次 `dotnet build Agw.slnx` 与 `pnpm typecheck`（在 `src` 下），记录已经存在的失败。
- 注释使用中文与英文两种语言，技术术语保持英文，不写过多注释。
- C#：只用 `DateTimeOffset` 与 `TimeProvider`；预期失败抛出 `AgwException(ErrorCodes.X[, message])`，不新增错误码；日志使用结构化模板，字段按设计文档第 7 节；不用 `#region`；不写空 `catch`；写法遵循 `docs/human/2.csharp-coding-rules.md`。Behavior、DomainService、ApplicationService 的划分遵循 `docs/human/5.domain-architecture.md`。
- 失败时立即抛出，不加兜底逻辑。
- 测试使用真实实现，不使用 mock、fake 或只为通过测试的写法；脚本化的测试 Agent 使用现有的 `tests/Agw.Agents.Tests/TestExecutionAgents.cs`、`AgentflowTurnTestHost.cs`、`Acp/AcpTestAgent.cs`、`A2A/A2ATestAgentServer.cs`。C# 测试名为 `Method_Condition_ExpectedResult`；未写明文件的 C# 测试都在 `tests/Agw.Agents.Tests/`。
- 临时文件放在 `.scratch/agentflow-steer-plan/` 下（`.scratch/` 已列在 `.gitignore` 中），不读写 `/tmp`。超过一行的 Bash 命令先写成该目录下的脚本再运行。
- 不用 Git 回滚代码；不用 `sed`、脚本或 heredoc 修改代码。
- 只在用户要求时提交，本计划不包含提交步骤。
- 不修改 `docs/human/` 与 `docs/designs/` 中已提交的文件。
- 格式化：每个任务的最后一步运行 `dotnet csharpier format <本任务改动的 .cs 文件>`；客户端在 `src` 下执行 `pnpm fmt`。
- 下文的 `dotnet test` 命令都在前面加 `env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS`。按类运行：`dotnet test --project tests/<Project> --filter-class "*<Class>"`（可以重复 `--filter-class`）；按方法运行：`--filter-method "*<Name>"`。同一条命令不要同时使用 `--filter-class` 与 `--filter-method`（会运行零个测试）。输出 "Zero tests ran" 时，先 `dotnet build tests/<Project>`，再运行 `dotnet tests/<Project>/bin/Debug/net10.0/<Project>.dll -method "*<Name>"`。
- 标为【Postgres】的测试在命令前加 `AGW_TEST_POSTGRES_CONNECTION_STRING="Host=localhost;Database=postgres;Username=postgres;Pooling=false"`，测试类沿用 `DurableTestConnections.cs` 的连接方式；其余 Durable 测试使用 `TestDurablePersistence.cs`（SQLite）。
- 单个客户端测试文件：在 `src/clients` 下执行 `pnpm --filter <包名> exec tsx --test <相对包目录的文件路径>`；Mobile 用 `pnpm --filter @agw/mobile test -- <文件>`。
- 手动启动 Host 时传入空闲端口（避开 3000、3001、3101、30816、30817）、`.scratch/agentflow-steer-plan/` 下的 `--AgwDataDir` 与 `--AgwLogDir`，并移除继承的 `ASPNETCORE_ENVIRONMENT`、`ASPNETCORE_URLS`。
- 设计文档“待验证事项”中的条目在对应任务的第一步以测试验证。验证测试显示 MAF、Codex 或 A2A 的实际行为与设计不同时，停止该任务，报告实际行为，由用户决定设计如何修改。
- 改动实体、实体列、持久化访问或模块边界的任务都运行 `dotnet test --project tests/Agw.Architecture.Tests`；访问代码变化时同步更新 `RawPersistenceInventoryTests` 的清单，使其与实际访问完全一致。
- EF migration 只在用户确认后生成（任务 37）。在那之前测试数据库由 `EnsureCreatedAsync` 按模型建立。
- 固定值：
  - 等待句柄：函数名 `agw_execution_wait`，调用 ID `agw_execution_wait:{executionId:N}`。
  - 消息附加属性键：`executionId`、`nodeId`、`nodePath`、`nodeName`、`activationIndex`、`agentId`、`steerable`、`permissionMode`、`interactionIds`、`pending`；隐藏标记 `Agw.ResultOnlyHidden`；请求来源 `Agw.FlowRequest`（内容 `nodePath`、`portId`）。
  - 消息类型 `agent-execution-status`，状态 `running`、`waiting`、`completed`、`failed`。
  - 节点会话键 `{根 Agentflow Id:N}:{SHA-256(UTF-8 节点路径) 小写十六进制}`（97 个字符）；节点历史范围 `agentflow:{根 Agentflow Id:N}:node:{同一个散列}`（112 个字符）。路径段编码 `%`→`%25`、`/`→`%2F`。
  - 节点入口 executor ID `{nodeId}.inbox`。
  - 工具名：`agw_user_reply`、`RequestPlanReview`、`PiExtensionUI`、`request_user_input`；Codex 功能键 `features.default_mode_request_user_input`。
  - 文案：`Distributed execution supports System Agents, A2A Agents and ACP Agents.`；`No node in this Agentflow accepts input while it is running.`；`No running agent accepts input right now.`；`request_user_input requires an active interactive channel.`；`The remote A2A agent did not report whether it received the reply.`；`Plan review requires an active approval channel.`；`Review the plan for {块名}.`；`{块名} stalled and made a new plan. Review it.`；`{块名} needs a manager model.`；`{name} is waiting for your reply.`；遮蔽值 `******`；Codex 备注前缀 `user_note: `；节点提问说明见设计文档 3.3 的代码块。

## Review Focus

1. InProcess 中某个 System Agent 实例正在等待审批批次时用户停止 Turn：Turn 以 Interrupted 结束，不停在等待 `agw_execution_wait` 回应的位置；实例关闭，剩余 Steer 以 `steer-returned` 交还。任务 15 测试 `AgentflowTurnExecutor_InterruptWhileInstanceWaiting_EndsTurnAndClosesInstance`。
2. 一个分支失败时另一个分支的实例正在等待回答：Turn 以失败结束，等待中的实例关闭，`turn-finished` 写出后客户端清除它的待回答卡片。任务 15 测试 `AgentflowTurnExecutor_BranchFailsWhileOtherWaits_FailsTurnAndClosesWaitingInstance`。
3. 对正在等待回答的实例发送 Steer：受理成功，回答之后实例继续时在下一次模型调用之前送达。任务 17 测试 `NodeAgent_SteerWhileWaiting_DeliveredAfterAnswer`；任务 21 测试 `NodeAgent_Durable_SteerWhileWaiting_DeliveredAfterAnswer`。
4. `SetPermissionModeCommand` 只带 `agentflowId`、`nodePath`、`agentId` 中的一部分：返回 `InvalidParam`，执行设置不变。任务 5 测试 `SetPermissionModeAsync_PartialNodeFields_ReturnsInvalidParam`。
5. A2A `reply` 的回答带 6 张图片或一张超过 5 MB 的图片：提交时返回 `InvalidParam`，请求保留，可以再次回答。任务 4 测试 `InteractionRules_ReplyImageOverLimit_Rejected`。

---

## 阶段一：标识、规则与权限

### 任务 1：节点路径规则（设计文档 名词解释、1.2）

**文件：**
- 新增：`src/server/Agw.Agents/Definitions/Domain/Rules/AgentflowNodePathRules.cs`
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Context/AgentflowNodeScopedAgent.cs`（`ResolveNodePath`）、`src/server/Agw.Agents.Execution/Agentflows/AgentflowBlockMemberKey.cs`，以及 `Agentflows/` 下全部以 `{父路径}/{nodeId}` 连接路径的位置，HumanGate 的 `NodePath` 在内（用 `git grep -n '}/{' -- src/server/Agw.Agents.Execution/Agentflows` 查找）
- 测试：新增 `tests/Agw.Agents.Tests/AgentflowNodePathRulesTests.cs`

**接口：**
- 产出 `public static class AgentflowNodePathRules`：
  - `string EncodeSegment(string segment)`；`IReadOnlyList<string> DecodeSegments(string nodePath)`。
  - `string Append(string? parentNodePath, string segment)`：编码路径段后连接；父路径为空时返回编码后的路径段。
  - `string MemberSegment(string blockNodeId, string memberId)`：返回编码前的 `{blockNodeId}.{memberId}`。
  - `string SessionKey(Guid rootAgentflowId, string nodePath)`；`string HistoryScope(Guid rootAgentflowId, string nodePath)`。

- [ ] **步骤 1：写失败的测试**
  - `NodePath_NodeIdWithSlash_DiffersFromNestedPath`：`Append(null, "left/coding")` 等于 `left%2Fcoding`；`Append(Append(null, "left"), "coding")` 等于 `left/coding`；两者的 `SessionKey` 不同，`HistoryScope` 不同。
  - `NodePath_EncodedSegments_RoundTrip`：依次 `Append` 路径段 `a%2Fb`、`x/y`、`m.n`，`DecodeSegments` 返回这三项原值。
  - `NodeSessionKey_SameSubflowReferencedTwice_DistinctKeys`：`left/coding` 与 `right/coding` 的键不同。
  - `NodeSessionKey_LongPath_FitsColumnLength`：20 级、每级 30 个字符的路径；`SessionKey` 长度 97，`HistoryScope` 长度 112 并以 `agentflow:{id:N}:node:` 开头。
- [ ] **步骤 2：运行测试，确认失败**：`dotnet test --project tests/Agw.Agents.Tests --filter-class "*AgentflowNodePathRulesTests"`，预期编译失败。
- [ ] **步骤 3：实现**，并把查到的路径连接位置全部改为 `Append`；块成员路径段使用 `MemberSegment` 后再 `Append`。
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*AgentflowNodeScopedAgentTests`、`*AgentflowNodeStatusTests`、`*AgentflowTurnExecutorTests`、`*AgentflowWorkflowCompilerTests`。
- [ ] **步骤 5：格式化**

### 任务 2：执行实例标识与交互身份（1.1 审批批次按实例区分、1.3）

**文件：**
- 修改：`src/server/Agw.Agents.Contracts/Execution/AgentExecutionContext.cs`（`AgentflowNodeExecution`）、`src/server/Agw.Agents.Contracts/Execution/HumanInteraction.cs`（`InteractionSource`）
- 修改（`Agw.Agents.Execution`）：`Context/ExecutionScope.cs`、`HumanInteraction/HumanInteractionContextAccessor.cs`、`HumanInteraction/Application/InteractionIdentity.cs`、`HumanInteraction/Application/InteractionRequestRegistry.cs`（含 `IInteractionRequestRegistry`）、`HumanInteraction/Infrastructure/Maf/MafApprovalAdapter.cs`、`HumanInteraction/Application/ResolvedHumanInteractionChannel.cs`、`Agents/Turns/AgentTurnExecutor.cs`（`DecideBatchAsync`），以及调用 `Register`、`Find`、`ForProviderRequest`、`ForBatch` 的全部位置（`git grep -nE "\.(Find|Register)\(|ForProviderRequest|ForBatch" -- src/server`）
- 测试：修改 `InteractionIdentityTests.cs`；新增 `InteractionRequestRegistryTests.cs`、`ResolvedHumanInteractionChannelTests.cs`

**接口：**
- 产出：
  - `AgentflowNodeExecution.ExecutionId`：`Guid { get; init; }`，任务 12 在实例开始时写入。
  - `ExecutionScope.ExecutionId`：`Context.Node?.ExecutionId ?? TurnId`。
  - `InteractionSource.ExecutionId`：`Guid?`；`HumanInteractionContextAccessor.Source` 取 `scope.ExecutionId`。
  - `InteractionIdentity.ExecutionId`；`Create(Guid turnId, Guid executionId, string nodeId, int activationIndex, int stepIndex, string providerRequestId, string? callId)`；`ForProviderRequest(Guid executionId, string scopeId, string providerRequestId)`；`ForBatch(Guid executionId, string scopeId, IEnumerable<string> providerRequestIds)`。两参数的 `ForProviderRequest(string nodeId, string providerRequestId)` 保留，只用于 HumanGate 与计划审核。
  - `IInteractionRequestRegistry.Find(Guid executionId, string scopeId, string providerRequestId)`，键 `(ExecutionId, ScopeId, ProviderRequestId)`；从保存的目录恢复使用同一个键。
  - `MafApprovalAdapter.CreateRequest` 增加参数 `Guid executionId`。

- [ ] **步骤 1：写失败的测试**
  - `InteractionIdentity_SameRequestIdDifferentExecutions_DoNotMatch`：相同 scopeId 与请求 ID、两个 executionId，`ForBatch` 结果不同，`ForProviderRequest` 结果不同；相同输入两次计算结果相等。
  - `InteractionIdentity_ForProviderRequest_IncludesExecutionId`：普通运行以 `turnId` 作为 executionId 时，结果与以另一个 Guid 计算的不同。
  - `InteractionRequestRegistry_SameRequestIdDifferentExecutions_RegistersBoth`：两个 executionId 以相同 `(scopeId, requestId)`、不同内容登记都成功，`Find` 各自返回自己的请求；同一个 executionId 以不同内容再次登记仍然被拒绝。
  - `ResolvedHumanInteractionChannel_SameNodeDifferentExecution_DoesNotMatch`：已保存回答的 `Source.ExecutionId = A`，以 `ExecutionId = B`、相同 `NodeId`、`CallId`、工具名与输入形式读取时得不到回答，以 A 读取时得到。
- [ ] **步骤 2：运行测试，确认失败**：`--filter-class "*InteractionIdentityTests" --filter-class "*InteractionRequestRegistryTests" --filter-class "*ResolvedHumanInteractionChannelTests"`。
- [ ] **步骤 3：实现**。`DecideBatchAsync` 传入 `scope.ExecutionId`。
- [ ] **步骤 4：运行测试，确认通过**：上面三个类与 `*MafInteractionIntegrationTests`、`*HumanInteractionRegressionTests`、`*InProcessInteractionSessionTests`、`*AgentTurnExecutorTests`、`*DurableInteractionStateTests`。
- [ ] **步骤 5：格式化**

### 任务 3：待处理集合按实例计数，回答按请求上的权限模式规范化（1.1、1.5）

**文件：**
- 修改：`HumanInteraction/Application/PendingInteractionSet.cs`、`HumanInteraction/InProcess/InMemoryPendingInteractionSet.cs`、Durable 实现（`git grep -ln ": PendingInteractionSet" -- src/server`）
- 修改：`HumanInteraction/Durable/Contracts/DurableHumanInteractionContracts.cs`（持久交互快照中的待回答请求）
- 修改：`HumanInteraction/InProcess/InProcessInteractionSession.cs`
- 测试：`PendingInteractionSetTests.cs`、`InProcessInteractionSessionTests.cs`、`DurableInteractionStateTests.cs`

**接口：**
- 消费：任务 2 的 `InteractionIdentity.ExecutionId`、`InteractionSource.ExecutionId`。
- 产出：
  - 登记批次的方法增加参数 `AgwPermissionMode? permissionMode`（登记它的作用域的 `Context.PermissionMode`），条目保存它；`TryResolveAsync` 以条目上的值调用 `InteractionRules.ValidateAndNormalize`。
  - 轮数按 `ExecutionId` 计数；快照保存 `IReadOnlyDictionary<Guid, int> RoundsByExecution`，Durable 恢复时按实例读取。
  - 持久快照中的待回答请求新增 `string ResumeUnitId`、`AgwPermissionMode? PermissionMode`、`string? ReplyMessageId`（`ReplyMessageId` 由任务 32 写入）。审批批次的请求取批次 ID，单独的请求取交互 ID。
  - `InProcessInteractionSession.RegisterPermissionState(Guid executionId, InteractionPermissionState state)` 与 `UnregisterPermissionState(Guid executionId)`；回答按请求 `Source.ExecutionId` 找到状态，找不到时抛出 `AgwException(HumanInteractionNotFound)`。Turn 作用域在 Turn 开始时以 `turnId` 登记。

- [ ] **步骤 1：写失败的测试**
  - `PendingInteractionSet_RoundsCountedPerExecution`：两个 executionId 各登记 17 批被拒绝的批次，没有异常；同一个 executionId 的第 `MaxToolApprovalRounds + 1`（33）批抛出 `AgentExecutionFailed`。
  - `PendingInteractionSet_AnswerNormalizedByInstancePermissionMode`：集合以 Turn 模式 `AlwaysAsk` 创建；以 `AllowSameArguments` 登记的批次收到批准回答后，规范化结果为 `AlwaysArguments`；以 `AlwaysAsk` 登记的批次为 `Once`。
  - `InProcessInteractionSession_AnswerUsesSourceExecutionPermissionState`：两个 executionId 登记不同的权限状态，回答按请求来源使用对应的状态。
  - `DurableInteractionState_Snapshot_CarriesResumeUnitAndPermissionMode`：快照写出再读入后两个字段与按实例的轮数不变。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面三个类与 `*AgentTurnExecutorTests`、`*MafInteractionIntegrationTests`。
- [ ] **步骤 5：格式化**

### 任务 4：回答在提交时按 inputKind 校验，questions 载荷新字段（3.4、接口文档 questions）

**文件：**
- 修改：`HumanInteraction/Application/InteractionRules.cs`
- 修改：`src/server/Agw.Tools/Impl/Tools/Basic/AskUserQuestionTool.cs`（`ValidateAnswers` 改为 `public`，供 `InteractionRules` 调用）
- 修改：`HumanInteraction/InProcess/InProcessInteractionSession.cs`（校验在移除 pending 之前）、`Persistence/Durable/DurableExecutionStore.cs`（校验在保存回答之前）
- 测试：`InteractionRulesTests.cs`、`InProcessInteractionSessionTests.cs`

**接口：**
- 产出：`InteractionRules.ValidateAndNormalize` 对 `UserInputInteraction` 按 `inputKind` 校验：
  - `questions`：先调用 `AskUserQuestionTool.ValidateAnswers`；再对每个问题检查 `allowOther = false`（缺省为 true）时答案是选项的 `label` 之一，`options` 为空时答案是非空文字。答案按问题文字对应，与现有 `ask_user_question` 相同。
  - `reply`：`responseData.input` 经 `AgwMessageUtil.CreateUserChatMessage` 转换，内容非空；图片数量与大小由该方法的现有检查（5 张、每张 5 MB）抛出。
  - 流程关卡请求 `ToolName = "RequestPlanReview"`：`choiceId = revise` 时 `responseText` 不能为空。
  - 校验失败抛出 `AgwException(InvalidParam)`，pending 保留。

- [ ] **步骤 1：写失败的测试**
  - `InteractionRules_QuestionsAnswerNotInOptions_RejectedAndPendingKept`：`allowOther = false` 的问题以不在选项中的答案提交，`InvalidParam`；InProcess 会话中请求仍可再次回答。
  - `InteractionRules_QuestionsWithoutOptions_RequiresText`：`options` 为空数组时空答案被拒绝，非空文字通过。
  - `InteractionRules_ReplyWithImage_Accepted`、`InteractionRules_EmptyReply_Rejected`。
  - `InteractionRules_ReplyImageOverLimit_Rejected`：6 张图片，以及一张超过 5 MB 的图片，各返回 `InvalidParam`。
  - `InteractionRules_PlanReviewReviseWithoutText_Rejected`：`revise` 且 `responseText` 为空返回 `InvalidParam`；`approve` 不带文字通过。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`*InteractionRulesTests`、`*InProcessInteractionSessionTests`、`*BuiltInInteractionIntegrationTests`，以及 `dotnet test --project tests/Agw.Tools.Tests`。
- [ ] **步骤 5：格式化**

### 任务 5：执行设置中的节点权限模式与权限版本（1.5）

**文件：**
- 新增：`src/server/Agw.Agents/Definitions/Contracts/AgentflowNodePermissionMode.cs`
- 修改：`Runtimes/ExecutionSettings.cs`、`Commands/Permission/SetPermissionModeCommand.cs`、`Commands/Setting/SettingCommand.cs`、`Commands/Setting/SettingCommandMapper.cs`、`Inbound/Connections/ExecutionConnectionContext.cs`（`SetPermissionModeAsync` 与写出 `permission-status` 的位置）、`Persistence/Durable/DurableExecutionMapper.cs`（执行清单）
- 测试：`ExecutionSettingsTests.cs`、`ExecutionConnectionTests.cs`、`DurableExecutionPermissionTests.cs`

**接口：**
- 产出：
  - `public sealed record AgentflowNodePermissionMode(Guid AgentflowId, string NodePath, Guid AgentId, AgwPermissionMode? PermissionMode)`，带静态方法 `AgwPermissionMode? Resolve(IReadOnlyList<AgentflowNodePermissionMode> modes, Guid agentflowId, string nodePath, Guid agentId, AgwPermissionMode? turnMode)`：三项标识都相等且 `PermissionMode` 不为空时返回它，否则返回 `turnMode`。任务 6 与本任务都用它，规则只有一份。
  - `public sealed record NodePermissionModeEntry(Guid AgentflowId, string NodePath, Guid AgentId, AgwPermissionMode? PermissionMode, long PermissionVersion)`。
  - `ExecutionSettings.NodePermissionModes : IReadOnlyList<NodePermissionModeEntry>`；`PermissionModeVersion : long`；`WithNodePermissionModes(IReadOnlyList<AgentflowNodePermissionMode> selections)`（与现有列表逐项核对，变化的项与消失的项写入新的计数；消失的项保留为 `PermissionMode = null`）；`WithNodePermissionMode(AgentflowNodePermissionMode selection)`；`ResolveNodePermission(Guid agentflowId, string nodePath, Guid agentId) : NodePermission`，`public readonly record struct NodePermission(AgwPermissionMode? Mode, long Version)`，版本按设计文档 1.5 的取值规则。`WithPermissionMode` 同时写入 `PermissionModeVersion`。
  - `SetPermissionModeCommand.AgentflowId : Guid?`、`NodePath : string?`、`AgentId : Guid?`。
  - `permission-status` 新增 `activeNodePermissionModes`、`nextNodePermissionModes`（四个字段，不含版本与已清除的项）。
  - 执行清单的执行设置新增 `nodePermissionModes`（含版本）与 `permissionModeVersion`。

- [ ] **步骤 1：写失败的测试**
  - `NodePermissionVersion_OtherNodeChanged_Unchanged`：修改节点 A 的选择、以及 B 有自己的选择时修改 Turn 模式，B 的 `ResolveNodePermission(...).Version` 不变。
  - `NodePermissionVersion_SwitchedAndReturned_Changes`：B 从 `AllowSameArguments` 切到 `AlwaysAsk` 再切回，版本大于原值；清除 B 的选择后版本也变大，模式回到 Turn 模式。
  - `ResolveNodePermission_OtherAgentflowOrAgent_UsesTurnMode`：选择属于另一个 Agentflow，或 `AgentId` 不同，返回 Turn 模式与 `PermissionModeVersion`。
  - `SetPermissionModeAsync_PartialNodeFields_ReturnsInvalidParam`：只带 `nodePath`，或只带 `agentflowId` 与 `nodePath`，返回 `InvalidParam`，执行设置不变。
  - `SetPermissionModeAsync_NodeFields_WritesNextNodePermissionModes`：活动 Turn 期间设置节点模式，`permission-status` 的 `nextNodePermissionModes` 含这一项，`activeNodePermissionModes` 不变；下一个 Turn 开始后两者相同。
  - `DurableManifest_NodePermissionModes_RoundTrip`：清单写出再读入后列表（含每一项的版本）与 `PermissionModeVersion` 不变。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**。本任务的 `SetPermissionModeAsync` 只保存选择，按节点校验在任务 6 加入。
- [ ] **步骤 4：运行测试，确认通过**：`*ExecutionSettingsTests`、`*ExecutionConnectionTests`、`*DurableExecutionPermissionTests`、`*ExecutionCommandHandlerTests`。
- [ ] **步骤 5：格式化**

### 任务 6：按节点校验权限模式，权限能力列出 Agent 节点（1.5）

**文件：**
- 新增：`src/server/Agw.Agents/Definitions/Agents/AgentflowAgentNodeEnumerator.cs`（在 `Agw.Agents` 的 `AddAgents` 中注册为 scoped）
- 修改：`src/server/Agw.Agents/Definitions/Agents/ExecutionPermissionService.cs`、`src/server/Agw.Agents/Definitions/Contracts/ExecutionPermissionCapabilities.cs`
- 修改：`Turns/TurnAcceptanceService.cs`、`Agentflows/Checkpoints/AgentflowCheckpointStore.cs`（存档恢复的权限校验）、`Inbound/Connections/ExecutionConnectionContext.cs`（`SetPermissionModeAsync`）、`Agentflows/Runtime/AgentflowRuntimeFactory.cs`
- 测试：`ExecutionPermissionServiceTests.cs`、`TurnAcceptanceTests.cs`

**接口：**
- 消费：任务 1 的 `AgentflowNodePathRules`，任务 5 的 `AgentflowNodePermissionMode`。
- 产出：
  - `AgentflowAgentNodeEnumerator.EnumerateAsync(Guid agentflowId, AgentflowRevisionSnapshot snapshot, CancellationToken ct) : Task<IReadOnlyList<AgentflowAgentNode>>`，`public sealed record AgentflowAgentNode(string NodePath, string NodeName, Guid AgentId)`。从根流程按节点遍历，经过协作块成员与嵌套 Workflow（读取定义的方式沿用 `AddDefinitionAgentIdsAsync`），路径由 `AgentflowNodePathRules` 生成。任务 7、33 也使用它。
  - `ExecutionPermissionService.ValidateAgentflowAsync(Guid agentflowId, AgentflowRevisionSnapshot snapshot, AgwPermissionMode? mode, IReadOnlyList<AgentflowNodePermissionMode> nodePermissionModes, CancellationToken ct = default)`。
  - `ExecutionPermissionCapabilities.AgentNodes : IReadOnlyList<AgentflowNodePermissionCapability>`，`public sealed record AgentflowNodePermissionCapability(string NodePath, string NodeName, Guid AgentId, IReadOnlyList<AgwPermissionMode> SupportedPermissionModes, bool SupportsNoTools, string? Reason)`；Agent 目标为空数组。

- [ ] **步骤 1：写失败的测试**
  - `ExecutionPermissionService_Agentflow_ListsAgentNodes`：System 节点 `review` 与 Codex 节点 `coding` 的流程，`AgentNodes` 两项的模式、`supportsNoTools` 与 `reason` 与设计文档接口示例相同；顶层 `SupportedPermissionModes` 为 `[FullAccess]`。嵌套 Workflow 与块成员的节点路径为编码后的完整路径。
  - `ExecutionPermissionService_ValidateAgentflow_NodeModeUnsupported_Rejected`：Codex 节点的节点权限模式为 `AlwaysAsk`（为它选择，以及它没有选择而 Turn 模式为 `AlwaysAsk`）时 `InvalidParam`，消息含节点名与该 Agent 的 `Reason`。
  - `ExecutionPermissionService_ValidateAgentflow_SystemNodeAlwaysAskWithCodexFullAccess_Passes`。
  - `ExecutionPermissionService_NodePermissionMode_OtherAgentflowOrAgentMismatch_UsesTurnMode`：选择属于另一个流程或节点的 Agent 已更换时按 Turn 模式校验。
  - `TurnAcceptanceTests.ExecCommand_AgentflowNodeModeUnsupported_ReturnsInvalidParamWithNodeName`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**。`TurnAcceptanceService`、存档恢复、`SetPermissionModeAsync` 与 `AgentflowRuntimeFactory` 对 Agentflow 目标改用 `ValidateAgentflowAsync`。
- [ ] **步骤 4：运行测试，确认通过**：`*ExecutionPermissionServiceTests`、`*TurnAcceptanceTests`、`*AgentflowCheckpointStoreTests`、`*AgentflowRuntimeFactoryTests`、`*ExecutionConnectionTests`。
- [ ] **步骤 5：格式化**

### 任务 7：输入能力查询按 revision 与节点计算（5.4、6.7、6.8）

**文件：**
- 修改：`src/server/Agw.Agents/Definitions/Contracts/ExecutionInputCapabilities.cs`、`src/server/Agw.Agents/Definitions/Agents/ExecutionInputService.cs`、`src/server/Agw.Agents/Definitions/Controllers/ExecutionInputController.cs`
- 测试：新增 `tests/Agw.Agents.Tests/ExecutionInputServiceTests.cs`

**接口：**
- 消费：任务 6 的 `AgentflowAgentNodeEnumerator`。
- 产出：
  - 【删除】`ForAgentflow()`；`ForAgentflow(IEnumerable<EngineKind> engines, ExecutionProvider provider)`。
  - `ExecutionInputCapabilities.AgentflowRevision : int?`；`AgentNodes : IReadOnlyList<AgentflowInputNode>`，`public sealed record AgentflowInputNode(string NodePath, string NodeName, Guid AgentId, bool SupportsMode, string? DefaultMode, bool ReceivesTurnInput)`。
  - 查询方法增加 `int? agentflowRevision` 与 `Guid? projectId`；控制器查询参数同名。
  - `SupportsMode` 按 Agent 与 Project 的工具值解析结果判断是否含有 Mode 工具块（`Agw.Tools/Impl/ToolBlocks/Mode/ModeToolBlock.cs`），与普通 Agent 出现 `/mode_set` 建议的条件相同；`ReceivesTurnInput` 按设计文档 6.8 的遍历规则计算。

- [ ] **步骤 1：写失败的测试**
  - `ExecutionInputService_Agentflow_UsesNodeEngines`：只含 A2A 节点时 `SupportsSteer` 按 `ForEngine` 判断；含 System 节点时为 true；全部不支持时原因为 `No node in this Agentflow accepts input while it is running.`。
  - `ExecutionInputService_Agentflow_UsesRequestedRevision`：revision 2 比已发布的 revision 1 多一个 System 节点，带 `agentflowRevision = 2` 时 `SupportsSteer = true` 且 `AgentNodes` 含该节点，响应 `AgentflowRevision = 2`；省略时为 1。
  - `ExecutionInputService_Agentflow_ListsAgentNodesWithProjectTools`：Project 提供 Mode 工具块的节点 `SupportsMode = true`，默认模式来自 Agent。
  - `ExecutionInputService_Agentflow_MarksTurnInputReceivers`：`Input → PromptAdapter → A`、协作块成员、嵌套 Workflow 内部的第一个 Agent 节点为 true；`ClearMessages` 与 Output 之后的节点为 false。
  - `ExecutionInputService_RevisionForAgentTargetOrNonPositive_ReturnsInvalidParam`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`*ExecutionInputServiceTests`、`*A2AEngineCapabilityTests`、`*AcpEngineCapabilityTests`。
- [ ] **步骤 5：格式化**

### 任务 8：Magentic manager 由块配置的模型创建（2.2 前半，计划审核在任务 27）

**文件：**
- 修改（`Agw.Agents`）：`Definitions/Domain/ValueObjects/AgentflowDefinition.cs`、`Definitions/Contracts/AgentflowDefinitionDto.cs`、`Definitions/Agents/AgentflowDefinitionMapper.cs`、`Definitions/Agents/AgentflowAppService.cs`、`Definitions/Domain/Behaviors/AgentflowBehavior.cs`、`Definitions/Domain/Services/AgentflowDefinitionDomainService.cs`
- 修改：`src/server/Agw.Data/Entities/Agentflows/AgentflowBlockMember.cs` 与配置（删除 `IsManager`）
- 修改（`Agw.Agents.Execution`）：`Agentflows/Runtime/AgentflowRuntimeFactory.cs`、`Agentflows/Workflows/Builders/MagenticBlockBuilder.cs`、`AgentflowBlockBuildContext.cs`
- 修改（客户端）：`packages/agents/src/ui-web/pages/agentflows/components/agentflow-document.ts`、`agentflow-inspector.tsx`、`agentflow-node-card.tsx`；`packages/api/openapi.json` 与 `src/openapi.d.ts`
- 新增：`.scratch/agentflow-steer-plan/export-openapi.sh`
- 测试：`AgentflowBehaviorValidateTests.cs`、`AgentflowDefinitionMapperTests.cs`、`AgentflowDefinitionDomainServiceTests.cs`、`AgentflowWorkflowCompilerTests.cs`；客户端 `agentflow-document.test.ts`、`agentflow-editor-store.test.ts`、`agentflow-clipboard.test.ts`；`web/e2e/agentflow-inspector.spec.ts`

**接口：**
- 产出：`MagenticBlockOptions.ManagerModelProviderId : Guid?`（校验要求非空）与 `ManagerInstructions : string?`；DTO 字段 `managerModelProviderId`、`managerInstructions`；成员没有 `isManager`。
- `export-openapi.sh`：以 Development 环境启动 `src/server/Agw.Standalone.Host`，命令行参数覆盖 `--Database:Provider=sqlite`、`--Database:ConnectionString="Data Source=<.scratch 下的文件>"`、`--AgwDataDir`、`--AgwLogDir` 与 `--urls=http://127.0.0.1:<空闲端口>`（Development 的 `appsettings.Development.json` 指向开发用 Postgres，必须覆盖），取 `/openapi/v1.json` 写入 `src/clients/packages/api/openapi.json` 后结束进程。之后在 `src/clients` 下运行 `pnpm gen:api`。后续改动后端接口的任务都用这个脚本。

- [ ] **步骤 1：写失败的测试**
  - `AgentflowBehavior_MagenticBlockWithoutManagerModel_ReportsProblem`：问题代码 `block-manager-invalid`，消息 `{块名} needs a manager model.`；成员数量规则只统计参与成员。
  - `AgentflowDefinitionMapper_MagenticBlock_RoundTripsManagerModelAndInstructions`。
  - `AgentflowDefinitionDomainService_MagenticManagerModelInvisible_ReportsProblem`：模型不存在或对当前用户不可见时与 Output 摘要模型的现有问题相同。
  - `MagenticBlockBuilder_ManagerFromBlockModel_AllMembersAreParticipants`：manager 是由块模型创建的不带工具的 `ChatClientAgent`，指令为 `ManagerInstructions`；全部成员经 `AddParticipants` 加入。任务 12 把断言扩展为成员绑定 `AgentExecutionNodeAgent`。
  - 客户端 `agentflow-document.test.ts`：Magentic 块读写 `managerModelProviderId` 与 `managerInstructions`，成员没有 manager 标记；`agentflow-editor-store.test.ts`、`agentflow-clipboard.test.ts` 中原有的 manager 标记用例改为块上的配置。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**。编辑器的 Magentic 块配置面板增加 manager 模型选择（使用 Output 摘要模型选择的同一个组件）与指令输入。
- [ ] **步骤 4：运行测试，确认通过**：`*AgentflowBehaviorValidateTests`、`*AgentflowDefinitionMapperTests`、`*AgentflowDefinitionDomainServiceTests`、`*AgentflowWorkflowCompilerTests`、`*AgentflowAppServiceTests`；`pnpm --filter @agw/agents test`；Architecture 测试；运行导出脚本与 `pnpm gen:api`、`pnpm typecheck`；`agentflow-inspector.spec.ts` 增加用例 `configures the Magentic manager model` 并运行。
- [ ] **步骤 5：格式化**

## 阶段二：共用执行核心

### 任务 9：从 AgentTurnExecutor 抽出 AgentExecutionRunner（1.1）

**文件：**
- 新增：`Agents/Turns/AgentExecutionRunner.cs`、`Agents/Turns/AgentExecution.cs`（含 `AgentExecutionInput`）、`Agents/Turns/AgentExecutionResult.cs`（含 `AgentExecutionStatus`）
- 修改：`Agents/Turns/AgentTurnExecutor.cs`、`Runtimes/InProcess/InProcessExecutionCoordinator.cs`、`Runtimes/Durable/DurableExecutionCoordinator.cs`、`Persistence/Durable/DurableExecutionMapper.cs` 与执行清单（`requestedMode`）、`Turns/TurnAcceptanceService.cs`（受理时写入清单）、DI 注册（`AgentTurnExecutor` 的注册位置）
- 测试：新增 `AgentExecutionRunnerTests.cs`；修改 `DurableExecutionCoordinatorStartTests.cs`

**接口：**
- 消费：任务 2 的 `ExecutionScope.ExecutionId`，任务 3 的批次登记参数。
- 产出：设计文档 1.1 的 `AgentExecutionRunner.Start`、`AgentExecutionInput`、`AgentExecution`、`AgentExecutionResult` 签名原样实现；`internal enum AgentExecutionStatus { Completed, WaitingForHuman }`。`AgentTurnExecutor.RunAsync` 签名不变，内部经 `TurnHistory.RunAsync` 调用 `AgentExecutionRunner.Start` 并按 `Result` 报告 Turn 结局。`SaveCheckpointAsync` 写入的位置由作用域决定：本任务只有 Turn 作用域；节点作用域的实例存档在任务 20 加入。

- [ ] **步骤 1：写失败的测试**
  - `AgentExecutionRunner_HostOptions_PassedOnEveryStep`：带一个附加指令与一个只有声明的工具的 `HostOptions`，脚本化 Agent 记录的每个 Step 的 `options` 都含这两项。
  - `AgentExecutionRunner_SteerCorrectsAnswer_FinalResponseIsLastStepOnly`：第一个 Step 回答 A，Steer 后第二个 Step 回答 B，`FinalResponse` 只含 B 与 Result。
  - `AgentExecutionRunner_StructuredResult_IncludedInFinalResponse`：配置 `ResponseSchema` 的 Agent，`FinalResponse` 最后一条 `role = assistant`、`author = $agw-server`、`type = result`、`resultFormat = json`，与写给客户端的 Result 消息相同。
  - `AgentExecutionRunner_RequestedMode_AppliedBeforeFirstStep`：`RequestedMode = "plan"` 时第一个 Step 之前会话模式已经是 plan；从存档继续时（`ResolvedInteractions` 不为空、`RequestedMode` 为空）不调用 `SetModeAsync`。
  - `DecideBatch_NodeScope_UsesNodeProviderScope`：节点作用域（`ExecutionTestScopes` 创建，`ProviderScopeId = "p1"`）中登记的批次来源为 `p1` 与节点名。
  - `AgentTurn_Durable_RequestedModeFromManifest_Applied`：Distributed 的 Agent Turn 以 `requestedMode = plan` 受理，首个分段的第一个 Step 之前模式为 plan；同一个首个分段重新执行时再次应用。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**。`InProcessExecutionCoordinator` 不再自己调用 `SetModeAsync`，把 `ExecutionRequest.RequestedMode` 交给 `AgentExecutionInput`。
- [ ] **步骤 4：运行测试，确认通过**：`*AgentExecutionRunnerTests`、`*AgentTurnExecutorTests`、`*TurnPipelineTests`、`*InProcessExecutionCoordinatorTests`、`*DurableExecutionCoordinatorStartTests`、`*SteerDeliveryTests`、`*AgentRuntimeModeTests`、`*UnattendedAgentExecutionTests`、`*ProviderSessionExecutionTests`（这些通过即为设计文档中的 `AgentTurnExecutor_AfterExtraction_ExistingTurnTestsPass`）。
- [ ] **步骤 5：格式化**

### 任务 10：AgentExecutionBindings、节点作用域参数与按实例的用户记忆（1.3）

**文件：**
- 新增：`Agents/Turns/AgentExecutionBindings.cs`
- 修改：`Runtimes/InProcess/InProcessExecutionCoordinator.cs`、`Runtimes/Durable/DurableExecutionCoordinator.cs`（删除 Agent 分段中单独的 `SupportsDistributedExecution` 检查）、`Context/ExecutionScope.cs`
- 测试：新增 `AgentExecutionBindingsTests.cs`；修改 `ExecutionScopeTests.cs`

**接口：**
- 产出：
  - `internal static AgentExecutionBinding AgentExecutionBindings.Create(ExecutionSettings settings, ExecutionProvider provider, AgentRuntime runtime, InProcessInteractionSession? interactionSession, Func<ISteerInbox> createSteerInbox)`。返回 `internal sealed record AgentExecutionBinding(bool InstanceResultOnly, <决定来源>, <交互通道>, ISteerInbox? Steers)`，决定来源与交互通道的类型沿用两个协调器现在绑定到作用域的类型。规则见设计文档 1.3 的表；`provider` 为 Distributed 且 `EngineKinds.SupportsDistributedExecution(runtime.EngineKind)` 为 false 时抛出 `AgwException(AgentExecutionFailed, "Distributed execution supports System Agents, A2A Agents and ACP Agents.")`。
  - `ExecutionScope.CreateNodeScope(AgentflowNodeExecution node, Guid agentId, EngineKind engineKind, AgentExecutionBinding binding, AgwPermissionMode? permissionMode, long permissionVersion)`：不再继承父作用域的决定来源与交互通道；`scope.Interactions` 仍与 Turn 共享。
  - `TryBeginMemoryInjection`：`Context.Node` 不为空的作用域使用自己的标记，Turn 作用域使用自己的标记，后台 Agent 子作用域使用所属实例的标记。

- [ ] **步骤 1：写失败的测试**
  - `ExecutionBindings_ResultOnlyPerInstance_MatchesStandalone`：`ResultOnly = true` 时 `EmitsTurnResult` 为 true 的运行实例拒绝交互、`Steers` 为空；为 false 的运行实例按引擎绑定。无人值守时一律拒绝交互、不绑定 Steer。
  - `ExecutionBindings_Distributed_UnsupportedEngine_SameErrorForTurnAndNode`：本任务验证 Turn 入口（Distributed 的 Claude Code Agent Turn 以上述消息结束）与 `Create` 直接调用得到同一条错误；节点入口在任务 13 补充断言。
  - `ExecutionScope_MemoryInjection_OncePerExecutionInstance`：同一个 Turn 下两个节点作用域各自第一次调用返回 true、第二次返回 false；Turn 作用域与节点作用域互不影响。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*InProcessExecutionCoordinatorTests`、`*DurableExecutionCoordinatorStartTests`、`*HistoryRecordingAgentTests`、`*UnattendedAgentExecutionTests`、`*AgentflowNodeScopedAgentTests`。
- [ ] **步骤 5：格式化**

### 任务 11：节点会话键、节点历史范围与 provider session 绑定（1.2）

**文件：**
- 新增：`Agents/Runtime/AgentflowNodeSessionKey.cs`
- 修改：`Agents/Runtime/IAgentRuntimeFactory.cs`、`Agents/Runtime/AgentRuntimeFactory.CreateRuntime.cs`、`Agents/Runtime/ExternalProviderSessionBindings.cs`、`Agents/Sessions/AgentSessionStateScope.cs`、全部 `CreateRuntimeAsync` 调用处
- 修改：`Agw.Projects.Contracts` 的 provider session 接口与 `Agw.Projects` 的实现（读写绑定带 `agentflowNodeId`）
- 修改：`src/server/Agw.Data/Entities/Projects/ProjectConversationBinding.cs` 与配置：`AgentflowNodeId`（`varchar(512)`，非空，默认空字符串），`ux_project_conversation_binding_session` 与 `ux_project_conversation_binding_active` 加入该列
- 测试：`ProviderSessionRuntimeTests.cs`、`AgwChatHistoryProviderTests.cs`、`ExecutionWorkspaceProvisioningTests.cs`；`tests/Agw.Projects.Tests/` 中 `ConversationHandoffProvider` 的测试类

**接口：**
- 消费：任务 1 的 `SessionKey`、`HistoryScope`。
- 产出：
  - `public sealed record AgentflowNodeSessionKey(Guid RootAgentflowId, string NodePath, string NodeName)`，属性 `SessionKey`、`HistoryScope` 调用 `AgentflowNodePathRules`。
  - `IAgentRuntimeFactory.CreateRuntimeAsync(Guid agentId, AgentExecutionTask task, ExecutionSettings settings, AgentflowNodeSessionKey? nodeSessionKey, CancellationToken cancellationToken = default)`；普通运行的调用处传 `null`。
  - `nodeSessionKey` 不为空时：`HistorySessionState.InitializeSessionState(session, contextId, projectId, key.HistoryScope, key.NodeName)`；`AgentSessionStateScope.AgentflowNodeId = key.SessionKey`；provider session 按 `key.SessionKey` 读写；`EngineKinds.RequiresWorkspace(engineKind)` 为 true 时在创建运行实例之前调用 `ValidateWorkspaceAsync` 并在目录不存在时创建，为 false 时都不做。普通运行的工作目录仍由协调器处理。

- [ ] **步骤 1：写失败的测试**
  - `CreateRuntime_NodeSessionKey_InitializesNodeHistoryScope`：运行实例写入的历史行 `history_scope` 等于 `key.HistoryScope`。
  - `NodeHistory_SameSubflowReferencedTwice_ReadsOwnRowsOnly`：`left/coding` 与 `right/coding` 的 System Agent 各写一轮，各自读到的历史只含自己的行。
  - `ConversationHandoffProvider_NodeHistoryScope_ResolvesRootAgentflow`：从节点历史范围读出的 Agentflow Id 等于根 Agentflow。
  - `CreateRuntime_NodeSessionKey_ResumesProviderSessionPerNode`：同一个 Claude Code Agent 作为普通运行与两个节点各保存一个 provider session，三者恢复各自的值。
  - `CreateRuntime_NodeA2AEngine_MissingWorkspace_DoesNotCreateDirectory`、`CreateRuntime_NodeLocalEngine_MissingWorkspace_CreatesDirectory`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*ProviderSessionExecutionTests`、`*ClaudeCodeProviderSessionTrackingAgentTests`、`*AcpProviderSessionTests`、`*ExternalEngineHistoryTests`；`dotnet test --project tests/Agw.Projects.Tests`；Architecture 测试。
- [ ] **步骤 5：格式化**

## 阶段三：Agentflow 的路由（InProcess）

### 任务 12：AgentExecutionNodeAgent 与 AgentExecutionRegistry（2.1、1.4、2.3）

**文件：**
- 新增：`Agentflows/Context/AgentExecutionNodeAgent.cs`、`Agentflows/Context/AgentExecutionRegistry.cs`、`Agentflows/Messaging/AgentExecutionStatusMessages.cs`
- 修改：`Agentflows/Workflows/AgentflowWorkflowCompiler.cs`（Agent 节点绑定 `AgentExecutionNodeAgent`；删除 `AgentflowAgentSessionScope.CreateStateScope` 与 `Initialize` 的旧取值；agent host 选项 `EmitAgentUpdateEvents = false`、`EmitAgentResponseEvents = false`）、`Agentflows/Workflows/Builders/AgentflowBlockBuildSupport.cs`、`MagenticBlockBuilder.cs`（成员绑定）、`Agentflows/Runtime/AgentflowRuntimeFactory.cs`（不再预先创建节点 Agent，向编译器传递节点的 Agent 引用与执行参数）、`Agentflows/Context/AgentflowNodeScopedAgent.cs`（删除节点会话、待完成调用、Result 生成、工具状态持久化；节点输入组合与追踪移入 `AgentExecutionNodeAgent`；保留嵌套 Workflow 与协作块的外层包装）、`Agents/Runtime/AgentRuntimeFactory.CreateAiAgent.cs` 与 `IAgentRuntimeFactory.cs`（删除 `CreateAgentflowNodeAgentAsync` 与 `AgentflowNodeAgent`）、`Agentflows/Turns/AgentflowTurnExecutor.cs`（合并实例消息；不再映射 `AgentResponseUpdateEvent` 与 `AgentResponseEvent`）、`src/server/Agw.Agents.Contracts/Messages/AgwMessageTypes.cs`、`AgwMessageClassifier.cs`
- 测试：新增 `AgentExecutionNodeAgentTests.cs`；修改 `AgentflowNodeScopedAgentTests.cs`（已删除职责的用例移到新类）、`AgentflowWorkflowCompilerTests.cs`、`TurnPipelineTests.cs`

**接口：**
- 消费：任务 9 的 Runner，任务 10 的 `AgentExecutionBindings` 与 `CreateNodeScope`，任务 11 的 `AgentflowNodeSessionKey` 与 `CreateRuntimeAsync`，任务 5 的 `ResolveNodePermission`。
- 产出：
  - `internal sealed class AgentExecutionNodeAgent : AIAgent`，构造参数 `AgentExecutionNodeTarget target` 与执行所需服务；`internal sealed record AgentExecutionNodeTarget(Guid AgentId, string NodeId, string NodePath, string NodeName, Guid? SummaryModelProviderId, bool UseStructuredResult)`。
  - `internal sealed class AgentExecutionRegistry`（每个 Agentflow Turn 一个）：`AgentExecutionEntry Begin(AgentExecutionNodeTarget target, ...)` 分配 `executionId`（UUIDv7）与执行序号（该路径已开始的次数）；`Complete(Guid executionId, IReadOnlyList<ChatMessage> finalResponse)`；`Fail(Guid executionId, Exception exception)`；`Task<AgentExecutionOutcome> WaitForEndAsync(Guid executionId, CancellationToken ct)`；实例消息队列 `ChannelReader<AgwMessage> Messages`；结束的实例项保留到 Turn 结束。
  - `AgwMessageTypes.AgentExecutionStatus = "agent-execution-status"`，`AgwMessageClassifier.IsControl` 返回 true。
  - `AgentExecutionStatusMessages.Create(ExecutionScope scope, string status, bool steerable, AgwPermissionMode? permissionMode, IReadOnlyList<string> interactionIds)`，字段见设计文档 2.3。
  - 实例消息的附加属性带 `executionId`、`nodeId`（顶层）、`nodePath`、`nodeName`。

- [ ] **步骤 1：写失败的测试**
  - `AgentExecutionRunner_AgentTurnAndNode_ProduceSameMessages`：同一脚本化 Agent 与输入，普通 Turn 与单节点流程产生的文字、工具调用与 Result 相同（去掉节点附加属性后比较）。
  - `AgwMessageClassifier_AgentExecutionStatus_IsControl`；`TurnPipeline_NonStreaming_ForwardsAgentExecutionStatusImmediately`：`stream = false` 时 `agent-execution-status(running)` 在节点完成之前写给客户端。
  - `NodeAgent_HandoffMember_ReceivesHandoffTools`：Handoff 块成员 A 的 `HostOptions` 含 `handoff_to_*` 工具与交接指令；A 调用交接工具后 B 接着执行。
  - `NodeAgent_LoopReentry_NewExecutionId`：循环两次进入同一节点，两次的 `executionId` 不同，`activationIndex` 为 0 与 1。
  - `MagenticBlockBuilder_ManagerFromBlockModel_AllMembersAreExecutionInstances`：在任务 8 的用例上增加断言，每个成员绑定 `AgentExecutionNodeAgent`。
  - `AgentflowTurn_TwoNodes_InstanceAndOutputMessagesNotDuplicated`：两节点流程中 Output 转发的消息与实例消息按 `messageId` 合并，转录中每条只出现一次（设计文档待验证事项）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**。等待（审批批次、提问）在本任务中仍在 executor 内完成；让出 Workflow 在任务 15 实现。
- [ ] **步骤 4：运行测试，确认通过**：`*AgentExecutionNodeAgentTests`、`*AgentflowTurnExecutorTests`、`*AgentflowWorkflowCompilerTests`、`*AgentflowRuntime*`（`--filter-class "*AgentflowRuntime*"`）、`*AgentflowNodeScopedAgentTests`、`*AgentflowInteractionRegressionTests`、`*AgentflowLiveInputTests`、`*AgentflowResultAttributionTests`、`*AgentflowTracingTests`、`*AgentflowTodoMessagesTests`、`*TurnPipelineTests`。
- [ ] **步骤 5：格式化**

### 任务 13：InProcess 保留节点运行实例，按节点权限创建，按引擎处理工作目录（1.2、1.5）

**文件：**
- 修改：`Agentflows/Runtime/AgentflowRuntime.cs`、`Agentflows/Context/AgentExecutionNodeAgent.cs`、`Runtimes/InProcess/InProcessExecutionCoordinator.cs` 与 `Runtimes/Durable/DurableExecutionCoordinator.cs`（Agentflow Turn 不在根作用域检查与创建工作目录）
- 测试：`AgentflowRuntimeCompositionTests.cs`、`Acp/AcpAgentExecutionTests.cs`（替换断言两次 `session/new` 的测试）、`Acp/AcpAgentSessionTests.cs`、`MafSessionApprovalStateTests.cs`、`AgentExecutionNodeAgentTests.cs`、`DurableExecutionWorkspaceTests.cs`、`AgentExecutionBindingsTests.cs`

**接口：**
- 产出：`AgentflowRuntime.TakeRetainedRuntime(string sessionKey) : RetainedNodeRuntime?` 与 `Retain(string sessionKey, AgentRuntime runtime, long nodePermissionVersion)`；`RetainedNodeRuntime(AgentRuntime Runtime, long NodePermissionVersion)`。复用条件为普通运行 `CanReuseAsync` 的同一组条件，外部 Agent 另核对节点权限版本；不成立时释放后重新创建，日志带 `NodePath`、原因与节点权限版本。

- [ ] **步骤 1：写失败的测试**
  - `AgentflowRuntime_InProcess_ReusesNodeRuntimeAcrossExecutions`：同一 Turn 循环再次进入与下一个 Turn，同一节点路径得到同一个 `AgentRuntime`。
  - `AgentflowRuntime_NodeAgentDefinitionChanged_RecreatesRuntime`。
  - `AgentflowRuntime_OtherNodePermissionChanged_ReusesNodeRuntime`、`AgentflowRuntime_NodePermissionModeChanged_RecreatesThatNodeRuntime`。
  - `AcpNode_InProcessSecondInvocation_ReusesSessionAndProcess`：不声明 `session/resume` 与 `session/load` 的 ACP 节点连续两个 Turn 只有一次 `session/new`，进程相同。
  - `AcpNode_AfterRuntimeRebuild_RestoresSavedSession`：修改该节点 Agent 定义后重建，按节点会话键恢复 session。
  - `NodeAgent_MixedEngines_NodePermissionModesAppliedPerNode`：System 节点 `AlwaysAsk` 逐次审批，Codex 节点按 `FullAccess`（Codex 用 `CodexAppServerFixture`，环境不可用时该用例按现有 Codex 测试的跳过方式处理）。
  - `MafSessionApprovalState_NodeScope_OtherNodeChanged_KeepsGrants`：B 的授权在 A 修改后保留；B 自己切换后切回时清除。
  - `AgentflowTurn_A2AOnlyNodes_MissingWorkspace_CompletesWithoutCreatingDirectory`；`NodeAgent_LocalEngine_WorkspaceUnavailable_FailsNode`：A2A 节点完成，其后的 System 节点在工作目录不可用时按节点失败处理。
  - 在 `ExecutionBindings_Distributed_UnsupportedEngine_SameErrorForTurnAndNode` 中补充节点入口：Distributed 流程中的 Claude Code 节点失败，错误消息相同。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*ExecutionWorkspaceProvisioningTests`、`*InProcessTurnHostTests`。
- [ ] **步骤 5：格式化**

### 任务 14：ResultOnly 按实例生效（1.3）

**文件：**
- 修改：`Agentflows/Context/AgentExecutionNodeAgent.cs`（按实例过滤过程消息；`FinalResponse` 中 Result 以外的消息写入 `Agw.ResultOnlyHidden = true`；交给输入事件时跳过带标记的消息）、`Agentflows/Turns/AgentflowTurnExecutor.cs`（`WorkflowOutputEvent` 丢弃带标记的消息；流程自身的输出过滤）、`Agentflows/Messaging/AgentflowMessageTransforms.cs`（保留标记）、`Agentflows/Messaging/AgentflowInputMessages.cs`、两个协调器中 Agentflow 的出站过滤
- 测试：`AgentExecutionNodeAgentTests.cs`、`AgentflowTurnExecutorTests.cs`

**接口：**
- 产出：`AgentflowMessageProperties.ResultOnlyHidden = "Agw.ResultOnlyHidden"`（放在 `Agentflows/Messaging/` 现有的属性常量处；没有时新建该静态类）。过滤规则复用 `ResultOnlyMessageSink` 的判断方法（改为 `internal static`）。

- [ ] **步骤 1：写失败的测试**
  - `NodeAgent_InstanceResultOnly_FiltersProcessMessages`：启用摘要的 Agent 节点在 ResultOnly 下只写出 Result、控制消息与错误。
  - `NodeAgent_InstanceResultOnly_OutputForwardDropsHiddenMessages`：“启用摘要的 Agent → 未启用摘要的 Output”只显示该 Agent 的 Result。
  - `NodeAgent_InstanceResultOnly_InputEventSkipsHiddenMessages`：`A → B → Output`，A 的正文不作为 B 的输入事件写出，B 的模型输入含 A 的全部最终响应。
  - `AgentflowOutputFilter_DoesNotFilterInstanceMessages`。
  - `AgentflowTurn_HiddenMarker_SurvivesEdgesAndCheckpoint`：标记经 Workflow 的边到达 Output 与下游输入，从 checkpoint 恢复后仍在（设计文档待验证事项）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*AgentflowInputIntegrationTests`、`*TurnPipelineTests`。
- [ ] **步骤 5：格式化**

### 任务 15：等待句柄 agw_execution_wait 与执行实例状态（2.4、2.3、1.3 响应路由）

**文件：**
- 新增：`Agentflows/Context/AgentExecutionWait.cs`、`HumanInteraction/InProcess/IUserInputWaitObserver.cs`
- 修改：`Agentflows/Context/AgentExecutionNodeAgent.cs`、`Agentflows/Context/AgentExecutionRegistry.cs`、`Agentflows/Turns/AgentflowTurnExecutor.cs`（识别句柄、两者都到达后 `SendResponseAsync`；`agentflow-node-status` 的 waiting 只用于流程关卡）、`Agentflows/Messaging/AgentflowMessageMapper.cs`、`HumanInteraction/InProcess/InProcessInteractionSession.cs`（观察者）、`Runtimes/InProcess/InProcessExecutionCoordinator.cs`（响应先交给 `scope.Interactions.TryResolveAsync`，没有匹配时交给 `InProcessInteractionSession.TrySubmitAsync`；等待数量合计两处）、`Agentflows/Messaging/AgentflowNodeStatusSnapshot.cs` 与 Hub 方法 `GetAgentflowNodeStatuses`
- 测试：`AgentExecutionNodeAgentTests.cs`、`AgentflowMessageMapperTests.cs`、`AgentflowTurnExecutorTests.cs`、`AgentflowNodeStatusSnapshotReaderTests.cs`、`InProcessExecutionCoordinatorTests.cs`

**接口：**
- 产出：
  - `internal static class AgentExecutionWait`：`FunctionName = "agw_execution_wait"`；`ToolApprovalRequestContent Create(Guid executionId)`（`ToolCall` 为 `FunctionCallContent(FunctionName, $"agw_execution_wait:{executionId:N}")`）；`bool TryReadExecutionId(string callId, out Guid executionId)`。
  - `AgentExecutionRegistry` 新增：`NotifyWaiting(Guid executionId, IReadOnlyList<string> interactionIds)`、`NotifyResumed(Guid executionId, IReadOnlyList<string> interactionIds)`、`Task WaitForWaitingOrEndAsync(Guid executionId, CancellationToken ct)`、`CloseAll(Exception? reason)`（Turn 停止或失败时关闭未结束的实例）。
  - `internal interface IUserInputWaitObserver { void OnWaiting(InteractionRequest request); void OnAnswered(InteractionRequest request); }`，`InProcessInteractionSession` 在登记与回答后调用；Agentflow Turn 的实现按 `Source.ExecutionId` 交给 `AgentExecutionRegistry`。
  - `AgentflowMessageMapper` 按调用 ID 识别句柄，返回 `executionId`，不创建交互。
  - 节点状态快照新增执行实例列表，字段见设计文档接口 `GetAgentflowNodeStatuses`。

- [ ] **步骤 1：写失败的测试**（前三项同时验证设计文档待验证事项“等待句柄”）
  - `NodeAgent_Waiting_EmitsSingleWorkflowRequest`：System Agent 提问与 Claude Code `AskUserQuestion` 各一例，`AgentflowTurnExecutor` 只收到一个 `agw_execution_wait` 的 `RequestInfoEvent`；Concurrent、GroupChat、Handoff、Magentic 成员各一例，调用 ID 经块向外转出后不变。
  - `NodeAgent_Waiting_OtherBranchAdvancesBeforeAnswer`：A、B 并行，C 只依赖 B，A 提问；回答之前 C 的 `ExecutorInvokedEvent` 已经出现。
  - `NodeAgent_Waiting_FinalResponseDeliveredAfterInstanceCompletes`：回答后 A 的下游收到只含 `FinalResponse` 的结果；请求事件先于结束通知、结束通知先于请求事件两种顺序各一例。
  - `AgentflowMessageMapper_ExecutionWaitRequest_ReadsExecutionIdFromCallId`。
  - `NodeAgent_TwoQuestionsInOneStep_BothPendingBeforeAnswer`：同一 Step 两个 `ask_user_question` 同时写出 `interaction-request`，两个回答都到齐后实例继续。
  - `NodeAgent_LoopReentry_SameProviderRequestId_SecondBatchRegistered`。
  - `AgentExecutionStatus_WaitingAndRunning_CarryInteractionIds`：waiting 带整批 ID，回答后的 running 带回同一批 ID；Claude Code 桥接的单个请求经观察者写出同样的一对状态。
  - `InProcessAgentflow_ResponseRouting_ReachesBatchOrSession`：System 节点的批次回答与 HumanGate 回答都送达。
  - `NodeStatusSnapshot_ReturnsExecutionStatuses`：快照含每个实例的最近状态与未回答的 `interactionIds`。
  - `AgentflowTurnExecutor_InterruptWhileInstanceWaiting_EndsTurnAndClosesInstance`（Review Focus 1）。
  - `AgentflowTurnExecutor_BranchFailsWhileOtherWaits_FailsTurnAndClosesWaitingInstance`（Review Focus 2）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*AgentflowNodeStatusTests`、`*TurnAcceptanceTests`（`TurnAcceptanceTests.NodeStatuses.cs`）、`*AgentflowInteractionRegressionTests`、`*UserInputChannelTests`。
- [ ] **步骤 5：格式化**

### 任务 16：节点入口排队 AgentNodeInboxExecutor（2.6）

**文件：**
- 新增：`Agentflows/Workflows/AgentNodeInboxExecutor.cs`
- 修改：`Agentflows/Workflows/AgentflowWorkflowCompiler.cs`（为 Agent 节点、嵌套 Workflow 节点与协作块节点增加 `{nodeId}.inbox`，指向这些节点的边改为指向它；`{nodeId}.agent-output` 在交给下游的同时向入口发送完成通知）
- 测试：新增 `AgentNodeInboxExecutorTests.cs`

**接口：**
- 产出：`internal sealed class AgentNodeInboxExecutor : ChatProtocolExecutor`，状态 `Idle`/`Busy` 与输入队列（每一项为一批消息与 `TurnToken`），经 `OnCheckpointingAsync`、`OnCheckpointRestoredAsync` 保存与恢复；完成通知类型 `internal sealed record AgentNodeCompleted(string NodeId)`。

- [ ] **步骤 1：写失败的测试**（同时验证设计文档待验证事项“节点入口 executor”与“同一个 executor 的调用不并发”）
  - `AgentNodeInbox_InputWhileBusy_QueuedUntilPreviousTurnToken`：两个上游在不同 Superstep 向同一节点发送；第一批的实例在等待时第二批进入队列，前一次执行的 `TurnToken` 之后才到达 agent host。
  - `AgentNodeInbox_SameSuperstepInputs_ProcessedSequentially`：两个上游在同一个 Superstep 发送，`AgentExecutionNodeAgent` 的两次调用先后发生。
  - `AgentNodeInbox_SecondExecutionAsks_DownstreamGetsFirstResultBeforeSecondAnswer`。
  - `AgentNodeInbox_QueueSurvivesCheckpointRestore`：排队期间保存 checkpoint，恢复后队列与状态相同，排队的输入照常处理。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*AgentflowWorkflowCompilerTests`、`*AgentflowRuntimeCycleTests`、`*AgentflowRuntimeCheckpointTests`、`*AgentflowTurnExecutorTests`。
- [ ] **步骤 5：格式化**

### 任务 17：InProcess Steer 发给执行实例（5.1、5.2、5.4）

**文件：**
- 新增：`Steering/ITurnSteerReceiver.cs`
- 修改：`Commands/Steer/SteerCommand.cs`、`Steering/SteerInbox.cs`、`Steering/SteerMessages.cs`、`Agentflows/Context/AgentExecutionRegistry.cs`、`Runtimes/InProcess/ActiveTurn.cs`、`Runtimes/InProcess/InProcessTurnHost.cs`、`Inbound/Connections/ExecutionConnectionContext.cs`（`SteerTurnAsync` 校验顺序）、Steer 指标（`agw_steer_total` 增加 `runtime_type`，所在位置用 `git grep -n "agw_steer_total" -- src/server` 查找）
- 测试：`ExecutionCommandHandlerTests.Steer.cs`、`SteerInboxTests.cs`、`AgentExecutionNodeAgentTests.cs`、`InProcessTurnHostTests.cs`

**接口：**
- 产出：
  - `SteerCommand.ExecutionId : Guid?`。
  - `internal interface ITurnSteerReceiver { SteerAcceptance? FindAccepted(Guid steerId); SteerAcceptance Offer(Guid steerId, Guid? executionId, AgwUserInput input); }`，`SteerAcceptance` 记录 `(Guid SteerId, Guid? ExecutionId)`；`SteerInbox` 要求 `executionId` 为空；`AgentExecutionRegistry` 要求不为空，关闭与受理在同一把锁内。
  - `InProcessTurnHost` 保留最近结束的 Turn 的 `turnId` 与已关闭的接收方，到下一个 Turn 开始或 Host 释放为止。
  - `steer-returned` 在 Agentflow 中带 `executionId` 与 `nodePath`；`MaxPendingPerTurn` 按实例计数。

- [ ] **步骤 1：写失败的测试**
  - `SteerTurnAsync_AgentflowWithoutExecutionId_Rejected`：Agentflow Turn 缺 `executionId`、Agent Turn 带 `executionId` 都返回 `InvalidParam`。
  - `SteerTurnAsync_ClosedExecution_Rejected`、`SteerTurnAsync_FirstSteerToFinishedInstance_ReturnsNoActiveTurn`、`SteerTurnAsync_UnknownExecutionId_ReturnsInvalidParam`。
  - `SteerTurnAsync_ResendAfterInstanceClosed_ReturnsAccepted`；`SteerTurnAsync_ResendAfterTurnFinished_ReturnsAccepted`（Agent Turn 与 Agentflow Turn 各一例）；同一个 `steerId` 改投另一个实例返回 `InvalidParam`。
  - `NodeAgent_ConcurrentMembers_SteerReachesTargetOnly`。
  - `NodeAgent_LoopReentry_NewExecutionIdAndClosedPreviousInbox`：前一个实例的 Steer 不被新实例取走。
  - `AgentflowResultCondition_SteerCorrectsStructuredResult_RoutesByFinalResult`：`ResponseSchema` 的 System Agent 输出 approved，运行中 Steer 改为 rejected，节点后的 `result` 条件分支走 rejected。
  - `NodeAgent_SteerWhileWaiting_DeliveredAfterAnswer`（Review Focus 3）。
  - `SteerMessages_NodeScope_CarriesInstanceSource`：送达的 user 消息带 `executionId`、`nodeId`、`nodePath`、`nodeName`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*SteerDeliveryTests`、`*ExternalSteerAgentTests`、`*ExecutionConnectionTests`。
- [ ] **步骤 5：格式化**

## 阶段四：Distributed

### 任务 18：execution_instance 与 Distributed Steer（5.3、数据库设计）

**文件：**
- 新增：`src/server/Agw.Data/Entities/Executions/DurableExecutionInstanceRecord.cs` 与配置；`Persistence/Durable/DurableExecutionInstanceStore.cs`
- 修改：`src/server/Agw.Data/Entities/Executions/DurableExecutionSteerRecord.cs` 与配置（`ExecutionId`、`SegmentIndex`，索引 `(turn_id, status, execution_id)`）；Agents 模块的持久化接口（`IAgentsDbContext` 或执行模块自己的 DbContext 接口中已有 `execution_steer` 的那一个）与 `Agw.Infrastructure/Data/AgwDbContext`；`Persistence/Durable/DurableSteerStore.cs`、`Steering/DurableSteerInbox.cs`、`Runtimes/Durable/DurableExecutionAttachment.cs`（`SteerAsync` 传递 `executionId`）、`Runtimes/Durable/DurableExecutionCoordinator.cs`（终态提交关闭本 Turn 全部实例行并交还剩余 Steer）
- 修改：`tests/Agw.Architecture.Tests/BackendArchitectureTests.cs`（`EntityOwners` 登记 `DurableExecutionInstanceRecord`）、`RawPersistenceInventoryTests.cs`
- 测试：新增 `DurableExecutionInstanceStoreTests.cs`、`DurableSteerStoreTests.cs`

**接口：**
- 产出（`DurableExecutionInstanceStore`，全部写入经 `IExecutionWriteGuard` 的租约检查事务）：
  - `Task<DurableInstanceOpenResult> OpenOrFindAsync(Guid turnId, string sessionKey, string nodePath, int activationIndex, int segmentIndex, string inputJson, Func<CancellationToken, Task<string?>> takeModeRequest, CancellationToken ct)`：没有行时写入 Open 行并以 `takeModeRequest` 的结果写 `requested_mode`；已有行时返回原行，`takeModeRequest` 不调用。`DurableInstanceOpenResult(Guid ExecutionId, bool Existing, DurableInstanceStatus Status, bool Steerable, string? RequestedMode, string? CheckpointJson, string? ResultJson, string InputJson)`。
  - `Task<int> CountBeforeSegmentAsync(Guid turnId, string sessionKey, int segmentIndex, CancellationToken ct)`。
  - `SaveCheckpointAsync(Guid executionId, string checkpointJson, ...)`；`CompleteAsync(Guid executionId, string resultJson, ...)`（同一事务写结果并置 Closed）；`CloseAsync(Guid executionId, ...)`；`CloseAllAsync(Guid turnId, ...)`；`LockAsync(Guid executionId, ...)`（行锁内 `AsNoTracking` 重读）。
  - `input_json`、`checkpoint_json`、`result_json` 使用 `durable_execution` 存档的现有保护方式。
  - `DurableSteerStore.TakePendingAsync(Guid turnId, Guid? executionId, int stepIndex, int segmentIndex, CancellationToken ct)`；`OfferAsync` 先查同一个 `steerId`（相同目标返回已受理，不同为 `InvalidParam`），再在实例行锁内判断；`ReadDeliveredOfSegmentAsync(Guid turnId, Guid? executionId, int segmentIndex, CancellationToken ct)`。
  - `DurableSteerInbox(IExecutionWriteGuard guard, Guid turnId, Guid? executionId, int segmentIndex)`；重新加入规则见设计文档 5.3。

- [ ] **步骤 1：写失败的测试**
  - `DurableExecutionInstanceStore_OpenTwiceSameActivation_ReturnsExistingRow`、`DurableExecutionInstanceStore_CountBeforeSegment_CountsEarlierRowsOnly`。
  - `DurableSteerStore_OfferToClosedInstance_Rejected`、`DurableSteerStore_ResendAfterInstanceClosed_ReturnsAccepted`、`DurableSteerStore_AgentTurnResendAfterTerminal_ReturnsAccepted`、`DurableSteerStore_TakePending_FiltersByExecution`。
  - 【Postgres】`DurableSteerStore_CloseAndOfferConcurrently_EachSteerHasOneOutcome`：关闭与受理并发 50 次，每条 Steer 恰好一个终态；另有一例固定顺序：关闭先提交，随后提交的 Steer 在行锁内重读到 Closed，得到 `SteerNoActiveTurn`。
  - `DurableSteerInbox_Reexecution_ReinjectsDeliveredOfSameSegment`：已送达而历史中没有的行在 `step_index` 对应的 Step 加入；`MessageId == steerId` 已在历史中的不加入；`steer-delivered` 以原 `steerId` 写出。
  - `DurableSteerInbox_NormalResume_DoesNotReinjectEarlierSegments`。
  - 【Postgres】`AgentTurn_Durable_Takeover_ReinjectsDeliveredSteer`：Steer 记录为 Delivered 之后、模型调用之前使租约过期，接管后模型输入中这条 Steer 恰好出现一次；该 Step 的历史已经提交之后中断时同样恰好一次（设计文档待验证事项）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*SteerDeliveryTests`、`*DurableDistributedStoreTests`、`*DurableLeaseFencingTests`【Postgres】；Architecture 测试。
- [ ] **步骤 5：格式化**

### 任务 19：待回答请求的恢复单元与运行中受理回答（2.5 回答的受理、1.5）

**文件：**
- 修改：`Persistence/Durable/DurableExecutionStore.cs`、`HumanInteraction/Durable/Contracts/DurableHumanInteractionContracts.cs`
- 测试：`DurableExecutionStoreTests.cs`

**接口：**
- 消费：任务 3 的 `ResumeUnitId`、`PermissionMode`。
- 产出：
  - `SubmitHumanResponseAsync` 对 WaitingForHuman、Resuming、Running 都接受仍在待回答列表中的交互 ID；校验与规范化使用请求上的 `PermissionMode`。
  - 保存回答后，所属恢复单元答齐时：WaitingForHuman → Resuming；Running、Resuming 不变。
  - `Task<IReadOnlyList<DurableAnsweredResumeUnit>> ReadAnsweredResumeUnitsAsync(Guid turnId, IReadOnlySet<string> alreadyContinued, CancellationToken ct)`，`DurableAnsweredResumeUnit(string ResumeUnitId, Guid? ExecutionId, IReadOnlyList<DurableResolvedInteraction> Interactions)`。
  - `Task AddPendingAsync(Guid turnId, IReadOnlyList<DurablePendingInteraction> requests, CancellationToken ct)` 与 `Task RemovePendingAsync(Guid turnId, string resumeUnitId, CancellationToken ct)`，在调用方的租约检查事务中执行。

- [ ] **步骤 1：写失败的测试**
  - `DurableExecutionStore_OneResumeUnitAnswered_EntersResuming`、`DurableExecutionStore_PartialBatchAnswered_StaysWaiting`、`DurableExecutionStore_AnswerWhileRunning_AcceptedForRegisteredRequest`（状态保持 Running）。
  - `DurableExecutionStore_SubmitHumanResponse_UsesRequestPermissionMode`：清单 Turn 模式 `AlwaysAsk`、请求 `AllowSameArguments`，批准回答保存为 `AlwaysArguments`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`*DurableExecutionStoreTests`、`*DurableInteractionStateTests`、`*DurableAgentExecutionFacadeTests`。
- [ ] **步骤 5：格式化**

### 任务 20：Distributed 节点实例的等待、实例存档、宿主选项与立即发布（2.1、2.5、1.1）

**文件：**
- 新增：`Agents/Turns/AgentExecutionHostOptions.cs`
- 修改：`Agents/Turns/AgentExecutionRunner.cs`（节点作用域的 `SaveCheckpointAsync` 写实例存档）、`Agentflows/Context/AgentExecutionNodeAgent.cs`（Distributed 分支：执行序号 = `CountBeforeSegmentAsync` + 本次运行中该路径已开始的次数；开启实例行；返回 `WaitingForHuman` 时在一个租约检查事务中写实例存档、`AddPendingAsync`、提交 `interaction-request` 与 `agent-execution-status(waiting)`，提交后发布）、`Runtimes/Durable/DurableExecutionCoordinator.cs`（分段结束的提交不再发布请求）
- 测试：新增 `AgentExecutionHostOptionsTests.cs`、`AgentExecutionNodeAgentDurableTests.cs`；修改 `AgentExecutionRunnerTests.cs`

**接口：**
- 产出：
  - `internal static class AgentExecutionHostOptions`：`string Serialize(IReadOnlyList<ChatMessage> nodeInput, AgentRunOptions? hostOptions)`（含附加指令与工具声明的名称、描述、参数 JSON schema；含可调用函数时抛出 `AgwException(AgentExecutionFailed)`）；`(IReadOnlyList<ChatMessage> NodeInput, AgentRunOptions? HostOptions) Deserialize(string inputJson)`，还原的工具为只有声明的函数。
  - 节点作用域的实例存档写入方式：`ExecutionScope.InstanceCheckpoints : IExecutionInstanceCheckpointSink?`，`internal interface IExecutionInstanceCheckpointSink { Task SaveAsync(Guid executionId, AgentTurnCheckpoint checkpoint, CancellationToken ct); }`；Distributed 由 `DurableExecutionInstanceStore` 实现，InProcess 由 `AgentExecutionRegistry` 实现（供任务 34 使用）。

- [ ] **步骤 1：写失败的测试**
  - `AgentExecutionHostOptions_HandoffTools_RoundTrip`：名称、描述与参数 schema 不变；含可调用函数时保存失败（同时验证设计文档待验证事项“宿主选项”的前半）。
  - `AgentExecutionRunner_DurableWaiting_ReturnsPendingInteractionsAndSavesInstanceCheckpoint`：Turn 作用域与节点作用域各一例。
  - `NodeAgent_Durable_Waiting_RegistersAndPublishesRequestsImmediately`：A 提问时 B 仍在执行，`interaction-request` 已经可以从事件流读到，`pending_interactions_json` 含它。
  - `NodeAgent_Durable_ActivationIndex_CountsRowsOfEarlierSegments`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*DurableExecutionCoordinatorStartTests`、`*DurableExecutionConversationTests`。
- [ ] **步骤 5：格式化**

### 任务 21：分段中继续已答齐的实例与分段结束条件（2.5）

**文件：**
- 修改：`Runtimes/Durable/DurableExecutionCoordinator.cs`（续租时调用 `ReadAnsweredResumeUnitsAsync` 并交给 `AgentflowTurnExecutor`）、`Agentflows/Turns/AgentflowTurnExecutor.cs`（结束条件、两个检查时刻、保留 Superstep 的 checkpoint、`ThrowIfAnswerNotRestored` 的范围、恢复分段只继续已答齐的实例）、`Agentflows/Context/AgentExecutionNodeAgent.cs`（从实例存档继续：以回答为 `ResolvedInteractions`、以 `input_json` 还原 `HostOptions`，写出带这批 ID 的 running；结束时同一事务写 `result_json`、关闭行、`RemovePendingAsync`）
- 测试：`AgentExecutionNodeAgentDurableTests.cs`；新增【Postgres】`AgentflowDurableInstanceTests.cs`

**接口：**
- 产出：`AgentflowTurnExecutor.ContinueAnsweredUnitsAsync(IReadOnlyList<DurableAnsweredResumeUnit> units, CancellationToken ct)`；分段结束判断方法 `bool CanEndSegment()`（三个条件见设计文档 2.5），每个 `SuperStepCompletedEvent` 之后与每次实例完成等待登记之后调用。
- 交给实例的回答保留在 `responses_json` 中，到该实例保存下一个实例存档或结束时与它的请求一起移除；交给 HumanGate 与计划审核的回答保留到分段结束。

- [ ] **步骤 1：写失败的测试**（前两项同时验证设计文档待验证事项“恢复分段”与“实例再次进入等待时的分段结束”）
  - `AgentflowTurnExecutor_Durable_ResumeSegment_ContinuesAnsweredInstancesOnly`：两个并行节点各提一个问题，分两次回答，每段的结束状态与 checkpoint 符合 2.5。
  - `AgentflowTurnExecutor_Durable_InstanceWaitsAgainAfterLastSuperstep_EndsSegment`：A 回答后继续，B 完成最后一个 Superstep，A 再次提问，分段以 `WaitingForHuman` 结束；从保留的 checkpoint 恢复并回答第二个问题后流程完成。
  - `AgentflowTurnExecutor_Durable_AnsweredUnitWhileRunning_ContinuesInstanceInSameSegment`。
  - `AgentflowTurnExecutor_Durable_SegmentEndsOnlyWhenNothingCanProgress`。
  - `NodeAgent_Durable_PauseAndResumeSameExecutionId`。
  - `NodeAgent_Durable_HandoffMemberContinuedFromCheckpoint_HandsOff`（设计文档待验证事项“宿主选项”的后半）。
  - `NodeAgent_Durable_SteerWhileWaiting_DeliveredAfterAnswer`（Review Focus 3）。
  - 【Postgres】`AgentflowDurable_AnswerAtSegmentEnd_ContinuesOrResumes`：在分段即将结束时提交回答，执行继续运行或直接进入 Resuming，不停在 WaitingForHuman（设计文档待验证事项“续租时读取回答”）。
  - 【Postgres】`AgentflowDurable_ParallelBranch_CRunsWhileAWaits`：A、B 并行、C 只依赖 B，A 等待期间 C 在同一个分段中执行。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*DurableExecutionCoordinatorStartTests`、`*DurableSchedulerTests`、`*AgentflowCheckpointStoreTests`。
- [ ] **步骤 5：格式化**

### 任务 22：Worker 接管后的执行实例（2.5 接管、5.3）

**文件：**
- 修改：`Agentflows/Context/AgentExecutionNodeAgent.cs`（核对输入；按行状态处理四种情况）、`Persistence/Durable/DurableExecutionInstanceStore.cs`
- 测试：`AgentExecutionNodeAgentDurableTests.cs`、【Postgres】`AgentflowDurableInstanceTests.cs`

**接口：**
- 产出：`internal static class AgentExecutionInputComparer`（放在 `Agentflows/Context/`）：`bool AreEquivalent(IReadOnlyList<ChatMessage> left, IReadOnlyList<ChatMessage> right)`，逐条比较角色、作者与内容（文字、媒体、函数调用及其结果），不比较 `MessageId` 与时间。不同时抛出 `AgwException(AgentExecutionFailed)`，消息带节点路径与执行序号。

- [ ] **步骤 1：写失败的测试**
  - `NodeAgent_Durable_Takeover_InputDiffers_FailsWithoutUsingSavedResult`：只有 `MessageId` 与时间不同时视为相同。
  - `NodeAgent_Durable_Takeover_ClosedInstanceWithResult_ReturnsSavedResultAndStaysClosed`：模型没有被调用；对它首次发送 Steer 得到 `SteerNoActiveTurn`。
  - `NodeAgent_Durable_Takeover_ClosedInstanceWithoutResult_ReexecutesWithoutAcceptingSteer`：`running` 带 `steerable = false`。
  - `NodeAgent_Durable_Takeover_WaitingInstance_ContinuesFromInstanceCheckpoint`：使用 `responses_json` 中保留的回答。
  - `NodeAgent_Durable_Takeover_OpenInstanceWithoutCheckpoint_ReexecutesWithSteerAndMode`：沿用 `executionId`，取到 Pending 的 Steer，再次应用 `requested_mode`。
  - `NodeAgent_Durable_Takeover_MatchesByActivationIndex`：同一分段执行两次，第一次不取走第二次的 Steer。
  - 【Postgres】`AgentflowDurable_Takeover_FlowShapes_InputsMatch`：顺序、并行、循环与四种协作块各做一次接管，没有输入核对失败（设计文档待验证事项“接管后的节点输入”与“Distributed 接管”）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**
- [ ] **步骤 5：格式化**

### 任务 23：流程自己的模型输出与流程请求在重新运行时沿用（2.2、2.5）

**文件：**
- 新增：`src/server/Agw.Data/Entities/Executions/DurableExecutionFlowModelCallRecord.cs` 与配置；`Persistence/Durable/DurableFlowModelCallStore.cs`；`Agentflows/Workflows/Builders/RecordedModelCallChatClient.cs`
- 修改：`Agentflows/Workflows/Builders/MagenticBlockBuilder.cs`（Distributed 中 manager 的 chat client 外加 `RecordedModelCallChatClient`）、`Agentflows/Workflows/AgentflowWorkflowCompiler.cs`（`CreateOutputBinding`：Distributed 中先保存摘要再转发，已有记录时沿用）、`Agentflows/Turns/AgentflowTurnExecutor.cs`（HumanGate 与计划审核在分段中途登记的请求与回答保留到分段结束；重新运行时先按请求 ID、再按节点路径与次序对应）
- 修改：`BackendArchitectureTests.cs`（`EntityOwners` 登记 `DurableExecutionFlowModelCallRecord`）、`RawPersistenceInventoryTests.cs`
- 测试：新增 `RecordedModelCallChatClientTests.cs`；`AgentflowWorkflowCompilerTests.cs`、`AgentflowTurnExecutorTests.cs`、【Postgres】`AgentflowDurableInstanceTests.cs`

**接口：**
- 产出：
  - `DurableFlowModelCallStore.ReadAsync(Guid turnId, string sessionKey, int segmentIndex, int callIndex, CancellationToken ct) : Task<string?>`；`SaveAsync(Guid turnId, string sessionKey, int segmentIndex, int callIndex, string responseJson, CancellationToken ct)`（租约检查事务）。`response_json` 使用与 `execution_instance` 相同的保护方式。
  - `internal sealed class RecordedModelCallChatClient : DelegatingChatClient`，构造参数 `(IChatClient inner, DurableFlowModelCallStore store, Guid turnId, string sessionKey, int segmentIndex)`；按调用次序读取或保存，流式与非流式都支持。

- [ ] **步骤 1：写失败的测试**
  - `RecordedModelCallChatClient_Rerun_ReturnsSavedResponsesInOrder`：有记录的次序不调用内层客户端，没有记录的照常调用并保存（同时验证设计文档待验证事项“manager 的模型调用”）。
  - `MagenticBlock_Durable_Takeover_MemberReceivesSameInstruction`。
  - `AgentflowWorkflowCompiler_SummaryOutput_Durable_SavesBeforeForwarding`、`AgentflowWorkflowCompiler_SummaryOutput_Durable_Rerun_ReusesSavedSummary`：还原的 Result 消息在角色、作者、内容、附加属性与消息 ID 上与原消息相同。
  - `AgentflowTurnExecutor_Durable_Takeover_ReusesRegisteredGateRequestAndAnswer`：没有新的 `interaction-request`，流程按原来的回答继续。
  - 【Postgres】`AgentflowDurable_SummaryOutputThenAgent_TakeoverReusesSummary`：`Input → A → Output（启用摘要）→ B`，B 保存输入之后接管，客户端只看到一条摘要（设计文档待验证事项“Output 摘要的保存”）。
  - 【Postgres】`AgentflowDurable_HumanGateAnsweredMidSegment_TakeoverReusesAnswer`（设计文档待验证事项“流程请求在重新运行时的身份”）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**；Architecture 测试。
- [ ] **步骤 5：格式化**

### 任务 24：重新订阅时补发待回答请求（2.5）

**文件：**
- 修改：`Runtimes/Durable/DurableExecutionAttachment.cs`、`Persistence/Durable/DurableExecutionEvents.cs`（使用 `ReadByTypesAsync`）
- 测试：`DurableDistributedStoreTests.cs` 或新增 `DurableExecutionAttachmentTests.cs`

**接口：**
- 产出：`AttachAsync` 在 cursor 不为空时，先读执行行中还没有回答的待回答请求，再按类型读本 Turn 的 `interaction-request` 事件，把交互 ID 属于这些请求、位置不大于 cursor 的事件按原顺序写给这条连接；日志带 `TurnId` 与补发数量。

- [ ] **步骤 1：写失败的测试**：`DurableExecutionAttachment_AttachWithCursor_ReplaysUnansweredRequests`：补发仍待回答、位置不大于 cursor 的请求，消息 ID 与位置不变；已有回答的不补发；cursor 为空时不补发；位置大于 cursor 的由随后的读取送达且只出现一次。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*ExecutionHubContractTests`、`*DurableAgentExecutionFacadeTests`。
- [ ] **步骤 5：格式化**

## 阶段五：流程请求

### 任务 25：请求来源与嵌套 Workflow 中的 HumanGate（2.8）

**文件：**
- 修改：`Agentflows/Context/AgentflowNodeScopedAgent.cs`（外层包装写入 `Agw.FlowRequest`）、`Agentflows/Workflows/AgentflowWorkflowMetadata.cs`、`Agentflows/Runtime/AgentflowRuntimeFactory.cs`（`CreateAiWorkflow` 把各级子流程的 HumanGate、`CheckpointMarker` 与 Magentic 块按节点路径并入）、`Agentflows/Turns/AgentflowTurnExecutor.cs`（`RequestInfoEvent` 的四步判断；以 `FunctionResultContent(call.CallId, payload)` 回应）、`Agentflows/Messaging/AgentflowMessageMapper.cs`
- 测试：新增 `AgentflowFlowRequestTests.cs`；`AgentflowWorkflowMetadataTests.cs`

**接口：**
- 产出：
  - `internal sealed record AgentflowFlowRequestSource(string NodePath, string PortId)`，`AgentflowFlowRequestSource.PropertyKey = "Agw.FlowRequest"`，`Write(FunctionCallContent call)`、`bool TryRead(FunctionCallContent call, out AgentflowFlowRequestSource source)`。
  - `AgentflowWorkflowMetadata.FlowRequestNodes : IReadOnlyDictionary<string, AgentflowFlowRequestNode>`（键为节点路径），`AgentflowFlowRequestNode` 为 HumanGate（节点名与 `HumanGateOptions`）、CheckpointMarker（存档名）、MagenticBlock（块名）三种。
  - 嵌套 HumanGate 映射为 `WorkflowGateInteraction`，来源 `nodeId` 为收到请求的顶层节点，交互 ID 为 `ForProviderRequest(关卡的节点路径, 请求 ID)`。

- [ ] **步骤 1：写失败的测试**（同时验证设计文档待验证事项“嵌套 Workflow 与块内部的流程请求”）
  - `AgentflowTurnExecutor_NestedHumanGate_MapsByRequestSourceAndResponds`：一级与两级嵌套；`nodePath` 为 `{嵌套节点}/choose`，顶层节点写出 waiting；回答后子流程沿所选出边继续；请求等待期间保存、恢复 checkpoint 后请求来源仍在。
  - `AgentflowTurnExecutor_NestedHumanGate_SameNodeIdInParentAndChild_Distinguished`：同一个子流程被引用两次时同样各自对应。
  - `AgentflowTurnExecutor_NestedHumanGate_Rejected_StopsFlow`、`AgentflowTurnExecutor_NestedHumanGate_NoChannel_WritesUnavailable`。
  - `AgentflowTurnExecutor_UnknownFunctionCallRequest_Throws`。
  - `AgentflowWorkflowMetadata_NestedFlows_MergedByNodePath`：块成员中的嵌套 Workflow 路径段为 `{块的 nodeId}.{memberId}`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*AgentflowTurnExecutorTests`、`*AgentflowMessageMapperTests`。
- [ ] **步骤 5：格式化**

### 任务 26：嵌套 Workflow 中的 CheckpointMarker（2.8）

**文件：**
- 修改：`Agentflows/Checkpoints/AgentflowCheckpointContracts.cs`（`AgentflowCheckpointMarker` 与 `AgentflowCheckpointMarkerInfo` 新增 `NodePath`）、`Agentflows/Checkpoints/AgentflowCheckpointStore.cs`（`ResumeCheckpointNodeIds` 改为 `ResumeCheckpointNodePaths`）、`Agentflows/Turns/AgentflowTurnExecutor.cs`、`agentflow-checkpoint` 消息与 Hub 方法 `GetAgentflowCheckpoints` 的投影
- 测试：`AgentflowFlowRequestTests.cs`、`AgentflowCheckpointStoreTests.cs`

- [ ] **步骤 1：写失败的测试**
  - `AgentflowTurnExecutor_NestedCheckpointMarker_RecordsAndContinues`：标记 `nodeId` 为顶层节点、`nodePath` 为标记的路径；顶层标记的 `nodePath` 等于 `nodeId`。
  - `AgentflowCheckpointStore_ResumeFromNestedMarker_RespondsWithoutRecording`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*AgentflowCheckpointPersistenceTests`、`*AgentflowRuntimeCheckpointTests`、`*AgentflowResumeValidationTests`。
- [ ] **步骤 5：格式化**

### 任务 27：Magentic 计划审核（2.2 后半）

**文件：**
- 修改：`Agentflows/Messaging/AgentflowMessageMapper.cs`（按请求来源识别 `RequestPlanReview`，映射为 `WorkflowGateInteraction`；回答转为 `MagenticPlanReviewResponse`）、`Agentflows/Turns/AgentflowTurnExecutor.cs`
- 测试：`AgentflowMessageMapperTests.cs`、`AgentflowFlowRequestTests.cs`

- [ ] **步骤 1：写失败的测试**（同时验证设计文档待验证事项“计划审核”与“Magentic”）
  - `AgentflowMessageMapper_PlanReviewRequest_MapsToWorkflowGate`：`Prompt`、`Choices`（approve、revise）、`AllowResponseText = true`、`InputPreview`、`ToolName`、交互 ID 与设计文档 2.2 相同；`IsStalled = true` 时使用 stalled 文案。
  - `AgentflowTurnExecutor_PlanReview_RespondsWithFunctionResult`：批准与修改各一例，没有回应类型不符的异常。
  - `MagenticBlock_PlanSignoff_ApproveAndRevise_ContinueWorkflow`：批准后成员执行；修改后 manager 重新规划并再次请求审核；块位于顶层与嵌套 Workflow 内部各一例。
  - `MagenticBlock_PlanSignoff_NoChannel_WritesUnavailable`：文案 `Plan review requires an active approval channel.`。
  - `MagenticBlock_MemberAsks_RequestForwardedThroughBlock`：参与成员的提问经块向外转出。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**
- [ ] **步骤 5：格式化**

## 阶段六：提问工具与 A2A

### 任务 28：Codex request_user_input 桥接（3.2）

**文件：**
- 新增：`Agents/ExternalAgents/Codex/CodexRequestUserInputBridge.cs`
- 修改：`Agents/Runtime/AgentRuntimeFactory.CreateExternalAgents.cs`（`CreateCodexAgent` 在 `StartAsync` 之后注册；MAF builder 的 `Use(runFunc, runStreamingFunc)` 在每次运行开始时捕获通道与来源，位于 `ExternalSteerAgent` 内层）、`Agents/ExternalAgents/Codex/CodexAgentRuntimeOptionsMapper.cs`（`RequestUserInputEnabled`）、Codex 历史适配层中记录调用结果的位置（遮蔽保密答案）
- 测试：新增 `CodexRequestUserInputBridgeTests.cs`；`CodexThreadInstructionsTests.cs` 或 Codex 选项映射的现有测试类；`CodexHistoryAdapterTests.cs`

**接口：**
- 产出：`CodexRequestUserInputBridge(HumanInteractionContextAccessor accessor, bool allowInteraction)`；`Task<ToolRequestUserInputResponse> HandleAsync(<SDK 请求参数>, CancellationToken ct)`；映射规则见设计文档 3.2 的两张表与回答格式。

- [ ] **步骤 1：写失败的测试**
  - `CodexRequestUserInputBridge_MapsQuestionsAndAnswers`：含 `id`、`allowOther`、`secret`、`options = null` → 空数组、`user_note: ` 备注、取消时 `answers` 为空对象、问题文字重复时 JSON-RPC 错误。
  - `CodexRequestUserInputBridge_NoChannel_RespondsWithError`：错误文案固定值。
  - `CodexRequestUserInputBridge_SecretAnswer_MaskedInHistory`：历史中保密答案与 `user_note` 为 `******`，交给 Codex 的是原值。
  - `CodexRuntimeOptions_ExtraDisablesRequestUserInput_EffectiveValueFalse`；后台 Agent 为 false。
  - Codex 真实进程（`CodexAppServerFixture`，环境可用时运行）：`CodexRequestUserInput_LiveProcess_RequestReceivedAndAnswered`，验证设计文档待验证事项的两条 Codex 条目，并记录空 `answers` 时 Codex 交给模型的内容。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*CodexHistoryAdapterTests`、`*CodexThreadInstructionsTests`。
- [ ] **步骤 5：格式化**

### 任务 29：AsksUserQuestions、节点提问说明与 Pi 请求来源（3.1、3.3）

**文件：**
- 修改：`Agents/Runtime/AgentRuntime.cs`（`AsksUserQuestions`）、`Agents/Runtime/AgentRuntimeFactory.CreateRuntime.cs` 与 `CreateExternalAgents.cs`（按引擎计算）、`Agentflows/Messaging/AgentflowMessageTransforms.cs`（`ApplyInstructions(messages, instructions, guidance)`）、`Agentflows/Context/AgentExecutionNodeAgent.cs`（交互式运行、`AsksUserQuestions = true` 且 `instanceResultOnly = false` 时追加说明）、`Agents/ExternalAgents/Pi/PiExtensionUiBridge.cs`
- 测试：`AgentCapabilityComposerTests.cs`、`AgentExecutionNodeAgentTests.cs`、`PiIntegrationAdapterTests.cs` 或 Pi 桥接的现有测试类

**接口：**
- 产出：`AgentRuntime.AsksUserQuestions : bool`，规则见设计文档 3.3 的表；节点提问说明的文字按设计文档 3.3 的代码块，`{nodeName}` 替换为节点名。

- [ ] **步骤 1：写失败的测试**
  - `AgentRuntime_ProjectProvidedAskUserQuestion_AsksUserQuestions`、`AgentRuntime_ClaudeCodeDisallowsAskUserQuestion_DoesNotAsk`（`DisallowedTools` 含 `AskUserQuestion` 或 `*`）。
  - `NodeAgent_Guidance_AppendedAndNotPersisted`：说明与节点指令在同一条 System 消息中，标记为 AIContextProvider 来源，不写入历史；ResultOnly 生效或无人值守时不追加。
  - `PiExtensionUiBridge_NodeRun_RequestCarriesExecutionSource`：`Source` 带 `executionId`、`nodePath`、`ToolName = "PiExtensionUI"`、`CallId = request.Id`。
  - 真实进程（Claude Code 与 Codex 环境可用时）：`NodeGuidance_LiveProcess_ReachesModelRequest`（设计文档待验证事项“节点提问说明”）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**
- [ ] **步骤 5：格式化**

### 任务 30：A2A 会话的等待回复记录与远端操作（第 4 节）

**文件：**
- 新增：`Agents/Contracts/IUserReplyAwaitingSession.cs`、`Agents/Contracts/IUserReplyAwaitingAgent.cs`
- 修改：`Agents/ExternalAgents/A2A/A2ARemoteAgentSession.cs`、`Agents/ExternalAgents/A2A/A2ARemoteAgent.cs`
- 测试：新增 `A2A/A2ARemoteAgentUserReplyTests.cs`；`A2A/A2ARemoteAgentSessionTests.cs`

**接口：**
- 产出：
  - `internal interface IUserReplyAwaitingSession { bool AwaitingUserReply { get; } UserReplyRecord? ReplyRecord { get; set; } }`；`internal sealed record UserReplyRecord(Guid ExecutionId, string CallId, string? StatusMessageId, DateTimeOffset? StatusTime, string? ReplyMessageId)`。`AwaitingUserReply` 只在 Task 状态为 `input-required` 时为 true。
  - `internal interface IUserReplyAwaitingAgent { Task AbandonUserReplyAsync(AgentSession session, CancellationToken ct); Task<UserReplyReconciliation> ReconcileUserReplyAsync(AgentSession session, CancellationToken ct); }`；`internal enum UserReplyReconciliation { NotReceived, Received }`；无法判断时抛出 `AgwException(A2ARemoteAgentRequestFailed, "The remote A2A agent did not report whether it received the reply.")`。
  - `A2ARemoteAgent.CreateRequest` 在会话带记录且 `ReplyMessageId` 不为空时使用它；收到带回复的 Step 的远端响应后清除记录。`Received` 时这个 Step 不发送，以读到的 Task 作为响应，走 `RecoverClosedStreamAsync` 的同一条路径。
  - `AbandonUserReplyAsync`：`tasks/cancel`（`CancelTaskTimeout`，不受 Turn 取消影响），Task 状态记为 `Canceled`，清除记录；请求失败时清除会话中的 Task。

- [ ] **步骤 1：写失败的测试**
  - `A2ARemoteAgentSession_AuthRequired_DoesNotAwaitUserReply`。
  - `A2ARemoteAgentSession_ReplyDelivered_ClearsAwaitingRecord`：提交回答时记录不变，带回复的 Step 收到响应后清除。
  - `A2ARemoteAgent_ReplyWithAwaitingRecord_UsesRecordedMessageId`：重复发送时 `MessageId` 相同，其余请求每次不同。
  - `A2ARemoteAgent_ReconcileUserReply_HistoryContainsReply_DoesNotResend`、`A2ARemoteAgent_ReconcileUserReply_NewQuestion_RegistersSecondReplyRequest`（状态标识不同）、`A2ARemoteAgent_ReconcileUserReply_SameQuestion_SendsOnce`、`A2ARemoteAgent_ReconcileUserReply_Undeterminable_Throws`。
  - `A2ARemoteAgent_AbandonUserReply_CancelsTaskAndNextInputStartsNewTask`：同一个 `ContextId` 下开始新的 Task（`A2ATestAgentServer` 上验证设计文档待验证事项的两条 A2A 条目；真实 A2A 服务的验证在任务 46）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`--filter-class "*A2ARemoteAgent*"`，以及 `dotnet test --project tests/Agw.A2A.Tests`。
- [ ] **步骤 5：格式化**

### 任务 31：执行核心中的 A2A 等待回复（InProcess）与放弃（第 4 节）

**文件：**
- 新增：`Agents/Turns/AgentUserReply.cs`
- 修改：`Agents/Turns/AgentExecutionRunner.cs`（Step 结束、不再请求工具、会话 `AwaitingUserReply` 且实例接受交互时登记 `reply` 并等待；发送之前生成回复的 `MessageId` 写入记录；退出之前留有本实例记录时 `AbandonUserReplyAsync`；新实例开始时发现其他 `executionId` 的记录先放弃）
- 测试：`AgentExecutionRunnerTests.cs`、`AgentExecutionNodeAgentTests.cs`

**接口：**
- 产出：`AgentUserReply.CreateRequest(ExecutionScope scope, string name, string remoteMessage) : UserInputRequest`（`inputKind = "reply"`，`prompt = "{name} is waiting for your reply."`，`payload = { message }`，`ToolName = "agw_user_reply"`，`CallId` 为新的 UUIDv7）；`AgentUserReply.ReadAnswer(InteractionResponse response) : ChatMessage`（经 `AgwMessageUtil.CreateUserChatMessage`）。

- [ ] **步骤 1：写失败的测试**
  - `AgentExecutionRunner_A2AInputRequired_WaitsForReplyAndContinuesSameTask`：普通运行与节点各一例，回复带图片，同一个 TaskId。
  - `AgentExecutionRunner_A2AReplyWaitInterrupted_CancelsRemoteTask`：普通运行与节点各一例。
  - `AgentExecutionRunner_A2AReplyAcceptedBeforeSend_InterruptCancelsRemoteTask`。
  - `AgentExecutionRunner_A2AStaleReplyRecord_AbandonsBeforeNewInput`。
  - `AgentExecutionRunner_A2ANonInteractive_NextInputContinuesTask`：普通运行与节点各一例。
  - `NodeAgent_A2AInputRequired_InProcess_DownstreamReceivesAfterReply`：等待期间节点让出 Workflow，回复之后下游才收到结果。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面两个类与 `*A2ARemoteAgentExecutionTests`、`*A2ARemoteAgentTurnRecoveryTests`。
- [ ] **步骤 5：格式化**

### 任务 32：Distributed 中的 A2A 等待回复、回复核对与放弃（第 4 节）

**文件：**
- 新增：`Runtimes/Durable/DurableUserReplyAbandonment.cs`
- 修改：`Agents/Turns/AgentExecutionRunner.cs`（Distributed：登记 `reply` 后返回 `WaitingForHuman`；从存档继续时识别记录，`replyMessageId` 为空时经 `IExecutionWriteGuard` 写入后发送，已有值时先 `ReconcileUserReplyAsync`）、`Persistence/Durable/DurableExecutionStore.cs`（`SetReplyMessageIdAsync`）、`Runtimes/Durable/DurableExecutionCoordinator.cs`（`InterruptAsync` 与分段失败结果提交之前调用放弃）
- 测试：`AgentExecutionRunnerTests.cs`、`A2A/A2ARemoteAgentDurableTests.cs`、【Postgres】`AgentflowDurableInstanceTests.cs`

**接口：**
- 产出：
  - `DurableExecutionStore.SetReplyMessageIdAsync(Guid turnId, string interactionId, string messageId, CancellationToken ct)`（租约检查事务）。
  - `DurableUserReplyAbandonment.AbandonAsync(DurableExecutionRecord execution, CancellationToken ct)`：读取仍保留的 `reply` 请求（含已有回答的），按来源找到 Agent 与会话（普通运行的会话，或节点会话键对应的会话），会话中留有该请求的记录时创建 A2A 运行实例、`AbandonUserReplyAsync`、保存会话。

- [ ] **步骤 1：写失败的测试**
  - `AgentExecutionRunner_A2AInputRequired_Durable_WaitsAndResumes`：普通运行与节点各一例。
  - `AgentExecutionRunner_A2AReply_Durable_SavesReplyMessageIdBeforeSend`：`replyMessageId` 在发送之前提交；为空时不核对远端。
  - `DurableInterrupt_UnansweredA2AReply_CancelsRemoteTaskInAnyActiveStatus`：WaitingForHuman、Resuming、Running 各一例。
  - `DurableInterrupt_AnsweredButUndeliveredA2AReply_CancelsRemoteTask`。
  - `DurableSegmentFailure_UnansweredA2AReply_CancelsRemoteTask`。
  - 【Postgres】`AgentflowDurable_ReplySentBeforeResponseSaved_TakeoverDoesNotResend`：远端提出第二个问题时用户看到第二个问题；远端没有收到时以同一个 `MessageId` 发送一次；无法判断时实例失败并 `tasks/cancel`。
  - 【Postgres】`AgentflowDurable_InterruptConcurrentWithAnswer_SingleTerminalState`（设计文档待验证事项“Distributed 中断回复尚未交给远端的执行”）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**
- [ ] **步骤 5：格式化**

## 阶段七：节点模式与命名存档

### 任务 33：节点模式请求（6.7）

**文件：**
- 新增：`src/server/Agw.Data/Entities/Agents/AgentflowNodeModeRequest.cs` 与配置；`Agents/Sessions/AgentflowNodeModeRequestStore.cs`；`src/server/Agw.Agents/Definitions/Agents/AgentflowNodeModeService.cs`；`src/server/Agw.Agents/Definitions/Controllers/AgentflowNodeModesController.cs`
- 修改：`Commands/Mode/SetModeCommand.cs`、`Inbound/Connections/ExecutionConnectionContext.cs`（`SetModeAsync`）、`Agentflows/Context/AgentExecutionNodeAgent.cs`（InProcess 新实例读取并删除；Distributed 经 `OpenOrFindAsync` 的 `takeModeRequest`；写出带 `nodePath` 的 `mode-status`）、对话清空与删除的协调代码（`Agw.Infrastructure`，用 `git grep -n "agent_session_state\|AgentSessionStates" -- src/server/Agw.Infrastructure` 找到同一事务）、`IAgentsDbContext` 与 `AgwDbContext`、`BackendArchitectureTests.cs`（`EntityOwners`）、`RawPersistenceInventoryTests.cs`
- 测试：新增 `AgentflowNodeModeTests.cs`

**接口：**
- 消费：任务 6 的 `AgentflowAgentNodeEnumerator`，任务 7 的 `SupportsMode` 判断。
- 产出：
  - `SetModeCommand.NodePath : string?`、`AgentflowId : Guid?`、`AgentflowRevision : int?`。
  - `AgentflowNodeModeService.ValidateAsync(Guid agentflowId, int? agentflowRevision, string nodePath, Guid agentId, CancellationToken ct)`；`ListPendingAsync(Guid conversationId, Guid agentflowId, CancellationToken ct) : Task<IReadOnlyList<AgentflowNodeModeDto>>`，`AgentflowNodeModeDto(string NodePath, string Mode)`。
  - `GET /api/agents/agentflow-node-modes?conversationId=&agentflowId=` 返回 `ApiResult.Ok(list)`。
  - `AgentflowNodeModeRequestStore.SaveAsync(Guid conversationId, Guid agentflowId, string nodePath, Guid agentId, string mode, CancellationToken ct)`；`TakeAsync(Guid conversationId, string sessionKey, Guid currentAgentId, CancellationToken ct) : Task<string?>`（删除请求；`agent_id` 不同时返回 null 并记录日志）。

- [ ] **步骤 1：写失败的测试**
  - `SetModeAsync_AgentflowBeforeFirstTurn_SavesRequestForCommandAgentflow`、`SetModeAsync_SamePathInTwoAgentflows_RequestsAreSeparate`、`SetModeAsync_NodeAgentMismatchOrUnknownPath_ReturnsInvalidParam`（含 Agent 目标带节点字段）。
  - `AgentflowNodeModeService_ReturnsPendingModesOfConversation`：其他用户的对话返回空数组。
  - `NodeModeRequest_NodeAgentChanged_DeletedWithoutApplying`、`NodeModeRequest_NodeSkippedThisTurn_AppliedOnNextExecution`、`NodeModeRequest_LoopReentry_NotReappliedOverModeSet`、`NodeModeRequest_ResumeSuspendedInstance_NotApplied`（Distributed）、`NodeModeRequest_ConversationCleared_Deleted`（清空与删除各一例）。
  - `NodeModeRequest_SavedThenStarted_ModeStatusPendingThenApplied`：保存后写出 `pending = true`，实例开始时写出 `pending = false` 与实际模式。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**；Architecture 测试；运行导出脚本与 `pnpm gen:api`。
- [ ] **步骤 5：格式化**

### 任务 34：命名存档恢复：重建未结束的执行实例（2.7 前半）

**文件：**
- 修改：`Agentflows/Turns/AgentflowTurnExecutor.cs`（记录存档时为每个未回应的 `agw_execution_wait` 保存恢复点；恢复时按原 `executionId` 找恢复点并登记新实例，记录对应关系）、`Agentflows/Checkpoints/` 中记录与恢复命名存档的代码（恢复点随存档保存；历史截断对各节点历史范围使用各自的边界）、`Agentflows/Context/AgentExecutionNodeAgent.cs`（按对应关系返回新实例的 `FinalResponse`）、`Agentflows/Runtime/AgentflowRuntime.cs`
- 测试：新增 `AgentflowNamedCheckpointRecoveryTests.cs`

**接口：**
- 产出：`internal sealed record AgentExecutionRecoveryPoint(string NodePath, int ActivationIndex, Guid ExecutionId, string HistoryScope, long HistoryBoundary, string InputJson, AgentTurnCheckpoint? InstanceCheckpoint, IReadOnlyList<ChatMessage>? FinalResponse)`，随命名存档以现有保护方式保存。选择规则见设计文档 2.7（外部引擎与 A2A 的实例不使用实例存档）。

- [ ] **步骤 1：写失败的测试**
  - `NamedCheckpoint_WaitingSystemInstance_ResumesFromInstanceCheckpoint`：新的 Turn 中以新交互 ID 重新登记请求，回答后继续，流程完成。
  - `NamedCheckpoint_ExternalOrA2AInstance_ReexecutesFromNodeInput`：Claude Code 与 A2A 各一例，实例重新提问。
  - `NamedCheckpoint_FinishedInstanceWithPendingWait_UsesSavedFinalResponse`。
  - `NamedCheckpoint_InstanceHistory_TruncatedAtRecoveryPoint`：实例 A 在记录存档之后继续写入历史，恢复后 A 的节点历史只到恢复点（设计文档待验证事项“命名存档恢复时的模型历史”）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：上面的类与 `*AgentflowCheckpointStoreTests`、`*AgentflowCheckpointPersistenceTests`、`*AgentflowRuntimeCheckpointTests`。
- [ ] **步骤 5：格式化**

### 任务 35：命名存档恢复：外部 Agent 的原生会话（2.7 后半）

**文件：**
- 修改：`Agentflows/Checkpoints/` 中恢复命名存档的代码（在删除边界之后的历史行之前找出受影响的外部节点）、`src/server/Agw.Infrastructure/Agents/AgentflowCheckpointPersistence.cs`（同一个恢复事务中删除 Claude Code、Pi、ACP 节点的 `project_conversation_binding` 行与 A2A 节点的 `agent_session_state` 行）、`Agentflows/Runtime/AgentflowRuntime.cs`（释放受影响节点保留的运行实例）
- 测试：`AgentflowNamedCheckpointRecoveryTests.cs`、`AgentflowCheckpointPersistenceTests.cs`

**接口：**
- 产出：`IAgentflowCheckpointPersistence`（`AgentflowCheckpointPersistence` 实现的接口）的恢复方法增加参数 `IReadOnlyList<string> providerBindingSessionKeysToDelete` 与 `IReadOnlyList<string> agentSessionKeysToDelete`；日志带 `NodePath`、引擎与原因。

- [ ] **步骤 1：写失败的测试**
  - `NamedCheckpoint_ExternalNodeAdvancedAfterCheckpoint_StartsNewProviderSession`：存档之后执行过、或存档时未结束的外部节点，恢复后绑定被删除，下一次执行开始新的原生会话；A2A 节点使用新的 `ContextId`；ACP 节点调用 `session/new`。
  - `NamedCheckpoint_ExternalNodeUntouchedAfterCheckpoint_KeepsProviderSession`。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**
- [ ] **步骤 5：格式化**

### 任务 36：Codex 原生 Turn 记录与 thread 分支（2.7 Codex）

**文件：**
- 新增：`Agents/ExternalAgents/Codex/CodexThreadFork.cs`
- 修改：`Agents/ExternalAgents/Codex/CodexProviderSessionTrackingAgent.cs`（`turn/started` 时追加 `turnId` 与 `executionId`）、`src/server/Agw.Data/Entities/Projects/ProjectConversationBinding.cs` 与配置（`ProviderTurnsJson`，`text` 可空）、`Agw.Projects.Contracts` 与 `Agw.Projects` 的 provider session 接口与实现（追加、读取、改写 `provider_turns_json`；把绑定改为指定的 provider session）、`Agentflows/Turns/AgentflowTurnExecutor.cs`（记录存档时写入各 Codex 节点的项数）、命名存档恢复代码与 `AgentflowCheckpointPersistence.cs`（恢复事务之前分支，事务中改写绑定）
- 测试：`AgentflowNamedCheckpointRecoveryTests.cs`、`CodexAppServerIntegrationTests.cs`（真实进程）

**接口：**
- 产出：
  - `internal sealed class CodexThreadFork`：`Task<string> ForkBeforeTurnAsync(Agent agent, string threadId, string beforeTurnId, CancellationToken ct)`，按该 Agent 的 Codex 配置启动 `CodexAppServerClient`，调用 `ThreadForkAsync`（`beforeTurnId`，`excludeTurns = true`），返回新 thread ID；失败时抛出 `AgwException(AgentExecutionFailed)`，消息带节点路径。
  - provider session 接口新增 `AppendProviderTurnAsync(..., string providerTurnId, Guid executionId, ...)`、`ReadProviderTurnsAsync(...)`、`RebindAsync(..., string providerSessionId, int keepTurnCount, ...)`。

- [ ] **步骤 1：写失败的测试**
  - `CodexProviderSessionTrackingAgent_TurnStarted_AppendsProviderTurn`：保存失败时本次执行失败。
  - `NamedCheckpoint_CodexNode_ForksBeforeFirstExcludedTurn`、`NamedCheckpoint_CodexNodeWithConfiguredThread_BindsFork`、`NamedCheckpoint_CodexNodeWithoutExcludedTurn_KeepsBinding`、`NamedCheckpoint_CodexForkFails_RestoreChangesNothing`（历史行、存档与绑定不变）。
  - 真实进程（`CodexAppServerFixture`，环境可用时运行）：`CodexThreadFork_LiveProcess_ForkBeforeFirstAndThirdTurn`：三个 Turn 的 thread 分别以第一个与第三个 Turn 为 `beforeTurnId` 分支，恢复分出的 thread 让模型复述此前的对话；源 thread 有被中断的 Turn 时分支仍成功（设计文档待验证事项“Codex 的 thread 分支”）。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**；`dotnet test --project tests/Agw.Projects.Tests`；Architecture 测试。
- [ ] **步骤 5：格式化**

### 任务 37：EF migration（需要用户确认）

**文件：**
- 新增：`src/server/Agw.Migrations.Sqlite` 与 `src/server/Agw.Migrations.Postgres` 各一份 migration

- [ ] **步骤 1：向用户确认**是否生成 migration。模型变化：新增 `execution_instance`、`execution_flow_model_call`、`agentflow_node_mode_request`；`execution_steer` 新增 `execution_id`、`segment_index` 并修改索引；`project_conversation_binding` 新增 `agentflow_node_id`、`provider_turns_json` 并修改两个唯一索引；`agentflow_block_member` 删除 `is_manager`。
- [ ] **步骤 2：确认后**按 `docs/1.Development.md` 的两条 `dotnet ef migrations add` 命令生成，名称 `AgentflowExecutionInstances`；检查生成内容中没有外键（`NoForeignKeyModelDiffer`），列名为 `snake_case`。
- [ ] **步骤 3：运行**：`dotnet build Agw.slnx`；`--filter-class "*Migration*"` 的现有迁移测试；【Postgres】`*DurableDistributedStoreTests`。

## 阶段八：客户端

### 任务 38：协议类型与 OpenAPI 类型

**文件：**
- 修改：`packages/execution-types/src/chat-events.ts`、`protocol.ts`、`permissions.ts`；`packages/execution-core/src/protocol.ts`、`execution-status.ts`；`packages/test-harness/src/execution-hub.ts`；`packages/api/openapi.json` 与 `src/openapi.d.ts`
- 测试：`packages/execution-core` 中协议解析的现有测试文件

**接口：**
- 产出（字段名与服务端 JSON 相同）：`SteerCommand.executionId?`；`SetModeCommand.nodePath?`、`agentflowId?`、`agentflowRevision?`；`SetPermissionModeCommand.agentflowId?`、`nodePath?`、`agentId?`；执行设置 `nodePermissionModes?: AgentflowNodePermissionMode[]`；`permission-status` 的 `activeNodePermissionModes`、`nextNodePermissionModes`；`mode-status` 的 `nodePath?`、`pending?`；`AgentExecutionStatusEvent`（设计文档 2.3 的字段）；`steer-returned` 的 `executionId?`、`nodePath?`；questions 的 `id?`、`allowOther?`、`secret?`；`inputKind: "reply"` 的载荷与回答；存档标记 `nodePath`；`GetAgentflowNodeStatuses` 返回值的实例列表。`execution-core` 的解析函数 `parseAgentExecutionStatus(message): AgentExecutionStatusEvent | null`。

- [ ] **步骤 1：写失败的测试**：`parseAgentExecutionStatus` 解析设计文档 2.3 的示例；缺少 `executionId` 时返回 null。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**；运行导出脚本与 `pnpm gen:api`。
- [ ] **步骤 4：运行**：`pnpm --filter @agw/execution-core test`、`pnpm typecheck`、`pnpm test:boundaries`。
- [ ] **步骤 5：格式化**：`pnpm fmt`

### 任务 39：chat-core（6.1、6.2、6.8）

**文件：**
- 修改：`packages/chat-core/src/human-interaction.ts`、`agentflow-node-run-state.ts`、`conversation-render-model.ts`、`suggestions.ts`
- 测试：同目录的 `human-interaction.test.ts`、`human-interaction-call.test.ts`、`agentflow-node-run-state.test.ts`、`conversation-render-model.test.ts`、`suggestions.test.ts`

**接口：**
- 产出：
  - `matchesHumanInteractionCall` 在请求 `source.executionId` 与消息 `additionalProperties.executionId` 都存在时要求相等。
  - `decodeNodePathSegments(nodePath: string): string[]`（`%2F`→`/`、`%25`→`%`），块成员识别使用它。
  - 节点运行状态按 `executionId` 保存实例状态与未回答的 `interactionIds`；顶层节点等待条件见设计文档 6.2。
  - `conversation-render-model` 的输入由 `pendingInteraction` 改为 `pendingInteractions: InteractionRequest[]`。
  - `getAgentSuggestionQueryParams(target, receiver): AgentSuggestionQueryParams[]`，`receiver` 为 `{ kind: "agent" } | { kind: "steer"; agentId } | { kind: "turn-input"; agentNodes } | { kind: "reply" }`。

- [ ] **步骤 1：写失败的测试**
  - `matchesHumanInteractionCall` 在 `executionId` 不同时返回 false；普通运行的匹配不变；循环两次进入同一节点、同一个调用 ID 时第二次的卡片放在第二次执行的工具调用上。
  - `agentflow-node-run-state`：waiting 登记、running 移除；顶层节点等待来自 HumanGate、计划审核或其下实例；路径段含 `%2F` 时仍识别块成员；从 `GetAgentflowNodeStatuses` 快照恢复时读入实例状态与未回答的 `interactionIds`。
  - `conversation-render-model`：同一 Step 两个 `user-input` 请求各自放回对应工具调用，找不到时依次放在末尾。
  - `suggestions`：Agent 目标、Steer 目标、Turn 输入接收节点（多个节点）与回复模式四种情况的查询参数。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`pnpm --filter @agw/chat-core test`。
- [ ] **步骤 5：格式化**

### 任务 40：chat-runtime（6.1、6.5、6.6、6.7）

**文件：**
- 修改：`packages/chat-runtime/src/execution-session.ts`、`execution-session-manager.ts`、`conversation-controller.ts`、`chat-http-client.ts`
- 测试：同目录的 `execution-session-observer.test.ts`、`execution-reconnect.test.ts`、`execution-session-manager.test.ts`、`chat-http-client.test.ts`、`conversation-token-usage.test.ts`

**接口：**
- 产出：
  - `ExecutionSessionManager.submit(submission, mode, options?: { executionId: string; nodeName: string; nodePath: string })`；`SteerRecord` 保存这三项，重发沿用原 `steerId` 与目标。
  - Agentflow 的 Steer 被 `SteerNoActiveTurn` 拒绝或收到 `steer-returned` 时经 `onSteerRejected({ input, nodePath, nodeName })` 放回输入框，不进入队列；Agent Turn 规则不变。
  - `ExecutionSession` 按 `interactionId` 保存收到的 `interaction-request`；`submitHumanResponse` 交给通信观察者的副本按设计文档 6.6 遮蔽；找不到请求时副本的 `responseData` 整体为 `******`。
  - 重新订阅后收到位置不大于已确认 cursor 的 `interaction-request` 照常处理，cursor 不后退，按 `interactionId` 去重，用量统计不重复计入。
  - `ChatHttpClient.fetchInputCapabilities({ type, id, agentflowRevision?, projectId? })`：缓存键为服务端地址、目标类型、目标 Id、响应中的 `agentflowRevision`、`projectId`；省略 revision 时不读取缓存。`getAgentflowNodeModes(conversationId, agentflowId)` 不缓存。
  - `ConversationController` 提供 `setNodeMode(...)`、`setNodePermissionMode(...)`、`submitReply(interactionId, input)`。

- [ ] **步骤 1：写失败的测试**：设计文档单元测试表中客户端 `execution-session`（补发、遮蔽两种入口）、`execution-session-manager`（补发后重建与去重；Steer 被拒绝或退回时回到输入框并带回原目标）、`chat-http-client`（缓存键；已发布 revision；`getAgentflowNodeModes` 每次请求）各行；`conversation-token-usage` 中补发的事件不重复计入。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`pnpm --filter @agw/chat-runtime test`；`pnpm --filter @agw/desktop test`（扩展 `execution-service.ts` 的提交经同一会话）。
- [ ] **步骤 5：格式化**

### 任务 41：Web 与 Desktop：多个待回答请求、questions 卡片与回复模式（6.1、6.3、6.4）

**文件：**
- 修改：`packages/chat/src/ui-web/components/message/chat.tsx`、`human-interaction-panel.tsx`、`human-interaction-questions.tsx`、`human-interaction-questions-state.ts`、`user-input.tsx`、`chat-input.tsx`、`composer-submit.ts`
- 测试：同目录的 `human-interaction-panel.test.ts`、`human-interaction-questions.test.ts`、`human-interaction-questions-state.test.ts`、`composer-submit.test.ts`、`chat-composer-lifecycle.test.ts`

- [ ] **步骤 1：写失败的测试**
  - 两个待回答请求同时显示并分别提交；`turn-finished`、清空与切换对话时清空。
  - 没有选项的问题只显示文字输入；`allowOther = false` 不显示“其他”；`secret` 使用密码输入，提交后的结果显示掩码；不满足 3.4 时提交按钮禁用。
  - 回复模式：发送按钮为“回复 {nodeName}”，输入框上方显示 `payload.message`；文字与图片组成 `responseData.input`；两个 `reply` 请求时显示目标选择，默认最早的，提交一个后切到下一个，全部提交后回到普通模式；Agent 目标与 Agentflow 目标各一例。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`pnpm --filter @agw/chat test`。
- [ ] **步骤 5：格式化**

### 任务 42：Web 与 Desktop：Steer 目标（6.5）

**文件：**
- 修改：`chat.tsx`、`chat-input-toolbar.tsx`、`user-input.tsx`、`chat-input-queue.tsx`
- 测试：`chat-input-toolbar.test.ts`、`chat-input-queue.test.ts`、`user-input.test.ts`

- [ ] **步骤 1：写失败的测试**
  - 目标列表来自 running 或 waiting 且 `steerable = true` 的实例；为空时 Steer 置灰，原因 `No running agent accepts input right now.`；能力查询 `supportsSteer = false` 而实例报告 `steerable = true` 时 Steer 可用。
  - 一个目标时显示“→ {nodeName}”；多个时显示下拉框，默认最近开始的实例，所选实例结束后回到默认值。
  - 放回的内容显示“未送达 {nodeName}（已结束）”，同一 `nodePath` 有运行中的实例时默认选中它。
  - Steering 列表显示目标实例。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`pnpm --filter @agw/chat test`。
- [ ] **步骤 5：格式化**

### 任务 43：Web 与 Desktop：节点模式、节点权限与按接收方的建议（6.7、6.8、6.9）

**文件：**
- 修改：`chat.tsx`（`nodePermissionModes` 状态；能力查询带 revision 与 `projectId`，查询键加入这两项；`getAgentflowNodeModes`）、`chat-input-toolbar.tsx`、`user-input.tsx`（按节点分组的建议）、`chat-agentflow-nodes.tsx`（节点状态旁显示 `agent-execution-status.permissionMode`）
- 测试：`chat-input-toolbar.test.ts`、`user-input-suggestions.test.ts`、`chat-agentflow-nodes.test.ts`

- [ ] **步骤 1：写失败的测试**
  - 节点模式菜单列出 `supportsMode = true` 的节点；有尚未应用的选择时标记“下次执行时生效”；切换对话后显示新对话自己的选择；`mode-status` 的 `pending` 更新显示。
  - 节点权限菜单：每个节点列出自己的 `supportedPermissionModes`，只支持一种模式的节点显示该模式与 `reason`；没有选择时显示“跟随 Turn”；选择按 `agentflowId` 与 `nodePath` 保存；切换流程后不显示另一个流程的选择；按 `agentNodes` 整理失效的选择。
  - 多个接收方时 `/` 列表与“+”菜单按节点名分组；单个接收方时与普通 Agent 相同。
  - 运行中的节点在状态旁显示它的权限模式。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`pnpm --filter @agw/chat test`。
- [ ] **步骤 5：格式化**

### 任务 44：Mobile（6.1、6.4、6.7、6.8、6.9）

**文件：**
- 修改：`packages/chat-native/src/native-workspace-provider.tsx`、`conversation-history.tsx`、`composer.tsx`
- 测试：新增 `mobile/tests/composer-reply.test.tsx`、`mobile/tests/composer-node-settings.test.tsx`；修改 `mobile/tests/composer-suggestions.test.tsx`

- [ ] **步骤 1：写失败的测试**
  - 执行期间只在有 `reply` 请求时可以提交（Agent 目标与 Agentflow 目标），可以经 `image-picker.ts` 带图片；两个请求依次回答，全部提交后回到禁用状态。
  - 多个待回答请求在 `conversation-history.tsx` 中各自显示。
  - Agentflow 目标显示“节点模式”行与节点权限菜单，规则与 Web 相同；能力查询带 revision 与 `projectId`，查询键加入这两项。
  - 建议按接收方分组。
- [ ] **步骤 2：运行测试，确认失败**
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行测试，确认通过**：`pnpm --filter @agw/mobile test`、`pnpm --filter @agw/chat-native test`。
- [ ] **步骤 5：格式化**

## 阶段九：文档与验收

### 任务 45：文档

**文件：**
- 修改：`src/server/Agw.Agents.Execution/README.md`、`src/server/Agw.Agents.Execution/HumanInteraction/README.md`、`src/server/Agw.Agents.Execution/HumanInteraction/Infrastructure/Maf/README.md`、`docs/ws-flow.md`、`src/server/Agw.Tools/README.md`、`src/server/Agw.Tools/README.zh-CN.md`

- [ ] **步骤 1：按设计文档变更清单的“文档”表写入各项**，只写最终状态；Mermaid 图用 `.scratch/agentflow-editor-preview/check-mermaid.mjs <文件>` 检查。
- [ ] **步骤 2：按 `AGENTS.md` 的语言规则检查改动的文档**，禁用的字与词只允许出现在英文与代码标识符中。

### 任务 46：一致性验收、集成测试与回归

**文件：**
- 新增：`tests/Agw.Agents.Tests/AgentflowConsistencyAcceptanceTests.cs`（设计文档“一致性验收”表，按四种位置参数化：普通 Agent、顶层节点、Concurrent 成员、嵌套 Workflow 内部节点）
- 新增：`src/clients/web/e2e/agentflow-steer-and-questions.spec.ts`
- 新增：`.scratch/agentflow-steer-plan/acceptance/`（真实进程验收脚本与记录）

- [ ] **步骤 1：一致性验收**：`AgentflowConsistencyAcceptanceTests` 覆盖设计文档“一致性验收”表的每一行与“额外场景”中可用脚本化 Agent、ACP 测试 Agent 与 `A2ATestAgentServer` 完成的项；System Agent、A2A、ACP 在每种位置运行，Claude Code、Codex、Pi 在本机环境可用时运行。
- [ ] **步骤 2：Distributed 集成测试**【Postgres】：运行 `AgentflowDurableInstanceTests` 全部用例，与设计文档“集成测试”第一条逐项核对，缺少的场景补入该类。
- [ ] **步骤 3：真实进程验收**：Codex（`request_user_input` 卡片、回答、取消、保密问题；`Agent.Extra` 关闭功能键；命名存档恢复时的 thread 分支，含配置了 thread 的 Agent）；真实 A2A 服务的 `tasks/get` 历史与状态标识、`input-required` 时的 `tasks/cancel`（设计文档待验证事项最后两条 A2A 条目）。结果写入 `.scratch/agentflow-steer-plan/acceptance/` 的记录文件并在报告中给出。
- [ ] **步骤 4：Web e2e**：`agentflow-steer-and-questions.spec.ts` 覆盖设计文档“集成测试”Web e2e 一条中的全部场景，以及 Distributed 中提问后重新载入页面再回答；运行 `dotnet build src/server/Agw.Standalone.Host` 后在 `src/clients` 下运行 `pnpm --filter @agw/web test:e2e`。
- [ ] **步骤 5：回归**：`dotnet test --project tests/Agw.Architecture.Tests`、`tests/Agw.Agents.Tests`、`tests/Agw.A2A.Tests`、`tests/Agw.Events.Tests`、`tests/Agw.Projects.Tests`、`tests/Agw.Tools.Tests`、`tests/Agw.Shared.Tests`；在 `src/clients` 下 `pnpm test:boundaries` 与 `pnpm test`；`pnpm --filter @agw/desktop test:extensions`（用户已授权直接运行）。与开始前记录的已有失败对比，新出现的失败全部修复。
