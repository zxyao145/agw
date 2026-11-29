# Agent execution flow

Agw exposes the authenticated SignalR Hub at `/api/hubs/exec`. The Hub is a transport adapter over connection-scoped command handling and either the in-process or distributed execution provider. Detailed state ownership, extension rules, checkpoint storage, and distributed recovery are documented in the [Execution subsystem README](../src/server/Agw.Agents.Execution/README.md).

## Hub contract

Clients dispatch the polymorphic `AgentRunCommand` family through:

```text
DispatchCommand(AgentRunCommand)
```

The Hub also exposes queries about the provider, checkpoints, and active execution:

```text
GetExecutionProvider() -> "InProcess" | "Distributed"
GetAgentflowCheckpoints(agentflowId) -> AgentflowCheckpointAvailability[]
GetAgentflowNodeStatuses(projectId, conversationId, turnId) -> AgentflowNodeStatusSnapshot | null
FindInProcessExecution(projectId, conversationId) -> originalConnectionId | null
RecoverInProcessExecution(originalConnectionId, interrupt) -> boolean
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
| `SettingCommand` | Binds the connection to a required, client-generated, non-empty GUID `conversationId` (official clients use UUIDv7) and sets Project, environment variables, and the initial permission policy. Configuring a draft conversation does not create it. The optional `extensionId` names the Desktop extension the connection represents; see [Extension requesters](#extension-requesters). |
| `ExecCommand` | Selects an Agent or Agentflow and starts a turn. `conversationId` is required and must equal the configured conversation. Distributed clients also supply a stable `turnId` and require `stream=true`. `agentflowRevision` defaults to `0`, which resolves to the published revision when the turn is accepted. A positive value selects an explicit root revision for editor runs. |
| `InterruptCommand` | Interrupts the active in-process turn or the identified durable execution. An identified execution that is not attached must belong to the configured conversation. |
| `SetModeCommand` | Changes the mode of an Agent that supports runtime modes. |
| `SetPermissionModeCommand` | Selects the next turn's permission mode. The active turn and pending interactions keep their original snapshot; an external runtime is rebuilt before the next turn when its permission version changes. |
| `HumanResponseCommand` | Supplies a typed `response` (`kind` plus `interactionId`) for Tool approval, a workflow gate, or user input; durable commands also include `turnId`, which must belong to the configured conversation. |
| `SteerCommand` | Adds an input to the running turn of the configured conversation. See [Steering a running turn](#steering-a-running-turn). |
| `SubscribeTurnCommand` | Reattaches the connection to an existing durable turn of the configured conversation and resumes output after an optional cursor. A turn of another conversation is reported as not found (`4040011`). |
| `ResumeCheckpointCommand` | Starts a new Agentflow branch from one exact checkpoint occurrence of the configured conversation. |

`SettingCommand.Resume` and `ExecCommand.ResumeCheckpoint` are Server-only properties and are not part of the wire contract. Without a prior Setting command, the Server uses the built-in Project, no environment variables, and the default permission mode, and binds the connection to the conversation of its first `ExecCommand`; subscriptions and checkpoint operations require a configured conversation.

`conversationId` is the Project Conversation identity and the only conversation identity clients send. The Server resolves the conversation's `contextId` through the Projects facade by Project, conversation, and current user: an existing conversation keeps its saved `contextId`, and a new conversation receives a UUIDv7 `contextId` when its first turn is accepted. `contextId` remains the runtime continuity identity used by Agent sessions, provider sessions, traces, usage, and checkpoints; clients show it only as diagnostic data. Checkpoint queries on a conversation that is not saved yet return an empty list, the same result as for another user's conversation.

A connection runs one turn at a time. An `ExecCommand`, or a changed `SettingCommand`, that arrives while the connection's turn is still running fails with HubException `4090021` (`ExecutionBusy`), so the client knows the command did not run. Once the client has received `turn-finished`, the connection accepts the next command: the in-process provider waits for the finishing turn to release its runtime, and the distributed attachment clears its active execution before it sends `turn-finished`.

This is a breaking wire-contract change: the required `SettingCommand.conversationId`, the `FindInProcessExecution(projectId, conversationId)` signature, and the required `ExecCommand.conversationId` mean the Server and Web, Desktop, and Mobile clients must be upgraded together. Older clients are not supported by this contract.

## Extension requesters

Desktop writes `extensionId` into every `SettingCommand` of an extension's session, including the one it sends after each reconnect; Web, Mobile, and Desktop's own sessions never send it. The value is a lowercase GUID v7 in the hyphenated 36-character form with the RFC 9562 variant; any other value, including `host`, fails with `4000001`. A connection without `extensionId`, including one that never sent a `SettingCommand`, represents the host. Changing `extensionId` is a settings change, so it fails with `4090021` while the connection's turn runs.

Each `project_conversation` row records its creator in `extension_id`: `host`, or the extension that sent the first `ExecCommand` of a draft conversation. The creator is written when that command resolves its task, whether or not the turn is accepted afterwards. A conversation is *open* while its creator is `host`, its records were never cleared (`generation` is 0), and it has no accepted turn; the first extension that resolves a task in an open conversation becomes its creator under the conversation row lock.

The host may write every conversation. An extension may write only conversations it created, open conversations, and draft conversations. Otherwise the Server refuses these operations with HubException `4030008` (`ConversationReadOnly`) before it reads a checkpoint, resolves a task, or changes any data:

- `DispatchCommand` with `ExecCommand`, `ResumeCheckpointCommand`, `InterruptCommand`, `HumanResponseCommand`, `SteerCommand`, `SetModeCommand`, or `SetPermissionModeCommand`;
- `RecoverInProcessExecution(connectionId, true)`, which is checked against the `extensionId` of the calling connection and the conversation of the target connection; a missing or foreign calling connection fails with `4000001`.

Reads stay available on a read-only conversation: `SettingCommand`, `SubscribeTurnCommand`, `GetAgentflowCheckpoints`, `GetAgentflowNodeStatuses`, `FindInProcessExecution`, and `RecoverInProcessExecution(connectionId, false)`. The conversation list and details report the creator as `extensionId`, together with `openToExtensions`.

## Permission capabilities

Query the authenticated management endpoint before offering a permission choice:

```http
GET /api/agents/permission-capabilities?type=0&id={agentId}
GET /api/agents/permission-capabilities?type=1&id={agentflowId}
GET /api/agents/permission-capabilities?type=1&id={agentflowId}&agentflowRevision={revision}
```

The endpoint returns a Bens.Results envelope. After unwrapping, `supportedPermissionModes` contains `fullAccess`, `alwaysAsk`, or `allowSameArguments`; `reason` explains a restriction when present. System Agents and Claude Code support all three. Codex and Pi support only `fullAccess`. ACP supports all three with InProcess execution and only `fullAccess` with Distributed execution. Agentflows intersect the capabilities of their Agent and nested-Agentflow targets. Foreign/missing targets are unavailable; explicitly requesting an unsupported mode fails validation.

An Agentflow lookup defaults to the published revision. The editor's Run panel supplies a positive `agentflowRevision` to query the same root revision it will run, including a saved draft.

`permission-status` messages report `activePermissionMode`, `nextPermissionMode`, and `permissionChangePending`. A change affects the next turn, including when made during a durable wait; it must not hide or auto-answer an existing approval. User input and explicit HumanGate requests still need a response under Full access.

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
- `interaction-request` messages carry typed requests with `kind = tool-approval | workflow-gate | user-input` and a stable `interactionId`. `HumanResponseCommand.response` must match both fields; each variant carries its own decision or response data.
- `additionalProperties.type = "agw-turn-finished"` carries `status = completed | interrupted | failed`.
- The start and finish messages of an Agentflow turn carry `additionalProperties.agentflowRevision`, a positive integer identifying the revision used by that turn. Agent turns omit this field.
- Durable lifecycle messages also carry `turnId`; streamed messages use a stable scope so replay and checkpoint branches merge with the correct user turn.

An `interaction-request` with `kind = "workflow-gate"` includes a `source` with `nodeId`, `nodePath`, and `nodeName`, a `choices` array of `{ choiceId, label }`, and `allowResponseText`. It may include `inputPreview`. An approved `workflow-gate` response includes the selected `choiceId` and optional `responseText`. A rejected response uses `approved: false` and stops the workflow.

Agentflow node output carries `nodeId` and `nodePath` in `additionalProperties`. `nodeId` is the top-level node ID for the current turn. `nodePath` identifies the nested node path, with `/` between Agentflow levels. The `agentflow-checkpoint` message uses `nodeId`.

Agentflow execution emits `agentflow-node-status` messages between `agw-turn-start` and `agw-turn-finished`. Their `contents` array is empty. `additionalProperties` includes `nodeId` and one of `running`, `waiting`, `completed`, or `failed`, plus `interactionId` when a human interaction changes the state. A node can report multiple `running` and `completed` events during one turn. Clients use the last status and process Durable replay in the original order after reconnecting. These messages are streamed outside conversation history.

Agentflow Todo updates use `agentflow-todo` process messages with empty `contents`. The `started`, `updated`, and `ended` phases carry a call-specific `runId` and a `source` containing `nodeId` and `nodePath`. The `updated` phase carries the full `items` list for that call. The `reset` phase clears the active calls at a segment boundary. The sidebar displays the list of the most recently started call that is still active.

`GetAgentflowNodeStatuses` may include a `todo` snapshot with `activeRuns` in start order and a `throughSequence` watermark. Each run contains `runId`, `source`, and `items`. Apply the watermark to Todo events during replay. The Durable cursor still controls replay for the complete stream.

When `stream=false`, the in-process provider buffers ordinary output until completion but forwards human-interaction control messages immediately. The distributed provider rejects non-streaming execution because a durable buffer across multiple human-interaction segments has no defined compatibility contract.

## Steering a running turn

`SteerCommand` carries `conversationId`, `turnId`, `steerId`, and an `input` shaped like `ExecCommand.input`. `steerId` is client-generated and becomes the `messageId` of the user message. The command returns once the Server has accepted the input; it does not mean the input reached the model.

The input is delivered after the current batch of tool calls and before the next model call of the same turn. When the model requests no more tools and the turn is about to end, waiting inputs start a new Step of the same turn. Each input ends in exactly one of two states:

- Delivered: the Server writes a user message (`messageId = steerId`, same `turnId` and `streamingScopeId` as the turn) followed by a control message with `type = "steer-delivered"` and `steerId`, `stepIndex`.
- Returned: the turn ended, failed, or was interrupted first. The Server writes `type = "steer-returned"` with `steerId` and `reason` (`turn-completed`, `turn-failed`, or `turn-interrupted`). Its contents are the original input. It always precedes `turn-finished`.

Repeating a `steerId` is accepted once. Failures use these HubException codes:

| Code | Name | Meaning |
| --- | --- | --- |
| `4000079` | `SteerNotSupported` | The execution target does not accept input while a turn runs. |
| `4090036` | `SteerNoActiveTurn` | The turn is not running, or `turnId` is not the active turn. |
| `4090037` | `SteerLimitExceeded` | `Execution:Steer:MaxPendingPerTurn` (default 8) inputs are already waiting. |

Support is reported by `GET /api/agents/input-capabilities?type={0|1}&id={id}`, which returns `supportsSteer` and `reason`. Currently System Agents on the InProcess provider support steering. Claude Code, Codex, Pi, Agentflows, and the Distributed provider do not.

## Provider-specific recovery

`Execution:Provider` is selected once at Server startup:

- `InProcess` keeps the runtime and Human-in-the-loop state in the current process. An idle disconnected connection is disposed. A running turn may finish and persist without a subscriber, but a turn waiting for a human response is interrupted because that response can no longer arrive through the detached connection. While the original process survives, recovery operations expose whether the original connection is still executing or releasing resources and allow the same owner to stop it. They do not replay disconnected output.
- `Distributed` stores user-owned execution state, checkpoints, pending interactions, and responses in PostgreSQL. Disconnecting only detaches the current subscription. Another connection can send `SubscribeTurnCommand` with the same authenticated user ID and replay cursor; a worker resumes runnable segments under a PostgreSQL distributed lock. Output replay uses PostgreSQL by default or Redis when configured.

After reopening an existing InProcess conversation, call `FindInProcessExecution(projectId, conversationId)` before enabling Send. The calling connection is not reported for its own turn once that turn has written `turn-finished`: its client already has the result, and a command it sends next waits on the Server until the turn releases its resources. When it returns an original connection ID, retain that ID across subsequent reconnects and poll `RecoverInProcessExecution(id, false)` until it returns `false`. To stop the work, call it with `interrupt=true` and continue checking until resource cleanup finishes; a stop refused with `4030008` leaves the turn running, so the client keeps checking as well. Foreign and missing connections both return `false` without affecting another user's work. Query failures keep recovery pending with a retry option; loading history or receiving a model diagnostic is not proof of completion. Only `turn-finished` or a successful idle result clears the active state. Recovery does not survive a Server restart.

`GetAgentflowNodeStatuses(projectId, conversationId, turnId)` takes GUIDs for the project and conversation. InProcess clients pass `null` for `turnId`. Distributed clients pass the GUID of the turn they are resubscribing to. The Hub returns `null` when the current user has no matching active Agentflow turn. The snapshot includes every node status event in turn sequence order.

```json
{
  "turnId": "0195f3a2-6b90-7c11-8d3e-5a4b3c2d1e0f",
  "agentflowId": "0194d0aa-2b3c-7d4e-9f50-61728394a5b6",
  "agentflowRevision": 3,
  "statuses": [
    { "nodeId": "input", "status": "running", "interactionId": null },
    { "nodeId": "input", "status": "completed", "interactionId": null },
    { "nodeId": "gate", "status": "waiting", "interactionId": "0195f3a4-0d1e-7f20-8a31-4b5c6d7e8f90" }
  ]
}
```

InProcess clients request the snapshot each time `RecoverInProcessExecution(id, false)` reports an active turn. Distributed clients request it for the subscribed `turnId` before sending `SubscribeTurnCommand` with a non-null cursor. A null cursor replays from the start of the turn.

Distributed execution is at-least-once, not exactly-once. A Tool with external side effects must use `turnId`, request identity, or a business idempotency key. There is no separate active-execution REST lifecycle; start, subscribe, interrupt, human response, and checkpoint resume remain Hub operations.

## Agentflow checkpoint branches

Checkpoint markers emit visible `agentflow-checkpoint` messages and persist occurrence metadata. `GetAgentflowCheckpoints` reports whether each occurrence is still resumable. A checkpoint is available when its runtime version is current, its source Turn has a revision snapshot, and the pinned definitions and referenced Agents remain available. Durable checkpoints also require the manifest to contain the same root revision and dependencies as the source Turn. `ResumeCheckpointCommand` validates the authenticated user, the configured Project and conversation (through the conversation's saved `contextId`), Agentflow ID, revisions, and snapshot before removing history after the saved boundary and starting the new branch. The branch keeps the source Turn's root and nested revisions. In-process occurrences require the original runtime to remain alive. Distributed occurrences survive reconnects and Server restarts.

## Client input queue

Web and Desktop keep one in-memory input queue per `serverId + projectId + conversationId` in `ExecutionSessionManager`. While a turn runs the composer stays editable; a submission joins the queue, and the queue sends its head only after a `turn-finished` with `status = completed` whose `turnId` equals the `turnId` the entry was sent with. Each entry keeps its `turnId` and message ID across resends, so the Server's turn idempotency accepts it at most once. Settings passed to the connection (Project, environment variables, permission mode, result-only) are recorded when they are handed over, and the queue sends nothing until the connection uses them: a change while the connection is idle is sent before the next entry, a change during a running turn is sent after that turn ends and before the next entry, and after a settings change fails the queue sends nothing with the previous settings; resuming the queue or submitting again retries the change. A failed or externally interrupted turn pauses the remaining queue; a `turn-finished` marked `superseded` still ends its entry's wait, and because the conversation has a newer turn started elsewhere, the remaining queue pauses. A confirmed start rejection (a HubException, or a durable `4040011` probe) returns the entry to the head for editing; an unknown outcome (a closed connection, or a reconnect that finds no active execution before the entry's `turn-start`) returns it locked to the head and pauses. A user stop clears the queue before sending `InterruptCommand`. The queue is not persisted; reloading the page or restarting the app discards it.
