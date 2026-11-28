# Project Learning Log

## Chat scroll measurement

Virtualized row measurements can reduce `scrollTop` while the viewport remains at the bottom. Preserve follow-bottom within the bottom tolerance; only upward motion outside that tolerance pauses it. See [auto-scroll](../src/clients/packages/chat-core/src/auto-scroll.ts) and its adjacent tests.

## External Agent request persistence

Stage the original input before forwarding transient memory-enriched messages. [HistoryRecordingAgent](../src/server/Agw.Agents.Execution/Agents/History/HistoryRecordingAgent.cs) stages input and excludes forwarded copies from persistence; [AgwChatHistoryProvider](../src/server/Agw.Agents.Execution/Agents/History/AgwChatHistoryProvider.cs) manages each SDK session's recording. Projects' [ConversationHistoryStore](../src/server/Agw.Projects/Infrastructure/ConversationHistoryStore.cs) owns history persistence and buffering.

## Workflow checkpoint restore

Send the startup `TurnToken` only for a fresh run. A restored MAF checkpoint already contains pending work; another token can replay entry nodes. Verify Agent invocation counts and checkpoint occurrences, not only output counts. The shared rule is documented in the [Execution README](../src/server/Agw.Agents.Execution/README.md#agentflow-runtime-协作边界).

## xUnit v3 test filters

Run `dotnet test --project <test-project> --filter-class "<class-pattern>"` and `dotnet test --project <test-project> --filter-method "<method-pattern>"` as separate commands. Combining the class and method filters returned `Zero tests ran` with exit code 8 on the local Microsoft.Testing.Platform runner.

## Agentflow node status cleanup

Use `ExecutionSessionManager.finishAgentflowNodeRun` when an execution session needs to clear running nodes, pending interactions, and active members. The shared update path preserves completed and failed node statuses and notifies listeners when an attached session changes. See [ExecutionSessionManager](../src/clients/packages/chat-runtime/src/execution-session-manager.ts).
