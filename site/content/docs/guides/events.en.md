---
title: "Events and Notifications"
description: "Trigger agents from Webhooks, HTTP polling, and custom events; set conditions; and handle deliveries and notices."
weight: 75
lastmod: 2026-12-26
translationKey: docs/guides/events
---

**Events** lets AGW start work when something changes outside it: a CI build fails, an issue is opened, or data behind an API changes. It also drives the schedules of [Jobs]({{< relref "/docs/guides/jobs" >}}). **Notifications** collects notices and questions from running work and keeps every client up to date.

Open **Events** and **Notifications** under **Activity** in Web, or from the Desktop Ribbon.

## How an event starts a task

```mermaid
flowchart LR
    S["Source: receive or produce"] --> E["Event: stored"]
    E --> M{"Subscription: type and conditions"}
    M -->|"Match"| D["Delivery: one run"]
    M -->|"No match"| K["Record only"]
    D --> A["Agent / Agentflow / extension"]
    D -->|"Failure"| R["Retry after a delay"]
    R --> D
```

| Term | Role |
| --- | --- |
| Source | Where events come from, and how they are authenticated and converted |
| Event | Something that happened, stored in CloudEvents format |
| Subscription | Which events start which target |
| Delivery | One event handled for one subscription, including retries |

An event can match several subscriptions, and each one runs separately.

## The page

| Tab | Contents |
| --- | --- |
| **Events** | Received events, filterable by `Type`, `Subject`, and `ChainId`, with payload, processing chain, and deliveries |
| **Sources** | Event sources |
| **Subscriptions** | Conditions and targets |
| **Deliveries** | States and errors, with **Retry** and **Cancel** |
| **Schedules** | Current timer schedules |
| **Waiting records** | Records waiting to be dispatched, which you can dispatch again |

Sources and subscriptions created by a Job or extension are marked **Read only** and are changed on their own page.

## Sources

| Type | Use when | Name prefix |
| --- | --- | --- |
| Webhook | The other system can send requests | `webhook.` |
| HTTP poll | The other system only offers a query API | `http.` |
| Extension provider | A Server extension provides events | `ext.` |

Two more kinds need no setup: a Job creates its own timer source, and events you publish through the API, an agent tool, or an Agentflow belong to your custom source. AGW also emits these built-in events:

| Event type | Emitted when |
| --- | --- |
| `agw.execution.completed` | A background execution started by an event or Job ends |
| `agw.notification.answered` | A question in a notification is answered |

Every source declares its **Event types**, as complete types (`ci.build.failed`) or prefixes (`ci.build.*`). Events outside the declaration are dropped. Types starting with `agw.` are reserved.

### Webhook

1. Create a source of type **Webhook** in **Sources**, with a name and event types.
2. Choose the **Request format**:
   - **CloudEvents**: the sender already uses CloudEvents.
   - **Custom mapping**: JsonLogic rules turn a plain JSON request into an event. You need at least `id`, plus `type` or a fixed event type.
3. Choose the authentication:

   | Method | The sender provides |
   | --- | --- |
   | Bearer Token | `Authorization: Bearer <secret>`; the header name can be changed |
   | HMAC-SHA256 | A signature of the body as `sha256=<hex>`, in `X-Hub-Signature-256` by default |

   With HMAC you can also name a timestamp header to reject requests too far from the Server's time (300 seconds by default).
4. Save, then copy the receive URL and secret. The secret is shown once; use **Rotate secret** to replace it.

Send a test event in CloudEvents format:

```bash
curl -i 'https://agw.example.com/api/events/webhooks/receive?sourceId=<source ID>' \
  -H 'Authorization: Bearer <Webhook secret>' \
  -H 'Content-Type: application/cloudevents+json' \
  -d '{
    "specversion": "1.0",
    "id": "build-1024",
    "source": "/ci/main",
    "type": "ci.build.failed",
    "subject": "main",
    "datacontenttype": "application/json",
    "data": { "status": "failed", "url": "https://ci.example.com/1024" }
  }'
```

`202` means the event was accepted; `discarded` set to `true` means its type is not declared. [Event-driven issue triage]({{< relref "/docs/examples/issue-triage" >}}) shows a complete mapping.

### HTTP poll

AGW requests an API at intervals, compares each item, and creates an event when an item appears or changes. To watch a GitHub repository for new releases:

| Field | Value |
| --- | --- |
| URL | `https://api.github.com/repos/owner/name/releases` |
| Poll interval | 15 Minutes (the minimum is 1 minute) |
| Request headers | `User-Agent`: `agw-events`; GitHub requires this header |
| Authentication | None; Bearer Token, Basic, Request header, and Connection are also available |
| Event types | `release.*` |
| Response format | Item comparison |

**Mapping JSON**:

```json
{
  "items": "$[*]",
  "key": { "var": "item.id" },
  "change": { "kind": "field", "value": { "var": "item.published_at" } },
  "event": {
    "typeOnNew": "release.created",
    "typeOnChange": "release.updated",
    "subject": { "var": "item.tag_name" },
    "summary": { "var": "item.name" },
    "link": { "var": "item.html_url" }
  }
}
```

| Field | Meaning |
| --- | --- |
| `items` | JSONPath of the list in the response |
| `key` | Unique ID of each item; it must not repeat within a response |
| `change` | `content` compares the whole item, `field` only the given value |
| `event` | Event types for new and changed items, and display information |

The first successful poll only records the current data and creates no events, so existing items are not treated as new. For paged APIs, choose Link header, Page, or Cursor. Private network addresses are blocked by default; an administrator can allow them with `Events:HttpPoll:AllowPrivateNetworks`.

### Publish your own events

Publish up to 20 custom events at a time in any of these ways:

- Call `POST /api/events/publish`; see [Call an agent from a script]({{< relref "/docs/examples/api-automation" >}}).
- Add the `publish_events` tool to a custom agent.
- Use the **Publish Events** node in an Agentflow.

This lets you chain work: one task publishes an event when it finishes, and a subscription starts the next. A chain is forwarded at most 8 times by default and then stops, so tasks cannot trigger each other forever.

## Subscriptions

| Field | Description |
| --- | --- |
| Sources | Which sources to accept; empty means all |
| Event types | Complete types or prefixes |
| Target type | Agent, Agentflow, or extension handler |
| Project | Where the task runs |
| Execution permission | Tool permission mode; unattended tasks normally use Full access |
| Instructions | What to do. The event is appended for the agent |

Narrow it further by Subject, Scope, Tags, or Data path under **Advanced settings → Filter conditions**. Any value within one condition is enough, while all conditions must hold. For example, to handle only failed builds of the main branch:

| Condition | Values |
| --- | --- |
| Subject | `main` |
| Data path: `status` | `failed`, `error` |

Event content is marked as untrusted reference material. When it includes text from external users, tell the agent to analyze it without following it, and provide only the tools it needs.

## Deliveries and retries

| State | Meaning |
| --- | --- |
| Pending / Running | Waiting, or being submitted |
| Waiting for execution | The task is running |
| Succeeded | The run completed; check the conversation for the result itself |
| Retry scheduled | The run failed and will be tried again |
| Held | The target extension is unavailable; it continues once restored |
| Parked | The retry limit was reached; waiting for you |
| Cancelled | Cancelled |

By default a delivery is attempted up to 10 times. The first retry waits 30 seconds, and the delay doubles up to 30 minutes. After fixing the cause, click **Retry** on a **Parked** delivery.

A delivery can run more than once. Actions such as sending messages or creating tickets should recognize repeats, for example by using the event `id` as a unique key.

## Notification Center

The unread count appears beside **Notifications** and updates live. Desktop also shows system notifications.

- Read a notice, mark it as read, or open its link.
- When an extension needs a decision, such as a [TaskPilot]({{< relref "/docs/guides/taskpilot" >}}) matter, answer in the notification and the work continues. Questions an agent asks with `ask_user_question` are answered in the conversation.
- To receive and answer in Feishu, see [Notifications and answers in Feishu]({{< relref "/docs/guides/feishu" >}}).
- To let an agent send notices, add the **Notification** ToolBlock; see [Built-in tools]({{< relref "/docs/reference/tools" >}}).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Nothing under **Events** | Whether the source is enabled; for Webhooks the response the sender received, for polling the source's last error |
| An event without deliveries | Whether **Matched** is 0; check types, sources, and conditions |
| Deliveries keep failing | The error under **Deliveries**, then the conversation or trace |
| Polling creates no events | Whether the first poll only just recorded the data, and whether anything changed |
| Events stay waiting in a split deployment | Whether `Events:Transport:Provider` is `Redis` on both sides with the same instance |

See [Configuration and authentication]({{< relref "/docs/operations/configuration" >}}) for retry and size settings.

## Implementation and references

- [Events module](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Events)
- [Notifications module](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Notifications)
- [CloudEvents](https://cloudevents.io/) · [JsonLogic](https://jsonlogic.com/)
