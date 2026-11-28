# 按 Conversation、Session、Turn、Step 组织链路追踪 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标：** 一个 Turn 对应一个 traceId；trace 中按照 Turn、Segment、Step、Superstep、节点、工具调用组织 span，并记录模型输入输出与工具参数结果。

**架构：** 受理时创建根 span `turn`，traceparent 写入 Turn 行与 Durable manifest，并经 `TurnInput` 传给 `AgentTurnExecutor` 与 `AgentflowTurnExecutor` 创建 Segment span。每个 `ExecutionScope` 持有一个 `ExecutionTelemetry`，保存调用 span 与当前 Step span；Step、工具、Superstep、节点 span 都用显式父 context 创建。`ConversationTurnStore.FinishAsync` 写入终态后创建 `turn.finish`。

**技术栈：** ASP.NET Core / EF Core（.NET 10）、Microsoft.Extensions.AI 10.10、Microsoft Agent Framework 1.21、OpenTelemetry .NET 1.18、xUnit v3。

**设计文档：** `docs/designs/2026-11-28-Turn链路追踪.md`。每个任务以设计文档对应章节为准，本计划只写设计文档没有确定的实现决定。

## 全局约束

- 工作区中已有与本功能无关的未提交改动，不修改、不格式化它们。开始任务 1 之前运行一次 `dotnet build Agw.slnx`，记录已经存在的失败。
- 注释使用中文与英文两种语言，技术术语保持英文，不写过多注释。
- C#：只用 `DateTimeOffset` 与 `TimeProvider`；预期失败抛出 `AgwException(ErrorCodes.X)`；日志使用结构化模板；不用 `#region`；不写空 `catch`；写法遵循 `docs/human/2.csharp-coding-rules.md`。
- 失败时立即抛出，不加兜底逻辑。
- 测试使用真实实现，不使用 mock、fake 或只为通过测试的写法。模型服务使用已有的 `RecordingModelClient`、`StubChatClient` 等测试客户端，与现有测试一致。C# 测试名为 `Method_Condition_ExpectedResult`。
- 测试中收集 span 一律使用任务 3 创建的 `SpanCapture`，按照 traceId 或 `agw.turn.id` 过滤：xUnit 并行运行的其他测试也会创建同名 ActivitySource 的 span。
- 临时文件放在 `.scratch/` 下（已经列在 `.gitignore` 中），不读写 `/tmp`。
- 不用 Git 回滚代码；不用 `sed`、脚本或 heredoc 修改代码。
- 只在用户要求时提交，本计划不包含提交步骤。
- 格式化：`dotnet csharpier format <改动的 .cs 文件>`，只格式化自己改动的文件。
- 运行 `dotnet test` 时使用 `env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS`。只运行一个测试类：`dotnet test --project tests/<Project> --filter-class "*<Class>"`；只运行一个方法：`--filter-method "*<Name>"`，不要同时使用两个选项（会运行零个测试）。输出 "Zero tests ran" 时，先 `dotnet build tests/<Project>`，再运行 `dotnet tests/<Project>/bin/Debug/net10.0/<Project>.dll -method "*<Name>"`。
- 修改实体、模块边界或持久化访问的任务结束时运行 `env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test tests/Agw.Architecture.Tests`。
- EF migration 只在用户确认后生成（任务 2 第 6 步）。
- 手动启动 Host 时传入 `--environment=Production`、空闲端口（避开 3000、3001、3101、30816、30817）与 `.scratch` 下的 `--AgwDataDir`、`--AgwLogDir`，并移除继承的 `ASPNETCORE_ENVIRONMENT`、`ASPNETCORE_URLS`。
- 固定值：
  - ActivitySource：`Agw.Execution`、`Agw.GenAI`；节点 span 沿用 `Agw.Agentflow.Execution.Persistence`。
  - span 名称：`turn`、`turn.finish`、`invoke_agent {name}`、`invoke_workflow {name}`、`step {n}`、`superstep {n}`、`execute_tool {name}`、`agentflow.node {nodeId}`。chat span 由 MEAI 命名为 `chat {model}`。
  - 配置：节 `OpenTelemetry`，键 `CaptureMessageContent`，`AgwTelemetryOptions.CaptureMessageContent` 默认值 `true`。
  - 列 `project_conversation_turn.trace_parent`，最大长度 55；实体属性 `ProjectConversationTurn.TraceParent`；manifest 属性 `DurableExecutionManifest.TraceParent`；`TurnInput.TraceParent`、`TurnInput.SegmentIndex`。
  - 属性名与取值全部来自设计文档第 2 节；`agw.segment.outcome` 取 `completed`、`waiting_for_human`、`failed`、`cancelled`；`agw.turn.status` 取 `completed`、`failed`、`interrupted`；`agw.tool.outcome` 取 `no_result`；`agw.session.history_scope` 顶层取 `conversation`。
  - 事件名：`agw.human_interaction.requested`、`agw.human_interaction.answered`、`agw.steer.delivered`、`agw.steer.returned`；交互类型取值 `tool-approval`、`workflow-gate`、`user-input`（与 `InteractionRequest` 的 JSON 类型名相同）。

## Review Focus

1. 没有导出配置：调用 span 为空时不创建任何 Step、工具或 Superstep span，Turn 正常完成。任务 6 测试 `AsAgwAgent_NoInvocationSpan_RunsWithoutStepSpans`。
2. 用户在工具执行期间中断 Turn：未结束的 Step span 与工具 span 都结束，Segment 为 `cancelled`。任务 5 测试 `RunAsync_Cancelled_SegmentOutcomeCancelled`，任务 6 测试 `AsAgwAgent_RunCancelledDuringTool_EndsStepAndToolSpans`。
3. 并行节点同时进入同一个 Superstep：只创建一个 Superstep span，两个节点 span 都是它的子 span。任务 10 测试 `RunAsync_ParallelNodes_ShareSuperstepSpan`。
4. 带图片或文件附件的输入：内容属性只写入名称与媒体类型，不写入字节。任务 4 测试 `Serialize_UserInputWithDataContent_WritesNameAndMediaTypeOnly`。
5. 同一个 turnId 重发：不导出第二个根 span，Turn 行的 `trace_parent` 不变。任务 4 测试 `AcceptAsync_SameTurnIdResent_KeepsTraceParentAndExportsNoSecondRoot`。

---

### 任务 1：遥测常量、traceparent 转换与配置

**文件：**
- 新增：`src/server/Agw.Shared/Diagnostics/AgwTelemetry.cs`
- 新增：`src/server/Agw.Shared/Diagnostics/AgwTelemetryOptions.cs`
- 修改：`src/server/Agw.Agents.Execution/DependencyInjection.cs`（`AddAgentExecution`）
- 修改：`src/server/Agw.Host/appsettings.json`、`src/server/Agw.Host/appsettings.Development.json`（`OpenTelemetry` 节增加 `"CaptureMessageContent": true`）
- 测试：新增 `tests/Agw.Shared.Tests/AgwTelemetryTests.cs`；修改 `tests/Agw.Agents.Tests/ExecutionRuntimeConfigurationTests.cs`

**接口：**
- 产出：
  - `public static class AgwTelemetry`：常量 `ExecutionSourceName = "Agw.Execution"`、`GenAISourceName = "Agw.GenAI"`、`TurnSpanName = "turn"`、`TurnFinishSpanName = "turn.finish"`；嵌套类 `Attributes`（设计文档第 2 节的全部属性名）与 `Events`（四个事件名）。
  - `public static string? AgwTelemetry.FormatTraceParent(Activity? activity)`：`activity` 为空时返回 null，否则返回 W3C 格式的 `activity.Id`。
  - `public static ActivityContext? AgwTelemetry.ParseTraceParent(string? traceParent)`：null 返回 null；用 `ActivityContext.TryParse(traceParent, null, isRemote: true, out var context)` 解析，失败时抛出 `AgwException(ErrorCodes.AgentExecutionFailed, "Invalid traceparent.")`。
  - `public sealed class AgwTelemetryOptions`：`SectionName = "OpenTelemetry"`，`public bool CaptureMessageContent { get; set; } = true;`。
  - `AddAgentExecution` 注册 `IOptions<AgwTelemetryOptions>`，按照同一方法中 `ExecutionRuntimeOptions` 的写法读取配置节，缺少时使用 `new AgwTelemetryOptions()`。

- [ ] **步骤 1：写失败的测试**
  - `AgwTelemetryTests.FormatTraceParent_RecordedActivity_ReturnsW3CTraceParent`：用 `ActivityIdFormat.W3C` 启动一个 Activity，`ActivityTraceFlags.Recorded`；结果等于 `$"00-{activity.TraceId}-{activity.SpanId}-01"`。
  - `AgwTelemetryTests.ParseTraceParent_FormattedValue_ReturnsRemoteContext`：解析上一条的结果，`TraceId`、`SpanId` 相同，`IsRemote` 为 true。
  - `AgwTelemetryTests.ParseTraceParent_Null_ReturnsNull`。
  - `AgwTelemetryTests.ParseTraceParent_InvalidValue_ThrowsAgentExecutionFailed`：输入 `"not-a-traceparent"`，`AgwException.Code` 等于 `ErrorCodes.AgentExecutionFailed.Code`。
  - `ExecutionRuntimeConfigurationTests.AddAgentExecution_CaptureMessageContentFalse_BindsTelemetryOptions`：配置 `OpenTelemetry:CaptureMessageContent = false`，解析 `IOptions<AgwTelemetryOptions>`，值为 false。
  - `ExecutionRuntimeConfigurationTests.AddAgentExecution_NoTelemetrySection_CaptureMessageContentTrue`。

- [ ] **步骤 2：运行测试，确认失败**

运行：`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test --project tests/Agw.Shared.Tests --filter-class "*AgwTelemetryTests"`
预期：编译失败，`AgwTelemetry` 不存在。

- [ ] **步骤 3：实现上面的接口**

- [ ] **步骤 4：运行测试，确认通过**

运行：`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test --project tests/Agw.Shared.Tests --filter-class "*AgwTelemetryTests"`，以及 `tests/Agw.Agents.Tests` 的 `--filter-class "*ExecutionRuntimeConfigurationTests"`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 2：Turn 行保存 trace_parent

**文件：**
- 修改：`src/server/Agw.Data/Entities/Projects/ProjectConversationTurn.cs`、`ProjectConversationTurnConfiguration.cs`
- 修改：`src/server/Agw.Projects.Contracts/History/IConversationTurnStore.cs`（`AcceptConversationTurnRequest`）
- 修改：`src/server/Agw.Projects/Domain/Behaviors/ProjectConversationTurnBehavior.cs:19`（`Accept`）
- 修改：`src/server/Agw.Projects/Infrastructure/ConversationTurnStore.cs:103`
- 新增：`Agw.Migrations.Sqlite`、`Agw.Migrations.Postgres` 各一个迁移（第 6 步）
- 测试：修改 `tests/Agw.Projects.Tests/ProjectConversationTurnBehaviorTests.cs`、`tests/Agw.Projects.Tests/ConversationTurnStoreTests.cs`

**接口：**
- 产出：
  - `ProjectConversationTurn.TraceParent`：`string?`，列 `trace_parent`，`HasMaxLength(55)`。
  - `AcceptConversationTurnRequest.TraceParent`：`string?`，`init`。
  - `ProjectConversationTurnBehavior.Accept(long firstSequence, DateTimeOffset startedAt, string? traceParent)`。

- [ ] **步骤 1：写失败的测试**
  - `ProjectConversationTurnBehaviorTests.Accept_TraceParent_StoresTraceParent`：`Accept(3, now, "00-…-01")` 之后 `turn.TraceParent` 等于传入值。
  - `ConversationTurnStoreTests.AcceptAsync_TraceParent_PersistsColumn`：受理时传入 traceparent，用新的 DbContext `AsNoTracking` 读取 Turn 行，`TraceParent` 等于传入值。
  - `ConversationTurnStoreTests.AcceptAsync_SameTurnIdResent_KeepsFirstTraceParent`：同一 turnId 先后以两个不同的 traceparent 受理，第二次 `Created` 为 false，行中的值等于第一次的值。

- [ ] **步骤 2：运行测试，确认失败**

运行：`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test --project tests/Agw.Projects.Tests --filter-class "*ConversationTurnStoreTests"`
预期：编译失败，`TraceParent` 不存在。

- [ ] **步骤 3：实现上面的接口**

`ConversationTurnStore.AcceptAsync` 把 `request.TraceParent` 传给 `Accept`。

- [ ] **步骤 4：运行测试，确认通过**

运行：`tests/Agw.Projects.Tests` 的 `*ProjectConversationTurnBehaviorTests` 与 `*ConversationTurnStoreTests`，以及 `dotnet test tests/Agw.Architecture.Tests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

- [ ] **步骤 6：请用户确认后生成迁移**

迁移名 `AddProjectConversationTurnTraceParent`，命令见 `docs/1.Development.md`（`--provider sqlite` 与 `--provider postgres` 各一次）。生成后检查两个迁移都只增加 `trace_parent` 一列，然后重新运行第 4 步。

---

### 任务 3：turn.finish span 与 SpanCapture

**文件：**
- 新增：`tests/SpanCapture.cs`；修改 `tests/Agw.Agents.Tests/Agw.Agents.Tests.csproj`、`tests/Agw.Projects.Tests/Agw.Projects.Tests.csproj`（`<Compile Include="../SpanCapture.cs" Link="SpanCapture.cs" />`）
- 新增：`src/server/Agw.Projects/Infrastructure/ConversationTurnActivities.cs`
- 修改：`src/server/Agw.Projects/Infrastructure/ConversationTurnStore.cs`（`FinishAsync`）
- 测试：修改 `tests/Agw.Projects.Tests/ConversationTurnStoreTests.cs`

**接口：**
- 产出：
  - `namespace Agw.Testing; public sealed class SpanCapture : IDisposable`：
    - `public SpanCapture(Func<Activity, bool> filter)`：监听 `Agw.Execution`、`Agw.GenAI`、`Agw.Agentflow.Execution.Persistence`、`Agw.Tests`，采样结果为 `AllDataAndRecorded`，`ActivityStopped` 时按照 filter 收集。
    - `public static SpanCapture ForTrace(ActivityTraceId traceId)`；`public static SpanCapture ForTurn(Guid turnId)`（按照 `agw.turn.id` 过滤，只收集带这个属性的 span）。
    - `public IReadOnlyList<Activity> Spans { get; }`（线程安全的快照）。
    - `public static Activity StartTestRoot()`：用 ActivitySource `Agw.Tests` 启动 W3C 格式的根 Activity，调用方负责 `Stop()`。
  - `internal static class ConversationTurnActivities`：`private static readonly ActivitySource Source = new(AgwTelemetry.ExecutionSourceName);`，`public static void RecordFinished(ProjectConversationTurn turn)`。

- [ ] **步骤 1：写失败的测试**
  - `ConversationTurnStoreTests.FinishAsync_TraceParentPresent_CreatesOneFinishSpanUnderRoot`：`using var root = SpanCapture.StartTestRoot(); using var capture = SpanCapture.ForTrace(root.TraceId);` 以 `AgwTelemetry.FormatTraceParent(root)` 受理；以 `Failed`、stepCount 2、errorCode `ErrorCodes.AgentExecutionFailed.Code` 调用两次 `FinishAsync`。`capture.Spans` 中只有一个 `turn.finish`，`ParentSpanId == root.SpanId`，`agw.turn.id` 为 turnId 字符串，`agw.turn.status` 为 `failed`，`agw.turn.step_count` 为 2，`Status == ActivityStatusCode.Error`，`error.type` 为错误码。
  - `ConversationTurnStoreTests.FinishAsync_TraceParentEmpty_CreatesNoSpan`：`SpanCapture.ForTurn(turnId)` 收集不到任何 span。

- [ ] **步骤 2：运行测试，确认失败**

运行：`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test --project tests/Agw.Projects.Tests --filter-class "*ConversationTurnStoreTests"`
预期：编译失败，`SpanCapture` 不存在；加入文件后断言失败，没有 `turn.finish`。

- [ ] **步骤 3：实现**

`FinishAsync` 在 `SaveChangesAsync` 完成后调用 `RecordFinished`。`RecordFinished` 在 `TraceParent` 为空时直接返回；否则以 `AgwTelemetry.ParseTraceParent` 的结果为父 context 启动并立即结束 span，状态值使用 `ProjectConversationTurnStatus` 名称的小写形式。

- [ ] **步骤 4：运行测试，确认通过**

运行：同第 2 步，以及 `dotnet test tests/Agw.Architecture.Tests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 4：受理时创建根 span 并传递 traceparent

**文件：**
- 新增：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionActivities.cs`
- 新增：`src/server/Agw.Agents.Execution/Diagnostics/GenAIMessageSerializer.cs`
- 修改：`src/server/Agw.Agents.Execution/Turns/TurnAcceptanceService.cs`（构造函数、`AcceptResolvedAsync`、`CreateAcceptanceWrite`、`CreateExecutionRequest`、`ResolvedTurnAcceptance`）
- 修改：`src/server/Agw.Agents.Execution/Runtimes/Contracts/ExecutionRequest.cs`
- 修改：`src/server/Agw.Agents/Application/Persistence/DurableExecutionManifest.cs`
- 修改：`src/server/Agw.Agents.Execution/Persistence/Durable/DurableExecutionStore.cs`（`CreateManifestJson`）
- 修改：`src/server/Agw.Agents.Execution/Turns/TurnInput.cs`
- 修改：`src/server/Agw.Agents.Execution/Runtimes/InProcess/InProcessExecutionCoordinator.cs`（`ExecuteAgentTurnAsync`、`CreateAgentflowInput`）
- 修改：`src/server/Agw.Agents.Execution/Runtimes/Durable/DurableExecutionCoordinator.cs:1205`（`CreateTurnInput`）
- 测试：修改 `tests/Agw.Agents.Tests/TurnAcceptanceTests.cs`；新增 `tests/Agw.Agents.Tests/GenAIMessageSerializerTests.cs`；直接构造 `TurnAcceptanceService` 的测试传入 `Options.Create(new AgwTelemetryOptions())`

**接口：**
- 消费：任务 1 的 `AgwTelemetry`、`AgwTelemetryOptions`；任务 2 的 `AcceptConversationTurnRequest.TraceParent`。
- 产出：
  - `internal static class ExecutionActivities`：`public static readonly ActivitySource Source = new(AgwTelemetry.ExecutionSourceName);`，`public static Activity? StartTurnRoot(AgentExecutionTask task, Guid turnId, ExecutionTarget target, Guid? inputMessageId, ExecutionProvider provider)`。
  - `internal static class GenAIMessageSerializer`：`public static string Serialize(IEnumerable<ChatMessage> messages)`、`public static string Serialize(AgwUserInput input)`。格式见设计文档第 12 节；其他内容类型写成 `{"type": "<CLR 类型名>"}`。
  - `ExecutionRequest.TraceParent`、`DurableExecutionManifest.TraceParent`、`TurnInput.TraceParent`：`string?`，`init`；`TurnInput.SegmentIndex`：`int`，`init`。

- [ ] **步骤 1：写失败的测试**
  - `GenAIMessageSerializerTests.Serialize_TextToolCallAndResult_WritesGenAIParts`：一条 user 文本、一条 assistant 的 `FunctionCallContent("call-1", "lookup", {"id": 1})`、一条 tool 的 `FunctionResultContent("call-1", "found")`；解析 JSON，依次为 `text`、`tool_call`（`id`、`name`、`arguments.id == 1`）、`tool_call_response`（`id`、`response == "found"`）。
  - `GenAIMessageSerializerTests.Serialize_UserInputWithDataContent_WritesNameAndMediaTypeOnly`：`AgwUserInput` 含文本与 `AgwDataContent`（名称 `a.png`、`image/png`）；文件部分只有 `type`、`name`、`media_type`，JSON 文本不包含数据的 base64。
  - `TurnAcceptanceTests.AcceptAsync_NewTurn_CreatesRootSpanAndSavesTraceParent`：`SpanCapture.ForTurn(turnId)`；受理后只有一个 `turn` span，`ParentSpanId` 为默认值，`agw.turn.target.type` 为 `agent`，`gen_ai.input.messages` 包含 `hello`；Turn 行的 `trace_parent` 等于 `AgwTelemetry.FormatTraceParent(span)`。
  - `TurnAcceptanceTests.AcceptAsync_CallerActivityPresent_RootSpanStartsNewTraceWithLink`：受理前启动 `SpanCapture.StartTestRoot()`；根 span 的 `TraceId` 与它不同，`Links` 中有一项的 `Context.SpanId` 等于它的 `SpanId`；受理返回后 `Activity.Current` 仍是这个测试根。
  - `TurnAcceptanceTests.AcceptAsync_SameTurnIdResent_KeepsTraceParentAndExportsNoSecondRoot`：同一 turnId 受理两次；`capture.Spans` 中只有一个 `turn`；Turn 行的值等于这个 span 的 traceparent。
  - `TurnAcceptanceTests.AcceptAsync_Durable_ManifestCarriesTraceParent`：按照 `AcceptAsync_Durable_CommitsRecordWithStartEvent` 的方式受理，读出 manifest，`TraceParent` 等于 Turn 行的值。

- [ ] **步骤 2：运行测试，确认失败**

运行：`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test --project tests/Agw.Agents.Tests --filter-class "*TurnAcceptanceTests"`
预期：编译失败。

- [ ] **步骤 3：实现**
  - `TurnAcceptanceService` 构造函数增加 `IOptions<AgwTelemetryOptions> telemetryOptions`。
  - `AcceptResolvedAsync`：记下 `Activity.Current`，设为 null，调用 `StartTurnRoot`（调用方 span 存在时加入 `ActivityLink`），`CaptureMessageContent` 为 true 时写入 `gen_ai.input.messages`。受理写入与执行请求都携带 `AgwTelemetry.FormatTraceParent(root)`（经 `ResolvedTurnAcceptance.TraceParent` 传递）。`result.Created` 为 true 时 `root.Stop()`，为 false 时不调用 `Stop()`；`finally` 中把 `Activity.Current` 恢复为调用方 span。
  - `ExecutionProvider`：`_durable` 不为空时为 `Distributed`，否则为 `InProcess`。
  - `CreateManifestJson` 复制 `request.TraceParent`；InProcess 创建 `TurnInput` 时写入 `request.TraceParent`；`CreateTurnInput` 写入 `manifest.TraceParent` 与 `input.SegmentIndex`。

- [ ] **步骤 4：运行测试，确认通过**

运行：`tests/Agw.Agents.Tests` 的 `*TurnAcceptanceTests`、`*GenAIMessageSerializerTests`、`*TurnAcceptanceWriterSnapshotTests`、`*DurableExecutionCoordinatorStartTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 5：ExecutionTelemetry 与 Segment span

**文件：**
- 新增：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionTelemetry.cs`
- 修改：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionActivities.cs`
- 修改：`src/server/Agw.Agents.Execution/Context/ExecutionScope.cs`（`Telemetry`、`CreateChild`、`Push`、`PushScope`）
- 修改：`src/server/Agw.Agents.Execution/Agents/Turns/AgentTurnExecutor.cs`
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Turns/AgentflowTurnExecutor.cs`（构造函数、`RunAsync`）
- 测试：修改 `tests/Agw.Agents.Tests/AgentTurnExecutorTests.cs`、`tests/Agw.Agents.Tests/ExecutionScopeTests.cs`；新增 `tests/Agw.Agents.Tests/AgentflowTracingTests.cs`（`public partial class AgentflowTurnExecutorTests`）；`git grep -n -E "new Agent(flow)?TurnExecutor\(" -- tests` 列出的构造调用传入 `Options.Create(new AgwTelemetryOptions())`

**接口：**
- 消费：任务 4 的 `ExecutionActivities.Source`、`GenAIMessageSerializer`、`TurnInput.TraceParent`、`TurnInput.SegmentIndex`。
- 产出：
  - `internal sealed class ExecutionTelemetry`：
    - `public ExecutionTelemetry(ExecutionTelemetry? parent)`
    - `public Activity? InvocationSpan { get; }`
    - `public bool CaptureMessageContent { get; }`：自己开始调用后取自己的值，否则取上级的值，没有上级时为 false。
    - `public void BeginInvocation(Activity? span, bool captureMessageContent)`：每个作用域只调用一次，重复调用抛出 `AgwException(ErrorCodes.AgentExecutionFailed)`。
    - `public void RecordInvocationInput(string serializedMessages)`、`public void RecordInvocationOutput(string serializedMessages)`：`CaptureMessageContent` 为 false 时不写入。
    - `public void EndInvocation(string outcome, Exception? failure)`：先结束仍在运行的子 span（任务 6、7、10 增加），再写入 `agw.segment.outcome` 并结束调用 span。
  - `ExecutionScope.Telemetry`：`ExecutionTelemetry`；`CreateChild` 以 `new ExecutionTelemetry(Telemetry)` 创建子作用域的实例。
  - `ExecutionScope.Push()`：`Telemetry.InvocationSpan` 不为空时设为 `Activity.Current`，`PushScope.Dispose` 恢复之前的值。
  - `ExecutionActivities.StartSegment(ExecutionScope scope, ActivityContext? parent, string operationName, string? targetName, int segmentIndex)`：`operationName` 取 `invoke_agent` 或 `invoke_workflow`；属性来自 `scope.Context`。
  - `internal static IAsyncEnumerable<AgwMessage> ExecutionTelemetry.RunSegment(ExecutionScope scope, IAsyncEnumerable<AgwMessage> source)`：Segment span 由调用方启动并绑定为调用 span；枚举结束时按照 `scope.Outcome` 映射 `completed` 或 `waiting_for_human`；`OperationCanceledException` 为 `cancelled`；其他异常为 `failed` 并重新抛出；`CaptureMessageContent` 为 true 时把 assistant 的 `AgwTextContent` 合成一条输出消息写入 `gen_ai.output.messages`。
  - `AgentTurnExecutor` 与 `AgentflowTurnExecutor` 构造函数增加 `IOptions<AgwTelemetryOptions> telemetryOptions`（`AgentflowTurnExecutor` 放在可选参数 `historyStore` 之前）。

- [ ] **步骤 1：写失败的测试**
  - `ExecutionScopeTests.Push_InvocationBegun_SetsActivityCurrentAndRestores`：作用域开始调用后，`Push()` 内 `Activity.Current` 是调用 span，释放后恢复为原值。
  - `ExecutionScopeTests.CreateNodeScope_ParentCapturesContent_ChildInherits`：父作用域以 `captureMessageContent: true` 开始调用，子作用域的 `CaptureMessageContent` 为 true，`InvocationSpan` 为 null。
  - `AgentTurnExecutorTests.RunAsync_TraceParent_SegmentSpanUnderRootWithAttributes`：使用本文件已有的 `CreateAgent(new StubChatClient())`；`TurnInput.TraceParent` 取测试根；`invoke_agent {agent.Name}` 的父 span 为测试根，`gen_ai.operation.name` 为 `invoke_agent`，`gen_ai.conversation.id`、`agw.turn.id`、`agw.turn.segment.index` 为 0，`agw.session.history_scope` 为 `conversation`，`agw.segment.outcome` 为 `completed`，`gen_ai.input.messages` 包含用户文本。
  - `AgentTurnExecutorTests.RunAsync_AgentThrows_SegmentOutcomeFailed`：模型客户端抛出异常；`agw.segment.outcome` 为 `failed`，`Status` 为 Error，`error.type` 为异常类型全名。
  - `AgentTurnExecutorTests.RunAsync_Cancelled_SegmentOutcomeCancelled`：枚举期间取消令牌；`agw.segment.outcome` 为 `cancelled`。
  - `AgentflowTurnExecutorTests.ExecuteDurableSegmentAsync_TwoSegments_ShareTraceAndRootParent`（`AgentflowTracingTests.cs`）：按照 `ExecuteDurableSegmentAsync_CheckpointAndHumanGate_ResumesWithoutReplayingPreviousNodes` 的步骤，manifest 以 `with { TraceParent = … }` 设为测试根。两个 `invoke_workflow` span 的 `DisplayName` 为 `invoke_workflow {fixture.Flow.Name}`，父 span 都是测试根，`agw.turn.segment.index` 为 0 与 1，`agw.segment.outcome` 为 `waiting_for_human` 与 `completed`。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*ExecutionScopeTests`、`*AgentTurnExecutorTests`。
预期：编译失败，`ExecutionTelemetry` 不存在。

- [ ] **步骤 3：实现**
  - `AgentTurnExecutor.RunAsync`：`StartSegment(scope, AgwTelemetry.ParseTraceParent(input.TraceParent), "invoke_agent", runtime.Agent.Name, input.SegmentIndex)`，`scope.Telemetry.BeginInvocation(span, options.CaptureMessageContent)`，`EngineKind` 为 `Maf` 时写入 `agw.session.history_scope = conversation`，返回 `scope.RunStreaming(ExecutionTelemetry.RunSegment(scope, <原来的 TurnHistory.RunAsync(...)>))`。`RunWithHistoryAsync` 得到 `requestMessages` 后调用 `RecordInvocationInput(GenAIMessageSerializer.Serialize(requestMessages))`。
  - `AgentflowTurnExecutor.RunAsync`：以 `invoke_workflow`、`targetName: null` 启动；`PrepareTurnAsync` 之后把 `DisplayName` 改为 `invoke_workflow {resources.Agentflow.Name}`，写入 `gen_ai.agent.name`、`agw.agentflow.id`、`agw.agentflow.revision`；`input.Resume == null` 时以 `Serialize(input.UserInput)` 写入输入。

- [ ] **步骤 4：运行测试，确认通过**

运行：第 2 步的测试类，以及 `*AgentflowTurnExecutorTests`、`*InProcessExecutionCoordinatorTests`、`*DurableExecutionCoordinatorStartTests`、`*SteerDeliveryTests`、`*UnattendedAgentExecutionTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 6：System Agent 的 Step、chat 与工具 span

**文件：**
- 修改：`src/server/Agw.Agents.Execution/Context/ExecutionScope.cs:183`（`AdvanceStep`）
- 修改：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionTelemetry.cs`、`ExecutionActivities.cs`
- 新增：`src/server/Agw.Agents.Execution/Agents/Middleware/Telemetry/StepActivityChatClient.cs`
- 新增：`src/server/Agw.Agents.Execution/Agents/Middleware/Telemetry/FunctionInvocationTelemetryBoundaryChatClient.cs`
- 修改：`src/server/Agw.Agents.Execution/Agents/Tools/AgwAgentExtensions.Tools.cs`（`BuildChatClient`、`ConfigureToolInvocationPipeline`、`BuildAgentPipeline`）
- 修改：`src/server/Agw.Agents.Execution/Agents/Tools/ToolInvocationExceptionHandler.cs`
- 修改：`src/server/Agw.Agents.Execution/Agents/Composition/ResolvedAgentDefinition.cs:18`
- 修改：`src/server/Agw.Agents.Execution/Agents/Runtime/AgentRuntimeFactory.cs`（构造函数）、`AgentRuntimeFactory.CreateDefinitionAgents.cs:166`
- 修改：`src/server/Agw.Agents.Execution/Agents/History/HistoryRecordingAgent.cs`（`finally`）
- 测试：修改 `tests/Agw.Agents.Tests/AgwAgentExtensionsTests.cs`、`tests/Agw.Agents.Tests/ToolInvocationExceptionHandlerTests.cs`；`git grep -n OpenTelemetrySourceName -- tests` 列出的定义改为 `CaptureMessageContent = true`；`AgentRuntimeFactorySystemCompositionTests`、`RuntimeDefinitionRefreshTests` 中的 `new AgentRuntimeFactory(` 传入 `Options.Create(new AgwTelemetryOptions())`

**接口：**
- 消费：任务 5 的 `ExecutionTelemetry`、`ExecutionScope.Telemetry`。
- 产出：
  - `ExecutionTelemetry.OnStepAdvanced(int stepIndex)`：调用 span 为空时什么也不做；否则结束当前 Step span，启动 `step {stepIndex}`。
  - `ExecutionTelemetry.EnsureStep(int stepIndex)`：返回 `Activity?`。调用 span 为空时返回 null；`stepIndex` 为 0 时返回调用 span；当前序号的 Step span 已经结束时启动新的同序号 span 并写入 `agw.step.resumed = true`。方法加锁，供并行工具调用使用。
  - `ExecutionTelemetry.EndRun()`：结束当前 Step span（任务 7 再结束未完成的工具 span）。
  - `ExecutionActivities.StartStep(Activity invocation, int stepIndex, bool resumed)`；`ExecutionActivities.StartTool(Activity? parent, string toolName, string? callId, string? description, string? conversationId)`。
  - `ResolvedAgentDefinition`：删除 `OpenTelemetrySourceName`，新增 `public required bool CaptureMessageContent { get; init; }`。
  - `ToolInvocationExceptionHandler(ILogger<ToolInvocationExceptionHandler> logger, bool captureMessageContent)`。
  - `StepActivityChatClient : DelegatingChatClient`；`FunctionInvocationTelemetryBoundaryChatClient : DelegatingChatClient`。

- [ ] **步骤 1：写失败的测试**

除第三条与第五条以外，测试都在自己创建的作用域上以测试根为调用 span：`scope.Telemetry.BeginInvocation(root, captureMessageContent: true)`。
  - `AgwAgentExtensionsTests.AsAgwAgent_ModelCallsTool_StepSpansContainChatAndToolSpans`：`RecordingModelClient` 第一次返回 `FunctionCallContent("call-0", "lookup")`，第二次返回文本；`lookup` 返回 `"found"`。断言：`step 1` 与 `step 2` 的父 span 为测试根；`chat` span（Source 为 `Agw.GenAI`）分别是两个 Step 的子 span；`execute_tool lookup` 的父 span 为 `step 1`，`gen_ai.tool.call.id` 为 `call-0`，`gen_ai.tool.call.result` 包含 `found`；全部 span 的 traceId 与测试根相同。
  - `AgwAgentExtensionsTests.AsAgwAgent_ModelCallsTool_CreatesNoOrchestrateToolsSpan`：没有 `OperationName == "orchestrate_tools"` 的 span，`execute_tool lookup` 只有一个。
  - `AgwAgentExtensionsTests.AsAgwAgent_CaptureMessageContentFalse_SpansHaveNoContentAttributes`：定义与作用域都不记录内容；所有 span 都没有设计文档名词解释中列出的内容属性。
  - `AgwAgentExtensionsTests.AsAgwAgent_ApprovedToolAfterWait_ToolSpanUnderResumedStep`：以 `AsAgwAgent_ApprovalContinuation_WhenToolFails_KeepsFunctionResultNextToFunctionCall` 的方式让工具需要审批，在同一个作用域中先运行一次到等待，再以批准结果运行；`execute_tool` 的父 span 是第二个 `step 1`，它的 `agw.step.resumed` 为 true。
  - `AgwAgentExtensionsTests.AsAgwAgent_NoInvocationSpan_RunsWithoutStepSpans`：不调用 `BeginInvocation`；运行完成，结果文本与有调用 span 时相同，`scope.Telemetry.EnsureStep(1)` 为 null。
  - `AgwAgentExtensionsTests.AsAgwAgent_RunCancelledDuringTool_EndsStepAndToolSpans`：工具内部等待取消令牌，运行中取消；`step 1` 与 `execute_tool` 都已结束（出现在 `capture.Spans` 中）。
  - 修改 `AsAgwAgent_WithLoopEvaluator_KeepsLoopAgentOutermost` 与 `AsAgwAgent_WithoutLoopEvaluator_StillEnablesToolApprovalAndTelemetry`：断言改为 `Assert.Null(agent.GetService<OpenTelemetryAgent>())`，后者改名为 `AsAgwAgent_WithoutLoopEvaluator_StillEnablesToolApproval`。
  - `ToolInvocationExceptionHandlerTests.InvokeAsync_ToolThrows_ToolSpanHasErrorStatus`：`execute_tool` span 的 `Status` 为 Error，带 `agw.tool.error` 事件。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*AgwAgentExtensionsTests`。
预期：编译失败，`CaptureMessageContent` 不存在。

- [ ] **步骤 3：实现**
  - `AdvanceStep()`：`var index = Interlocked.Increment(ref _stepIndex); Telemetry.OnStepAdvanced(index); return index;`
  - `BuildChatClient`：在 `UseOpenTelemetry` 的前一个位置注册 `StepActivityChatClient`；`UseOpenTelemetry(sourceName: AgwTelemetry.GenAISourceName, configure: options => options.EnableSensitiveData = definition.CaptureMessageContent)`。
  - `ConfigureToolInvocationPipeline` 增加参数 `ResolvedAgentDefinition definition`；`UseFunctionInvocation` 之后注册 `FunctionInvocationTelemetryBoundaryChatClient`。
  - `BuildAgentPipeline`：删除 `agentBuilder.UseOpenTelemetry(...)`。
  - `StepActivityChatClient`：调用内层之前把 `Activity.Current` 设为 `scope.Telemetry.EnsureStep(scope.StepIndex)`（结果为空时不修改）。流式方法在自己的迭代器中先设置再取得内层枚举器并调用第一次 `MoveNextAsync`。
  - `FunctionInvocationTelemetryBoundaryChatClient.GetService`：`serviceType == typeof(ActivitySource)` 时返回 null，其他交给内层。
  - `ToolInvocationExceptionHandler.InvokeAsync`：`StartTool(scope?.Telemetry.EnsureStep(scope.StepIndex), …)`，父 span 为 null 时不创建；`captureMessageContent` 为 true 时以 `JsonSerializer.Serialize(context.Arguments, AIJsonUtilities.DefaultOptions)` 写入参数，成功时以同样方式写入结果。
  - `HistoryRecordingAgent` 的最外层 `finally` 调用 `ExecutionScope.Current?.Telemetry.EndRun()`。
  - `ExecutionTelemetry.EndInvocation` 先调用 `EndRun()`。

- [ ] **步骤 4：运行测试，确认通过**

运行：`tests/Agw.Agents.Tests` 的 `*AgwAgentExtensionsTests`、`*ToolInvocationExceptionHandlerTests`、`*AgwChatHistoryProviderTests`、`*HistoryRecordingAgentTests`、`*MafApprovalBatchAgentTests`、`*MafInteractionIntegrationTests`、`*BuiltInInteractionIntegrationTests`、`*AgentProviderPromptPipelineTests`、`*ModelHistoryReplayTests`、`*AgentRuntimeFactorySystemCompositionTests`、`*RuntimeDefinitionRefreshTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 7：External Agent 的 Step、工具 span 与 provider session

**文件：**
- 修改：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionTelemetry.cs`
- 修改：`src/server/Agw.Agents.Execution/Agents/History/HistoryRecordingAgent.cs`（`CreateForwardedMessagesAsync` 之后、`!_history.TracksSteps` 分支）
- 修改：`src/server/Agw.Agents.Execution/Agents/Turns/AgentTurnExecutor.cs`（Segment 开始后写入已保存的 provider session id）
- 修改：`src/server/Agw.Agents.Execution/Agents/Runtime/ExternalProviderSessionBindings.cs:122`（`CreateExternalSessionStartedCallback`）
- 修改：`src/server/Agw.Agents.Execution/Agents/Runtime/AgentRuntimeFactory.CreateAiAgent.cs:38`（`CreateAgentflowNodeAgentAsync`）
- 测试：修改 `tests/Agw.Agents.Tests/HistoryRecordingAgentTests.cs`、`tests/Agw.Agents.Tests/ProviderSessionExecutionTests.cs`

**接口：**
- 消费：任务 6 的 `OnStepAdvanced`、`EndRun`、`StartTool`。
- 产出：
  - `ExecutionTelemetry.SetNextStepInput(string serializedMessages)`：下一个 Step span 启动时写入 `gen_ai.input.messages`，写入后清除。
  - `ExecutionTelemetry.ObserveExternalUpdate(AgentResponseUpdate update)`：`FunctionCallContent` 启动工具 span（父 span 为当前 Step span，按照 `CallId` 保存）；对应的 `FunctionResultContent` 写入结果并结束；assistant 的文本、推理与工具调用累积为当前 Step 的输出，Step span 结束时写入 `gen_ai.output.messages`。
  - `EndRun()` 增加：以 `agw.tool.outcome = no_result` 结束未完成的工具 span。
  - `ExecutionTelemetry.SetProviderSession(string providerSessionId)`：写入调用 span 的 `agw.session.provider_session_id`。

- [ ] **步骤 1：写失败的测试**
  - `HistoryRecordingAgentTests.RunStreamingAsync_ExternalToolCallAndResult_CreatesExecuteToolSpanUnderStep`：历史 Provider 使用非 `Maf` 的 `EngineKind`（`tracksSteps` 为 false）；内层 Agent 依次输出 assistant 文本 `"look"`、`FunctionCallContent("call-1", "Bash")`、`FunctionResultContent("call-1", "ok")`、assistant 文本 `"done"`。断言：`step 1` 的 `gen_ai.input.messages` 包含用户输入，`gen_ai.output.messages` 包含 `look` 与 `tool_call`；`execute_tool Bash` 的父 span 为 `step 1`，`gen_ai.tool.call.result` 包含 `ok`；存在 `step 2`。
  - `HistoryRecordingAgentTests.RunStreamingAsync_ExternalToolCallWithoutResult_EndsToolSpanAsNoResult`：只有调用没有结果；`execute_tool` 已结束，`agw.tool.outcome` 为 `no_result`。
  - `ProviderSessionExecutionTests.StartAsync_CodexNewThread_SegmentSpanHasProviderSessionId`：沿用 `StartAsync_CodexThreadLifecycle_PersistsResumesAndReplacesArchivedThread` 的准备方式，`SpanCapture.ForTurn(turnId)`；第一个 Turn 的 `invoke_agent` span 的 `agw.session.provider_session_id` 等于保存的 thread id；恢复的第二个 Turn 同样带有这个值。
  - `ProviderSessionExecutionTests.CreateAgentflowNodeAgentAsync_CodexExternal_InvocationSpanHasProviderSessionId`：沿用 `CreateAgentflowNodeAgentAsync_CodexExternal_DoesNotSaveProviderSession`，在测试作用域上以测试根开始调用后运行节点 Agent；测试根带有 `agw.session.provider_session_id`，绑定仍然没有保存。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*HistoryRecordingAgentTests`。
预期：断言失败，没有 `execute_tool` span。

- [ ] **步骤 3：实现**
  - `HistoryRecordingAgent`：`!_history.TracksSteps` 时，取得 `forwarded` 之后调用 `SetNextStepInput(GenAIMessageSerializer.Serialize(forwarded))`；`AdvanceExternalStep` 之后调用 `ObserveExternalUpdate(update)`。
  - `AgentTurnExecutor`：`runtime.ProviderSession?.PersistedProviderSessionId` 不为空时调用 `SetProviderSession`。
  - 保存回调在 `state.MarkSaved(...)` 之后调用 `ExecutionScope.Current?.Telemetry.SetProviderSession(providerSessionId)`。
  - `CreateAgentflowNodeAgentAsync` 的 `CreateAiAgentRequest` 设置 `OnExternalSessionStartedAsync`，只调用 `SetProviderSession` 并返回 `ValueTask.CompletedTask`。

- [ ] **步骤 4：运行测试，确认通过**

运行：`tests/Agw.Agents.Tests` 的 `*HistoryRecordingAgentTests`、`*HistoryRecordingRegressionTests`、`*ExternalEngineHistoryTests`、`*ProviderSessionExecutionTests`、`*ProviderSessionRuntimeTests`、`*ClaudeCodeProviderSessionTrackingAgentTests`、`*ExternalSteerAgentTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 8：后台 Agent span

**文件：**
- 修改：`src/server/Agw.Agents.Execution/Context/BackgroundAgentScopeAgent.cs`
- 修改：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionActivities.cs`、`ExecutionTelemetry.cs`
- 测试：新增 `tests/Agw.Agents.Tests/BackgroundAgentTracingTests.cs`

**接口：**
- 消费：任务 5 的 `BeginInvocation`、`EndInvocation`；任务 6 的工具 span。
- 产出：
  - `ExecutionActivities.StartBackgroundAgent(ExecutionScope scope, string? agentName)`：父 span 为 `Activity.Current`，名称 `invoke_agent {agentName}`。
  - `internal static IAsyncEnumerable<AgentResponseUpdate> ExecutionTelemetry.RunAgent(ExecutionScope scope, IAsyncEnumerable<AgentResponseUpdate> source)`：枚举结束时以 `updates.ToAgentResponse().Messages` 写入输出并调用 `EndInvocation`（结局映射与 `RunSegment` 相同，没有 `scope.Outcome` 时正常结束为 `completed`）。

- [ ] **步骤 1：写失败的测试**
  - `BackgroundAgentTracingTests.RunStreamingAsync_BackgroundAgentTool_InvokeAgentUnderExecuteTool`：主 Agent（`RecordingModelClient` 第一次调用工具 `ask_helper`）的工具内部以 `BackgroundAgentScopeAgent` 运行另一个 `AsAgwAgent` 构建的 Agent。断言：`invoke_agent {helper}` 的父 span 为 `execute_tool ask_helper`；它下面有 `step 1`，`step 1` 下有 `chat`；后台 Agent 的输入、输出内容属性存在。
  - `BackgroundAgentTracingTests.RunAsync_BackgroundAgentNonStreaming_EndsInvokeAgentSpan`：非流式调用同样产生并结束 `invoke_agent {helper}`。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*BackgroundAgentTracingTests`。
预期：断言失败，没有后台 Agent span。

- [ ] **步骤 3：实现**

两个运行方法都在创建子作用域之后启动 span 并调用 `BeginInvocation(span, scope.Telemetry.CaptureMessageContent)`（子作用域继承的值），以 `Serialize(messages)` 写入输入。流式方法返回 `scope.RunStreaming(ExecutionTelemetry.RunAgent(scope, …))`；非流式方法在 `try`/`catch`/`finally` 中调用 `EndInvocation`。

- [ ] **步骤 4：运行测试，确认通过**

运行：第 2 步，以及 `*BackgroundToolPolicySupportTests`、`*BackgroundExecutionCompletionTransactionTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 9：人工交互与 Steer 事件

**文件：**
- 修改：`src/server/Agw.Agents.Execution/HumanInteraction/InProcess/InMemoryPendingInteractionSet.cs`、`src/server/Agw.Agents.Execution/HumanInteraction/Durable/DurablePendingInteractionSet.cs`（`RegisterBatchAsync`、`MarkConsumedAsync`）
- 修改：`src/server/Agw.Agents.Execution/Steering/SteerDelivery.cs`（`DeliverAsync`、`ReturnAsync`）
- 修改：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionTelemetry.cs`
- 测试：修改 `tests/Agw.Agents.Tests/PendingInteractionSetTests.cs`、`tests/Agw.Agents.Tests/SteerDeliveryTests.cs`

**接口：**
- 产出：
  - `ExecutionTelemetry.RecordInteractionsRequested(InteractionBatch batch)`：事件加在当前 Step span，没有 Step span 时加在调用 span；属性 `agw.interaction.batch_id`、`agw.interaction.ids`（`string[]`）、`agw.interaction.kinds`（`string[]`）。
  - `ExecutionTelemetry.RecordInteractionsAnswered(IReadOnlyCollection<string> interactionIds)`：事件加在调用 span。
  - `ExecutionTelemetry.RecordSteerDelivered(Guid steerId)`：事件加在当前 Step span。
  - `ExecutionTelemetry.RecordSteerReturned(Guid steerId, string turnStatus)`：事件加在调用 span，属性 `agw.steer.id`、`agw.turn.status`。

- [ ] **步骤 1：写失败的测试**
  - `PendingInteractionSetTests.RegisterBatchAsync_FirstRegistration_AddsRequestedEvent`（Theory：InMemory 与 Durable 两种实现）：作用域以测试根开始调用；登记含一条工具审批的批次；测试根有一个 `agw.human_interaction.requested`，`agw.interaction.kinds` 为 `["tool-approval"]`。
  - `PendingInteractionSetTests.RegisterBatchAsync_SameBatchAgain_AddsNoSecondEvent`。
  - `PendingInteractionSetTests.MarkConsumedAsync_AnsweredIds_AddsAnsweredEvent`。
  - `SteerDeliveryTests.DeliverAsync_EntryDelivered_StepSpanHasSteerEvent`：作用域推进到 Step 1 后送达；`step 1` 有 `agw.steer.delivered`，`agw.steer.id` 等于 steerId。
  - `SteerDeliveryTests.ReturnAsync_EntriesReturned_InvocationSpanHasReturnedEvents`。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*PendingInteractionSetTests`、`*SteerDeliveryTests`。
预期：断言失败，没有事件。

- [ ] **步骤 3：实现**

两个实现在 `RegisterBatchAsync` 返回 true 之前、`MarkConsumedAsync` 完成之后调用 `ExecutionScope.Current?.Telemetry` 的对应方法；交互类型由请求的类型映射（`ToolApprovalInteraction` → `tool-approval`，`WorkflowGateInteraction` → `workflow-gate`，`UserInputInteraction` → `user-input`）。`SteerDelivery` 在写出 `steer-delivered` 与 `steer-returned` 的位置调用。

- [ ] **步骤 4：运行测试，确认通过**

运行：第 2 步，以及 `*InProcessInteractionSessionTests`、`*DurableInteractionStateTests`、`*ExecutionCommandHandlerTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 10：Agentflow 的 Superstep 与节点

**文件：**
- 新增：`src/server/Agw.Agents.Execution/Agentflows/Observability/AgentflowSuperstepTracker.cs`
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Workflows/AgentflowWorkflowCompiler.cs:311`（删除 `.WithOpenTelemetry(...)`）
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Checkpoints/Durable/DurableAgentflowCheckpointStore.cs`（构造函数、`CreateCheckpointAsync`）
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Checkpoints/AgentflowCheckpointSupport.cs:34`（`StartCheckpointedRunAsync`）
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Turns/AgentflowTurnExecutor.cs`（`RunAsync`、`RunWorkflowAsync`、`ResolveWorkflowInteractionAsync` 中的人工审批节点 span）
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Observability/AgentflowNodeExecutionActivity.cs`
- 修改：`src/server/Agw.Agents.Execution/Agentflows/Context/AgentflowNodeScopedAgent.cs`（`PrepareTurnAsync`、`StartExecutionActivity`、节点流式输出结束处）
- 修改：`src/server/Agw.Agents.Execution/Diagnostics/ExecutionTelemetry.cs`
- 测试：修改 `tests/Agw.Agents.Tests/AgentflowTracingTests.cs`、`tests/Agw.Agents.Tests/AgentflowTraceTests.cs`

**接口：**
- 消费：任务 5 的 Segment span 与 `BeginInvocation`。
- 产出：
  - `internal sealed class AgentflowSuperstepTracker`：`public AgentflowSuperstepTracker(Activity segment, int firstIndex)`、`public int Current { get; }`、`public Activity EnsureSpan()`、`public void OnCheckpointCreated()`、`public void End()`；三个方法共用一把锁。
  - `ExecutionTelemetry.BeginInvocation(Activity? span, bool captureMessageContent, AgentflowSuperstepTracker? supersteps)` 重载；`public AgentflowSuperstepTracker? Supersteps { get; }`（沿上级链查找）。`EndInvocation` 调用 `Supersteps?.End()`（只由持有者结束）。
  - `DurableAgentflowCheckpointStore(DurableAgentflowCheckpoint? checkpoint = null, Action? onCheckpointCreated = null)`：`CreateCheckpointAsync` 保存后调用回调。
  - `StartCheckpointedRunAsync(..., Action? onCheckpointCreated, CancellationToken cancellationToken)`。
  - `AgentflowNodeExecutionActivity.StartAgent(..., ActivityContext? parent)` 与 `StartHumanGate(..., ActivityContext? parent)`；Agent 节点名称 `invoke_agent {agentName}`；`AgentflowNodeExecutionActivityScope.RecordOutput(IReadOnlyList<ChatMessage> messages, bool captureMessageContent)`。

- [ ] **步骤 1：写失败的测试**（`AgentflowTracingTests.cs`，使用 `CreateCharacterizationFixture` 与 `RuntimeCheckpointDatabase`）
  - `RunAsync_TwoSerialNodes_NodeSpansUnderSuperstepSpans`：节点 `[Agent, Agent, Output]`；`node-0`、`node-1` 的 `invoke_agent` span 的父 span 都是 `superstep {n}`，后者的父 span 是 Segment span；`node-0` 所在 Superstep 的 `agw.step.index` 小于 `node-1` 所在的；所有 Superstep span 的 `agw.step.index` 不大于 Turn 结局的 `StepCount`；节点 span 带 `agw.agentflow.node.id`。
  - `RunAsync_ParallelNodes_ShareSuperstepSpan`：按照 `RunAsync_ParallelMarkers_ShareOccurrenceAndContinueBoth` 修改边，让两个 Agent 节点都从 `node-0` 出发；两个节点 span 的父 span 是同一个 Superstep span，trace 中这个序号只有一个 Superstep span。
  - `ExecuteDurableSegmentAsync_HumanGate_GateSpanUnderSuperstep`：任务 5 的两段测试中，`agentflow.node node-2` 的父 span 是一个 Superstep span。
  - `AgentflowTraceTests` 中已有的写入 `agentflow_trace` 的测试保持通过；增加断言：节点 span 的 `OperationName` 为 `invoke_agent`。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*AgentflowTurnExecutorTests`。
预期：断言失败，没有 Superstep span。

- [ ] **步骤 3：实现**
  - `AgentflowTurnExecutor.RunAsync`：Segment span 启动后创建 `new AgentflowSuperstepTracker(span, firstIndex: 1)` 并经 `BeginInvocation` 绑定；`RunWorkflowAsync` 把 `scope.Telemetry.Supersteps!.OnCheckpointCreated` 传给 `StartCheckpointedRunAsync`。`WorkflowRunState.CompletedSupersteps` 每个 Segment 从 0 开始，所以 `firstIndex` 为 1。
  - 节点父 span：`AgentflowNodeScopedAgent.StartExecutionActivity` 中，节点作用域的上级作用域 `Context.Node` 为空时使用 `Supersteps.EnsureSpan().Context`，否则使用 `Activity.Current?.Context`；人工审批节点使用 `EnsureSpan()`。
  - `PrepareTurnAsync` 得到节点 span 后调用 `nodeScope.Telemetry.BeginInvocation(span, parentTelemetry.CaptureMessageContent)`；节点的流式输出结束时调用 `RecordOutput`。节点 `EngineKind` 为 `Maf` 时写入 `agw.session.history_scope = agentflow:{agentflowId:N}:node:{nodeId}`。
  - 节点 span 的输入内容以 `GenAIMessageSerializer.Serialize(input)` 写入，`agentflow_trace.input` 的序列化不变。

- [ ] **步骤 4：运行测试，确认通过**

运行：`tests/Agw.Agents.Tests` 的 `*AgentflowTurnExecutorTests`、`*AgentflowTraceTests`、`*AgentflowTraceAppServiceTests`、`*AgentflowNodeScopedAgentTests`、`*AgentflowNodeOrderingTests`、`*AgentflowWorkflowCompilerTests`、`*AgentflowCheckpointStoreTests`、`*AgentflowCheckpointPersistenceTests`、`*DurableExecutionStoreTests`、`*AgentflowInteractionRegressionTests`。
预期：全部通过。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 11：chat span 的 Conversation 属性、Host 注册与文档

**文件：**
- 修改：`src/server/Directory.Packages.props`（`<PackageVersion Include="OpenTelemetry" Version="1.18.0" />`）
- 修改：`src/server/Agw.Agents.Execution/Agw.Agents.Execution.csproj`（`<PackageReference Include="OpenTelemetry" />`）
- 新增：`src/server/Agw.Agents.Execution/Diagnostics/GenAIConversationActivityProcessor.cs`
- 修改：`src/server/Agw.Host/Program.cs:145-200`
- 修改：`docs/4.Deployment.md`（OpenTelemetry 一节）、`src/server/Agw.Agents.Execution/README.md`（增加链路追踪一节）
- 测试：新增 `tests/Agw.Agents.Tests/GenAIConversationActivityProcessorTests.cs`

**接口：**
- 产出：`public sealed class GenAIConversationActivityProcessor : BaseProcessor<Activity>`，构造函数 `(IAgentExecutionContextAccessor executionContext)`，重写 `OnStart`。

- [ ] **步骤 1：写失败的测试**

以 `new AgentExecutionContextAccessor()` 创建处理器；Activity 用 `new ActivitySource(AgwTelemetry.GenAISourceName)` 在 `SpanCapture` 监听下创建，再直接调用 `processor.OnStart(activity)`。
  - `OnStart_GenAISpanInExecutionScope_SetsConversationId`：在 `ExecutionTestScopes.Scope(...).Push()` 内；`gen_ai.conversation.id` 等于作用域的 `ProjectConversationId` 字符串。
  - `OnStart_OtherSource_LeavesSpanUnchanged`：Source 为 `Agw.Tests` 时没有这个属性。
  - `OnStart_ConversationIdPresent_KeepsValue`：已有值 `conv-1` 时不覆盖。

- [ ] **步骤 2：运行测试，确认失败**

运行：`tests/Agw.Agents.Tests` 的 `*GenAIConversationActivityProcessorTests`。
预期：编译失败。

- [ ] **步骤 3：实现**
  - 处理器：`activity.Source.Name == AgwTelemetry.GenAISourceName`，`activity.GetTagItem(...)` 为空，`executionContext.Current` 不为空时写入。
  - `Program.cs`：删除 `.AddSource("Microsoft.Agents.AI.Workflows")`；在 `.AddSource("Agw.*")` 之后增加 `.AddProcessor(serviceProvider => new GenAIConversationActivityProcessor(serviceProvider.GetRequiredService<IAgentExecutionContextAccessor>()))`。
  - `docs/4.Deployment.md`：`OpenTelemetry:CaptureMessageContent` 的含义与默认值；内容中可能出现的用户数据与凭据；Collector OTLP 接收端 `max_recv_msg_size_mib`；Control Plane 与 Data Plane 使用相同的 `OpenTelemetry` 配置。
  - `src/server/Agw.Agents.Execution/README.md`：链路追踪一节，写 span 结构（Mermaid 图可复制设计文档的两张）与各 span 的创建位置，链接设计文档。

- [ ] **步骤 4：运行测试并构建**

运行：第 2 步的测试；`dotnet build src/server/Agw.Standalone.Host`；`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test tests/Agw.Architecture.Tests`；`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test --project tests/Agw.Host.Tests`。
预期：全部通过，构建没有 NU1903/NU1904。

- [ ] **步骤 5：格式化改动的 .cs 文件**

---

### 任务 12：端到端验证

**文件：**
- 新增：`.scratch/turn-trace-e2e/run.sh`、`.scratch/turn-trace-e2e/check-trace.mjs`
- 新增：`src/clients/packages/chat-runtime/.tmp/trace-e2e.ts`（以同目录的 `definition-refresh-e2e.ts` 为基础，`.tmp` 已被忽略）

**接口：**
- 消费：任务 1 至任务 11 的全部 span。

- [ ] **步骤 1：写驱动脚本**
  - `trace-e2e.ts`：登录、创建 Provider（指向 `fake-openai.mjs`，端口 30919）与 System Agent，在 `default-built-in` 项目中执行一个 Agent Turn；再创建两节点 Agentflow（`nodeId = "input"`、`kind = 10` 的 Input 节点连到第一个 Agent 节点，Output 节点 `kind = 9`）并执行一个 Turn。打印两个 turnId。
  - `check-trace.mjs`：参数为 Jaeger 地址、服务名与 turnId；请求 `GET /api/traces?service=<name>&tags={"agw.turn.id":"<turnId>"}`，确认只有一个 traceID，再请求 `GET /api/traces/<traceID>`。Agent Turn 必须包含 `turn`（无父 span）、`invoke_agent`、`step 1`、`chat`、`turn.finish`，`chat` 的父 span 是 `step 1`；Agentflow Turn 必须包含 `invoke_workflow`、至少一个 `superstep`、两个节点 `invoke_agent`、节点下的 `step 1` 与 `chat`。不满足时以非零状态退出并打印缺少的项。
  - `run.sh`：
    - Jaeger 使用本机的 `/Users/ben/Downloads/jaeger-2.19.0-darwin-amd64/jaeger`（v2.19.0）。不带 `--config` 启动时使用内置的 all-in-one 配置：OTLP gRPC `127.0.0.1:4317`、OTLP HTTP `127.0.0.1:4318`、UI 与查询 API `:16686`，数据保存在内存中。查询 API 与 v1 相同：`/api/services`、`/api/traces?service=…&tags=…&lookback=1h`、`/api/traces/<traceID>`。
    - `16686` 已经有进程监听时直接使用它，脚本结束时不停止它；否则在后台启动 Jaeger，日志写入 `.scratch/turn-trace-e2e/jaeger.log`，用 `curl` 循环请求 `/api/services` 直到返回 200，脚本结束时停止这个进程。
    - 开发 Host 的 `appsettings.Development.json` 也向 `localhost:4317` 导出（服务名 `Agw`），所以 E2E Host 使用单独的服务名 `Agw.TraceE2E`，查询都带上这个服务名。
    - 启动 `fake-openai.mjs`；以 `--environment=Production --urls=http://127.0.0.1:30918 --AgwDataDir=.scratch/turn-trace-e2e/data --AgwLogDir=.scratch/turn-trace-e2e/logs --Database:Provider=sqlite --Execution:Provider=InProcess --DistributedLock:Provider=inmemory --OpenTelemetry:OtlpEndpoint=http://127.0.0.1:4317 --OpenTelemetry:ServiceName=Agw.TraceE2E` 启动 `src/server/Agw.Standalone.Host`（移除继承的 `ASPNETCORE_ENVIRONMENT`、`ASPNETCORE_URLS`）；运行驱动脚本；等待 10 秒让批量导出完成；对两个 turnId 运行 `check-trace.mjs`；最后停止 Host 与 `fake-openai.mjs`。

- [ ] **步骤 2：运行**

运行：`bash .scratch/turn-trace-e2e/run.sh`
预期：两次 `check-trace.mjs` 都以 0 退出。失败时用 Jaeger 页面 `http://127.0.0.1:16686`（服务选 `Agw.TraceE2E`）、`.scratch/turn-trace-e2e/jaeger.log` 与 `.scratch/turn-trace-e2e/logs` 定位，修复后重新运行。

- [ ] **步骤 3：运行全部后端测试**

运行：`env -u ASPNETCORE_ENVIRONMENT -u ASPNETCORE_URLS dotnet test Agw.slnx`
预期：与开始任务 1 之前记录的结果相比，没有新的失败。
