# Agentflow 成员实时输出修复计划

GroupChat、Concurrent、Handoff 和 Magentic 的成员输出通过 `AsAIAgent` 进入外层工作流。`Lockstep` 在整个 `SuperStep` 完成后发布事件。切换到 Microsoft.Agents.AI 1.21.0 的 `OffThread` 事件流后，外层工作流可以在成员执行期间收到这些事件。`WorkflowAsAgent` 节点和 Block 成员使用同样的执行方式。

1. 在 `AgentflowStreamingTests` 中编译四种 Block，通过真实 Workflow 和工具调用发出文本、工具事件及 `UsageContent`。让成员等待测试收到这些事件后再结束。验证现有实现会超时，且用例能检查下游 `Output` 的启动顺序。
2. 修改 `AgentflowBlockBuildSupport.BindWorkflow` 和 `AgentflowRuntimeFactory.CreateAiWorkflow` 的 `AsAIAgent` 配置，启用 `OffThread`。沿用现有的消息映射、工具调用配对和用量结算。验证四种 Block 在成员结束前推送输出，且每条用量事件只计入一次。
3. 使用 `dotnet test --solution Agw.slnx` 验证暂停、恢复、checkpoint 和下游节点顺序。在 `src` 下运行 `pnpm --filter @agw/chat-runtime exec tsx --test src/conversation-token-usage.test.ts`，检查客户端累加和去重。对改动的 C# 文件运行 `dotnet csharpier check`。
