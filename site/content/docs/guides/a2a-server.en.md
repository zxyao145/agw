---
title: "Expose agents over A2A"
description: "Let other agent systems discover and call your AGW agents, with authentication, task lifecycle, and limits."
weight: 35
lastmod: 2026-12-26
translationKey: docs/guides/a2a-server
---

A2A (Agent2Agent) is a protocol for calls between agent systems. AGW can act as an A2A server for the agents you create: a caller reads Agent Cards to learn what is available, sends a message to create a task, and receives streamed results.

To call a remote A2A agent from AGW, see [External agents]({{< relref "/docs/guides/external-agents" >}}).

## Before you start

- An agent that already works in Chat. A2A runs are unattended, so the task must not depend on human approval or answers.
- An API Key from **Settings → Server access** in Web. Every A2A address requires authentication, and a caller sees and runs only the agents owned by the key's user.
- In a split deployment, route `/a2a/*` and `/.well-known/agents.json` to Data Plane. See [Split deployment]({{< relref "/docs/operations/split" >}}).

## Addresses

`{agentName}` is the agent's **Name** (the Name (Optional) field in the create form), which is separate from the Display Name.

| Method and path | Purpose |
| --- | --- |
| `GET /.well-known/agents.json` | List all agents of the current user |
| `GET /a2a/{agentName}/.well-known/agent-card.json` | Read one agent's Agent Card |
| `POST /a2a/{agentName}` | JSON-RPC 2.0 endpoint |

The `A2A-Version` header is optional; `0.3` and `1.0` are accepted.

## Discover agents

```bash
export AGW_URL=http://localhost:30816
export AGW_TOKEN=agw_your_token

curl -s "$AGW_URL/.well-known/agents.json" \
  -H "Authorization: Bearer $AGW_TOKEN"
```

The response is an array of Agent Cards with `name`, `description`, `version`, and `capabilities`, where `capabilities.streaming` is `true`. Cards do not carry an interface address; build it from the table above. `description` is the first 200 characters of the agent's **Instructions**, so review that text before sharing access.

## Send a message

```bash
curl -s "$AGW_URL/a2a/doc-reviewer" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": "1",
    "method": "SendMessage",
    "params": {
      "message": {
        "role": "ROLE_USER",
        "messageId": "msg-1",
        "parts": [{ "text": "Is this sentence ambiguous? Changes apply immediately after saving." }]
      }
    }
  }'
```

`SendMessage` returns when the task finishes. `TASK_STATE_COMPLETED` in `result.task.status.state` means success, and `artifacts` lists the agent's replies, tool activity, and token usage in order; the last text item is usually the complete reply. Use `SendStreamingMessage` to receive progress as an SSE stream, and add `-N` when testing with `curl`.

Set `params.configuration.returnImmediately` to `true` to get the task back at once while it continues in the background, then poll it with `GetTask`.

## Supported methods

| Method | Effect |
| --- | --- |
| `SendMessage` | Send a message and wait for the result |
| `SendStreamingMessage` | Send a message and receive progress over SSE |
| `GetTask` | Read one task |
| `ListTasks` | List tasks by page; `pageSize` is 1–100 |
| `CancelTask` | Cancel a running task |
| `SubscribeToTask` | Subscribe again to an unfinished task |

Push notification methods return a not-supported error. Unknown methods return JSON-RPC error `-32601`.

## Tasks and context

- Omit `taskId` in the first message; the Server generates it. Task IDs are GUIDs.
- Reuse the same `contextId` to continue a conversation.
- A completed, failed, or canceled task accepts no further messages or subscriptions. Create a new task with the same `contextId` to continue.
- A2A tasks run in the built-in Project named `a2a`. When an agent works with files, check that Project's workspace and tools. The conversations are kept there and can be opened in Chat.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| 401 | The API Key, and whether the header survives your proxy |
| `AgentHandler not found` or `No agent handler configured` | Whether the path uses the agent's Name, and whether the key's owner owns the agent |
| The task fails | Find the run under **Overview → Trace** with Project `a2a` |
| The task fails because it needs confirmation | Remove steps that need approval or answers, or run the agent in Chat |
| Streamed content arrives all at once | Turn off response buffering for `/a2a/` in the reverse proxy |

## Implementation and references

- [A2A routes](https://github.com/zxyao145/agw/blob/main/src/server/Agw.A2A/Extensions/A2ARoutesBuilderExtensions.cs)
- [JSON-RPC methods](https://github.com/zxyao145/agw/blob/main/src/server/Agw.A2A/AgwA2AJsonRpcProcessor.cs)
- [A2A protocol](https://a2a-protocol.org/)
