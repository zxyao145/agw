---
title: "Call an agent from a script"
description: "Query resources with an API Key, run an agent over SignalR, and read conversations and traces."
weight: 40
lastmod: 2026-12-26
translationKey: docs/examples/api-automation
---

This example uses a short Node.js script to pick an agent, send a task, and stream the reply. Use it to connect internal systems or run an agent in CI.

If the script only needs to trigger a task without waiting, publishing an event is simpler; see the last section.

## Prepare

1. Create an API Key under **Settings → Server access** in Web.
2. Install Node.js, then install the SignalR client in an empty directory:

   ```bash
   npm init -y
   npm install @microsoft/signalr
   ```

3. Set environment variables. Keep the API Key out of code and repositories:

   ```bash
   export AGW_URL=http://localhost:30816
   export AGW_TOKEN=agw_your_token
   ```

## 1. Find the Project and agent

```bash
curl -s "$AGW_URL/api/projects" -H "Authorization: Bearer $AGW_TOKEN" \
  | jq '.data[] | {id, name}'

curl -s "$AGW_URL/api/agents" -H "Authorization: Bearer $AGW_TOKEN" \
  | jq '.data[] | {id, name}'
```

Management API responses contain `code`, `title`, and `data`. A `code` of `0` means success; see [Error codes]({{< relref "/docs/reference/error-codes" >}}) for the rest.

You can check which permission modes the target supports:

```bash
curl -s "$AGW_URL/api/agents/permission-capabilities?type=0&id=<agent ID>" \
  -H "Authorization: Bearer $AGW_TOKEN"
```

## 2. Run it and receive the reply

Save this as `run-agent.mjs`:

```javascript
import { HubConnectionBuilder, HttpTransportType } from "@microsoft/signalr";
import { randomUUID } from "node:crypto";

const baseUrl = process.env.AGW_URL;
const token = process.env.AGW_TOKEN;
const [projectId, agentId, prompt] = process.argv.slice(2);
const conversationId = randomUUID();

const connection = new HubConnectionBuilder()
  .withUrl(`${baseUrl}/api/hubs/exec`, {
    accessTokenFactory: () => token,
    skipNegotiation: true,
    transport: HttpTransportType.WebSockets,
  })
  .build();

const finished = new Promise((resolve) => {
  connection.on("ReceiveMessage", (message) => {
    const control = message.additionalProperties?.type;
    if (control === "agw-turn-finished") resolve(message.additionalProperties.status);
    if (control) return;
    for (const content of message.contents ?? []) {
      if (content.type === "TextContent") process.stdout.write(content.content ?? "");
      if (content.type === "ErrorContent") console.error(content.content);
    }
  });
});

await connection.start();
await connection.invoke("DispatchCommand", {
  type: "SettingCommand",
  projectId,
  conversationId,
  permissionMode: "fullAccess",
});
await connection.invoke("SubscribeConversation", { resume: null });
await connection.invoke("DispatchCommand", {
  type: "ExecCommand",
  conversationId,
  turnId: randomUUID(),
  agentType: 0,
  agentId,
  stream: true,
  input: { contents: [{ type: "TextContent", content: prompt }] },
});

console.log(`\nTurn status: ${await finished}`);
await connection.stop();
```

Run it:

```bash
node run-agent.mjs <Project ID> <agent ID> "Explain what a working directory is in one sentence"
```

The reply streams to the terminal, followed by `Turn status: completed`.

The script performs these steps:

| Step | Description |
| --- | --- |
| `SettingCommand` | Binds the connection to a Project and conversation. The client generates `conversationId`, which is saved on the first run |
| `SubscribeConversation` | Subscribes to the conversation; execution messages arrive only after this |
| `ExecCommand` | Starts a turn. `agentType` is `0` for an agent and `1` for an Agentflow |
| `agw-turn-finished` | The turn ended with `status` `completed`, `interrupted`, or `failed` |

## 3. Continue the conversation

Run again with the same `conversationId` and a new `turnId`, and the agent continues from the earlier discussion. A conversation accepts a new turn only after the previous one ends; otherwise you get error code `4090021`.

`turnId` also makes retries safe: resending the same `turnId` after a network failure rejoins the original turn without running it twice.

## For production use

- **Reconnecting**: a lost connection does not stop execution. After reconnecting, send `SettingCommand` again and pass the last `turnId` and `cursor` to `SubscribeConversation` to receive what follows.
- **Human interaction**: unattended scripts use `fullAccess`. If an `interaction-request` message arrives, answer with `HumanResponseCommand` or stop with `InterruptCommand`.
- **Access**: an API Key reaches everything its creator owns. Create a separate key for automation and revoke it when no longer needed.
- **Split deployments**: Data Plane serves `/api/hubs/exec` and Control Plane serves the other APIs, so use the common entry address.

See the [execution protocol](https://github.com/zxyao145/agw/blob/main/docs/ws-flow.md) for all commands, message order, and recovery rules.

## Trigger a task without waiting

Publish an event and let a subscription decide which agent runs:

```bash
curl -s "$AGW_URL/api/events/publish" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "events": [{
      "id": "build-1024",
      "type": "ci.build.failed",
      "subject": "main",
      "summary": "The main branch build failed",
      "data": { "log": "https://ci.example.com/builds/1024" }
    }]
  }'
```

A request can publish up to 20 events. Events with the same `id` are processed once, and `duplicate` is `true` in the response for repeats. Types starting with `agw.` are reserved. See [Events and Notifications]({{< relref "/docs/guides/events" >}}) to set up the subscription.
