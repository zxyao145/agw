# Agent execution flow

Agw exposes the authenticated SignalR Hub at `/api/hubs/exec`. The Hub is a transport adapter over connection-scoped command handling and either the in-process or distributed execution provider. Detailed state ownership, extension rules, checkpoint storage, and distributed recovery are documented in the [Execution subsystem README](../src/server/Agw.Agents.Execution/README.md).

## Hub contract

Clients dispatch the polymorphic `AgentRunCommand` family through:

```text
DispatchCommand(AgentRunCommand)
```

The Hub exposes conversation subscription and Agentflow queries:

```text
SubscribeConversation({ resume: { turnId, cursor } | null }) -> ConversationSubscription
GetAgentflowCheckpoints(agentflowId) -> AgentflowCheckpointAvailability[]
GetAgentflowNodeStatuses(projectId, conversationId, turnId) -> AgentflowNodeStatusSnapshot | null
```

Runtime, control, and lifecycle output uses one typed callback:

```text
ReceiveMessage(AgwMessage)
```

`ExecutionHub` owns no mutable execution state. `ExecutionConnectionRegistry` maps each SignalR connection ID and authenticated user ID to an `ExecutionConnection`. Each connection owns an independent dependency-injection scope and serialized command gate; `ExecutionConnectionContext` owns settings, task, workspace, target, runtime attachment, and message sink. Background output uses `IHubContext`, never a captured Hub instance.

## Commands

Commands are registered through the typed handler and JSON-discriminator seam. The current command set is:

| Command | Purpose |
| --- | --- |
| `SettingCommand` | Binds the connection to a required, client-generated, non-empty GUID `conversationId` (official clients use UUIDv7) and sets Project, environment variables, the initial permission policy, and optional Agentflow `nodePermissionModes`. Configuring a draft conversation does not create it. The optional `extensionId` names the Desktop extension the connection represents; see [Extension requesters](#extension-requesters). |
| `ExecCommand` | Selects an Agent or Agentflow and starts a turn. `conversationId` is required and must equal the configured conversation. Distributed clients also supply a stable `turnId` and require `stream=true`. `agentflowRevision` defaults to `0`, which resolves to the published revision when the turn is accepted. A positive value selects an explicit root revision for editor runs. |
| `InterruptCommand` | Interrupts the specified turn or the current turn of the configured conversation. |
| `SetModeCommand` | Changes the mode of an Agent that supports runtime modes. An Agentflow target also carries `agentflowId` and `nodePath`. Omit `agentflowRevision` to select the published revision. |
| `SetPermissionModeCommand` | Selects the next turn's permission mode, or the permission mode for one Agentflow node when `agentflowId`, `nodePath`, and `agentId` are supplied together. A null node `permissionMode` clears that node selection. Active executions and pending interactions keep their original snapshot. |
| `HumanResponseCommand` | Supplies a typed `response` (`kind` plus `interactionId`) for tool approval, a workflow gate, or user input in the configured conversation. |
| `AnswerAsyncQuestionCommand` | Answers or cancels a [Codex asynchronous question](#codex-asynchronous-questions) in the configured conversation. |
| `SteerCommand` | Adds an input to the running turn of the configured conversation. Agentflow steering targets an execution instance with `executionId`. See [Steering a running turn](#steering-a-running-turn). |
| `ResumeCheckpointCommand` | Starts a new Agentflow branch from one exact checkpoint occurrence of the configured conversation. |

For a turn-level `SetPermissionModeCommand`, omit all node identity fields and send a defined `permissionMode`. For a node-level update, send `agentflowId`, `nodePath`, and `agentId` together; a partial node target returns `InvalidParam`. The node selection is represented in `SettingCommand.nodePermissionModes` as `{ agentflowId, nodePath, agentId, permissionMode }` entries.

`SettingCommand.Resume` and `ExecCommand.ResumeCheckpoint` are Server-only properties and are not part of the wire contract. Without a prior Setting command, the Server uses the built-in Project, no environment variables, and the default permission mode, and binds the connection to the conversation of its first `ExecCommand`; subscriptions and checkpoint operations require a configured conversation.

`conversationId` is the Project Conversation identity and the only conversation identity clients send. The Server resolves the conversation's `contextId` through the Projects facade by Project, conversation, and current user: an existing conversation keeps its saved `contextId`, and a new conversation receives a UUIDv7 `contextId` when its first turn is accepted. `contextId` remains the runtime continuity identity used by Agent sessions, provider sessions, traces, usage, and checkpoints; clients show it only as diagnostic data. Checkpoint queries on a conversation that is not saved yet return an empty list, the same result as for another user's conversation.

A conversation has at most one accepted or running turn. The acceptance transaction rejects a new turn with HubException `4090021` (`ExecutionBusy`) while one is active. Resending the same `turnId` replays that turn. After a subscriber receives `turn-finished`, it can send the next turn. The in-process provider waits for the previous turn's execution lock to be released.

Upgrade the Server and Web, Desktop, and Mobile clients together for the conversation subscription wire contract.

## Extension requesters

Desktop writes `extensionId` into every `SettingCommand` of an extension's session, including the one it sends after each reconnect; Web, Mobile, and Desktop's own sessions never send it. The value is a lowercase GUID v7 in the hyphenated 36-character form with the RFC 9562 variant; any other value, including `host`, fails with `4000001`. A connection without `extensionId`, including one that never sent a `SettingCommand`, represents the host. Changing `extensionId` is a settings change, so it fails with `4090021` while the connection's turn runs.

Each `project_conversation` row records its creator in `extension_id`: `host`, or the extension that sent the first `ExecCommand` of a draft conversation. The creator is written when that command resolves its task, whether or not the turn is accepted afterwards. A conversation is *open* while its creator is `host`, its records were never cleared (`generation` is 0), and it has no accepted turn; the first extension that resolves a task in an open conversation becomes its creator under the conversation row lock.

The host may write every conversation. An extension may write only conversations it created, open conversations, and draft conversations. Otherwise the Server refuses these operations with HubException `4030008` (`ConversationReadOnly`) before it reads a checkpoint, resolves a task, or changes any data:

- `DispatchCommand` with `ExecCommand`, `ResumeCheckpointCommand`, `InterruptCommand`, `HumanResponseCommand`, `AnswerAsyncQuestionCommand`, `SteerCommand`, `SetModeCommand`, or `SetPermissionModeCommand`.

Read-only connections can call `SubscribeConversation`, `GetAgentflowCheckpoints`, and `GetAgentflowNodeStatuses` after configuring the conversation. The conversation list and details report the creator as `extensionId`, together with `openToExtensions`.

## Permission capabilities

Query the authenticated management endpoint before offering a permission choice:

```http
GET /api/agents/permission-capabilities?type=0&id={agentId}
GET /api/agents/permission-capabilities?type=1&id={agentflowId}
GET /api/agents/permission-capabilities?type=1&id={agentflowId}&agentflowRevision={revision}
```

The endpoint returns a Bens.Results envelope. After unwrapping, `supportedPermissionModes` contains `fullAccess`, `alwaysAsk`, or `allowSameArguments`; `reason` explains a restriction when present. System Agents and Claude Code support all three. Codex and Pi support only `fullAccess`. ACP supports all three with InProcess execution and only `fullAccess` with Distributed execution. Agentflows intersect the capabilities of their Agent and nested-Agentflow targets. For `type=1`, the response's `agentNodes` lists each Agent node's `nodePath`, `nodeName`, `agentId`, `supportedPermissionModes`, `supportsNoTools`, and `reason`. Foreign/missing targets are unavailable; explicitly requesting an unsupported mode fails validation.

An Agentflow lookup defaults to the published revision. The editor's Run panel supplies a positive `agentflowRevision` to query the same root revision it will run, including a saved draft.

`GET /api/agents/input-capabilities?type=1&id={agentflowId}&agentflowRevision={revision}&projectId={projectId}` returns `agentflowRevision` and `agentNodes`. Each node entry contains `nodePath`, `nodeName`, `agentId`, `supportsMode`, nullable `defaultMode`, and `receivesTurnInput`. The Server uses the published revision and the user's default Project when the corresponding parameters are omitted.

`GET /api/agents/agentflow-node-modes?conversationId={conversationId}&agentflowId={agentflowId}` returns pending node mode choices as `{ nodePath, mode }[]`. The query is scoped to the configured Project Conversation.

`permission-status` messages report `activePermissionMode`, `nextPermissionMode`, and `permissionChangePending`. They also report `activeNodePermissionModes` and `nextNodePermissionModes`. Each entry contains `agentflowId`, `nodePath`, `agentId`, and `permissionMode`. A node selection applies to that Agent at that Agentflow path and otherwise inherits the turn mode. A change takes effect on the next turn. Existing approvals retain their original permission mode. User input and explicit HumanGate requests still need a response under Full access.

A node `mode-status` includes `nodePath` and `pending`. `pending: true` confirms that the requested mode is saved for a future execution; `pending: false` reports a mode applied to an execution instance.

## Turn lifecycle

Each active turn receives an immutable `RuntimeTurnContext` containing settings, task, target, Project/context/Agent identifiers, authenticated user ID, absolute Project workspace, and the transport-neutral message sink. Mutable connection state never enters `AsyncLocal`; only this per-turn snapshot does.

```mermaid
sequenceDiagram
    participant Client
    participant Hub as ExecutionHub
    participant Connection as ExecutionConnection
    participant Context as ExecutionConnectionContext
    participant Projects as Projects task resolution
    participant Runtime as Agent or Agentflow runtime

    Client->>Hub: DispatchCommand(SettingCommand)
    Hub->>Connection: dispatch serialized command
    Connection->>Context: apply immutable settings
    Client->>Hub: DispatchCommand(ExecCommand)
    Connection->>Context: validate conversationId and resolve execution
    Context->>Projects: create or validate conversation and task
    Projects-->>Context: persisted conversation/task snapshot
    Context->>Runtime: create or reuse runtime and start turn
    Runtime-->>Client: turn-start
    loop runtime output
        Runtime-->>Client: AgwMessage
    end
    Runtime-->>Client: turn-finished
```

Turn state is part of the `AgwMessage` protocol:

- `additionalProperties.type = "agw-turn-start"` precedes runtime output.
- `interaction-request` messages carry typed requests with `kind = tool-approval | workflow-gate | user-input` and a stable `interactionId`. `HumanResponseCommand.response` must match both fields; each variant carries its own decision or response data. `source.executionId` identifies the node execution instance when the request belongs to one.
- `additionalProperties.type = "agw-turn-finished"` carries `status = completed | interrupted | failed`.
- The start and finish messages of an Agentflow turn carry `additionalProperties.agentflowRevision`, a positive integer identifying the revision used by that turn. Agent turns omit this field.
- Durable lifecycle messages also carry `turnId`; streamed messages use a stable scope so replay and checkpoint branches merge with the correct user turn.

An `interaction-request` with `kind = "workflow-gate"` includes a `source` with `nodeId`, `nodePath`, and `nodeName`, a `choices` array of `{ choiceId, label }`, and `allowResponseText`. It may include `inputPreview`. For a gate inside a nested Workflow, `nodeId` identifies its top-level Workflow node while `nodePath` identifies the gate itself. An approved `workflow-gate` response includes the selected `choiceId` and optional `responseText`. A rejected response uses `approved: false` and stops the workflow.

Magentic plan review uses a `workflow-gate` interaction sourced from `RequestPlanReview`. The choices represent approval and revision; a revision response includes the user's text. `CheckpointMarker` requests inside nested Workflows keep the originating `nodePath` in the checkpoint marker.

An A2A Task that enters `input-required` emits a `user-input` interaction with `inputKind = "reply"`. Its payload contains the remote question message. The response uses `responseData.input` with the ordinary `AgwUserInput` shape, including text and media content.

For `inputKind = "questions"`, each payload question may include `id`, `allowOther`, and `secret`. `options` can be empty for free-text entry. `allowOther: false` restricts the answer to the listed options.

Agentflow paths use encoded path segments joined by `/`. Within a segment, `%` is encoded as `%25` and `/` as `%2F`. A block member occupies one segment formed from the block node ID and the member ID joined by a dot. Agentflow node output carries `nodeId` and `nodePath` in `additionalProperties`. `nodeId` is the top-level node ID for the current turn. `nodePath` identifies the nested node path. The `agentflow-checkpoint` message carries both `nodeId` and `nodePath`.

Agentflow execution emits `agentflow-node-status` messages between `agw-turn-start` and `agw-turn-finished`. Their `contents` array is empty. `additionalProperties` includes `nodeId` and one of `running`, `waiting`, `completed`, or `failed`, plus `interactionId` when a workflow gate or plan review changes the state. A node can report multiple `running` and `completed` events during one turn. Clients use the last status and process Durable replay in the original order after reconnecting. These messages are streamed outside conversation history.

Each Agent node activation also emits `agent-execution-status`, with `executionId`, top-level `nodeId`, encoded `nodePath`, `nodeName`, `activationIndex`, `agentId`, `status`, `steerable`, nullable `permissionMode`, and `interactionIds`. Instance status is `running`, `waiting`, `completed`, or `failed`. A waiting event lists the interaction IDs it adds. A running event after an answer lists the IDs that have been resolved. These messages are control events and are sent immediately when `stream=false`.

`GetAgentflowNodeStatuses` returns both the ordered top-level `statuses` and the latest `executions` entry for each `executionId`. Entries in `executions` have the same fields as `agent-execution-status`; terminal entries have an empty `interactionIds` array.

An Agent node keeps its own execution instance while it waits. The Workflow receives an `agw_execution_wait` request for that instance, which lets other branches continue through the current Superstep. After the instance finishes, the execution runner answers the wait request with the instance result, and the Workflow passes that result downstream.

A top-level Group Chat node sends a `running` status with `round` and `activeMemberId` when it schedules a participant. The round starts at 1 each time the node runs. `GetAgentflowNodeStatuses` includes both fields on the corresponding snapshot entry.

Agentflow Todo updates use `agentflow-todo` process messages with empty `contents`. The `started`, `updated`, and `ended` phases carry a call-specific `runId` and a `source` containing `nodeId` and `nodePath`. The `updated` phase carries the full `items` list for that call. The `reset` phase clears the active calls at a segment boundary. The sidebar displays the list of the most recently started call that is still active.

`GetAgentflowNodeStatuses` may include a `todo` snapshot with `activeRuns` in start order and a `throughSequence` watermark. Each run contains `runId`, `source`, and `items`. Apply the watermark to Todo events during replay. The Durable cursor still controls replay for the complete stream.

When `stream=false`, the in-process provider buffers ordinary output until completion but forwards human-interaction control messages immediately. The distributed provider rejects non-streaming execution because a durable buffer across multiple human-interaction segments has no defined compatibility contract.

## Codex asynchronous questions

An interactive InProcess Codex Agent can publish an assistant message with `additionalProperties.type = "async-question"`. The turn keeps running. Read `additionalProperties.asyncQuestion` for the card. Its identity is the original Agw `sourceTurnId` and the Codex item identifier `cardId`. Each item in `questions` has a `title` and optional string `options`. Preserve their order and allow free text.

Send one command through `DispatchCommand` for the whole card. Use a fresh request ID for the submission and reuse it on retry.

```json
{
  "type": "AnswerAsyncQuestionCommand",
  "conversationId": "0190c7e9-19f3-7fb5-8c16-21b70989f001",
  "sourceTurnId": "0190c7e9-19f3-7fb5-8c16-21b70989f002",
  "cardId": "call_123",
  "requestId": "0190c7e9-19f3-7fb5-8c16-21b70989f003",
  "answers": ["Show in both groups", "Save on the server"],
  "cancelled": false
}
```

Only the first valid answer or cancellation takes effect. To close a card without sending model input, set `cancelled` to `true` and omit `answers`. A running turn receives the answers via Steer. After normal completion the server starts another turn in the same conversation if it can establish that the answers were not delivered. A timeout alone is insufficient evidence to send them again.

The conversation group receives `async-question-update` messages with the full card under `additionalProperties.asyncQuestion`. Merge the state (`pending`, `sending`, `answered`, or `cancelled`) and ordered answers into the original card. A submitted input marked with `additionalProperties.asyncQuestionId` belongs to that card. Render its answers only there. On reconnect, use the original card's stored state even if the answer came in a later turn.

## Steering a running turn

`SteerCommand` carries `conversationId`, `turnId`, `steerId`, and an `input` shaped like `ExecCommand.input`. `steerId` is client-generated and becomes the `messageId` of the user message. Agentflow turns also require `executionId` to select the node execution instance; Agent turns omit it. The command returns once the Server has accepted the input; it does not mean the input reached the model.

The input is delivered after the current batch of tool calls and before the next model call of the same turn. When the model requests no more tools and the turn is about to end, waiting inputs start a new Step of the same turn. Each input ends in exactly one of two states:

- Delivered: the Server writes a user message (`messageId = steerId`, same `turnId` and `streamingScopeId` as the turn) followed by a control message with `type = "steer-delivered"` and `steerId`, `stepIndex`.
- Returned: the turn or target execution ended, failed, or was interrupted first. The Server writes `type = "steer-returned"` with `steerId` and `reason` (`turn-completed`, `turn-failed`, or `turn-interrupted`). Agentflow returns also include `executionId` and `nodePath`. Its contents are the original input. It always precedes `turn-finished` when the whole turn ends.

Repeating a `steerId` is accepted once. Failures use these HubException codes:

| Code | Name | Meaning |
| --- | --- | --- |
| `4000079` | `SteerNotSupported` | The execution target does not accept input while a turn runs. |
| `4000001` | `InvalidParam` | The supplied `executionId` is unknown to the current Agentflow turn. |
| `4090036` | `SteerNoActiveTurn` | The turn is no longer running, `turnId` differs from the active turn, or the addressed Agentflow node instance has closed. |
| `4090037` | `SteerLimitExceeded` | `Execution:Steer:MaxPendingPerTurn` (default 8) inputs are already waiting. |

Query `GET /api/agents/input-capabilities?type={0|1}&id={id}` for `supportsSteer` and `reason`. System Agents support Steer in both execution modes. Codex and Pi support it in InProcess mode. For Agentflow targets, use the active `agentflowRevision` and `projectId`. The response's `agentNodes` identifies the nodes that receive Turn input. An instance's `agent-execution-status.steerable` indicates whether it can accept Steer.

## Conversation subscription and recovery

After every successful `SettingCommand`, call `SubscribeConversation`. An empty resume replays the active turn from its first message. On reconnect, supply the session's in-memory `{ turnId, cursor }` and receive messages after that sequence. A cursor is a decimal string, or `null` to start from the beginning. The result includes `activeTurnId`, `throughSequence`, and `pendingInteractionIds`. Use the sequence and ID list to clear already-answered interactions among replayed messages. A null `activeTurnId` indicates the conversation was idle at the end of replay. When a cursor is supplied, the Server also resends each still-pending `interaction-request` for that turn, including requests at or before the cursor; clients deduplicate these by `interactionId` while keeping the cursor unchanged.

A disconnection ends the subscription. The turn continues executing or waiting for a response. A subscribed connection with write access can interrupt, respond, or steer where the engine supports it. Each Host reads each turn once for its local conversation group. InProcess reads from the turn's memory buffer. Distributed reads committed events through the PostgreSQL or Redis event stream. Discovery uses the last known history sequence and acceptance time to find new turns, including checkpoint branches that start at an earlier history sequence.

`GetAgentflowNodeStatuses(projectId, conversationId, turnId)` requires three GUIDs in both modes. The Hub returns `null` when the current user has no matching active Agentflow turn. The snapshot includes every top-level node status event in turn sequence order and the latest execution status for each known `executionId`.

```json
{
  "turnId": "0195f3a2-6b90-7c11-8d3e-5a4b3c2d1e0f",
  "agentflowId": "0194d0aa-2b3c-7d4e-9f50-61728394a5b6",
  "agentflowRevision": 3,
  "statuses": [
    { "nodeId": "input", "status": "running", "interactionId": null },
    { "nodeId": "input", "status": "completed", "interactionId": null },
    { "nodeId": "gate", "status": "waiting", "interactionId": "0195f3a4-0d1e-7f20-8a31-4b5c6d7e8f90" }
  ],
  "executions": [
    {
      "executionId": "0195f3a4-0d1e-7f20-8a31-4b5c6d7e8f91",
      "nodeId": "coding",
      "nodePath": "review-flow/review-block.coding",
      "nodeName": "Coding",
      "activationIndex": 0,
      "agentId": "0195f3a2-6b90-7c11-8d3e-5a4b3c2d1e11",
      "status": "waiting",
      "steerable": true,
      "permissionMode": "alwaysAsk",
      "interactionIds": ["0195f3a4-0d1e-7f20-8a31-4b5c6d7e8f90"]
    }
  ]
}
```

Request the snapshot before subscribing with a non-null cursor. A full replay rebuilds node status from the turn's events.

Distributed execution is at-least-once, not exactly-once. A Tool with external side effects must use `turnId`, request identity, or a business idempotency key. There is no separate active-execution REST lifecycle; start, subscribe, interrupt, human response, and checkpoint resume remain Hub operations.

## Agentflow checkpoint branches

Checkpoint markers emit visible `agentflow-checkpoint` messages with `nodeId` and encoded `nodePath`, and persist occurrence metadata for nested Workflow markers. `GetAgentflowCheckpoints` reports whether each occurrence is still resumable. A checkpoint is available when its runtime version is current, its source Turn has a revision snapshot, and the pinned definitions and referenced Agents remain available. Durable checkpoints also require the manifest to contain the same root revision and dependencies as the source Turn. `ResumeCheckpointCommand` validates the authenticated user, the configured Project and conversation (through the conversation's saved `contextId`), Agentflow ID, revisions, and snapshot. Removing history after the saved boundary and accepting the branch Turn happen in a single transaction. The branch keeps the source Turn's root and nested revisions. In-process occurrences require the original runtime to remain alive. Distributed occurrences survive reconnects and Server restarts.

## Client input queue

Web and Desktop keep an input queue in memory for each `serverId + projectId + conversationId`. The composer stays editable during execution. The queue sends the next entry after the current entry's `turnId` receives a completed `turn-finished`. Each entry keeps its `turnId` and message ID across resends, so the Server accepts it at most once.

The session applies changed settings before the next entry. A settings failure pauses the queue until the settings can be applied. Failed, interrupted, and superseded turns pause the queue. A confirmed start rejection returns the entry to the head for editing. An unknown outcome returns it locked to the head until retry. A user stop clears the queue before sending `InterruptCommand`. Reloading the page or restarting the app starts with an empty queue.
