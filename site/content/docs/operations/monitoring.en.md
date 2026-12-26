---
title: "Monitoring and tracing"
description: "Check service health, export OpenTelemetry data, and choose where traces are stored."
weight: 38
lastmod: 2026-12-26
translationKey: docs/operations/monitoring
---

This page is for administrators who maintain a Server. It covers health checks, logs, OpenTelemetry export, and trace backends. To look into a single task, use [Usage and execution traces]({{< relref "/docs/guides/observability" >}}), which needs no extra setup.

## Health checks

| Address | 200 means | Use it to |
| --- | --- | --- |
| `/api/health/live` | The process is running | Decide whether to restart |
| `/api/health/ready` | It is initialized and reaches the database | Decide whether to send requests |

Neither needs authentication. `ready` returns 503 when not ready. On a first deployment it keeps returning 503 until Setup is complete, so do not restart the container repeatedly because of it.

Docker Compose example:

```yaml
services:
  agw:
    image: ghcr.io/zxyao145/agw:<version>
    ports:
      - "127.0.0.1:30816:8080"
    volumes:
      - agw-data:/data
```

Have an external monitor or your reverse proxy poll `http://127.0.0.1:30816/api/health/ready`.

## What to watch

| Item | Where | Why it matters |
| --- | --- | --- |
| `ready` status | Health check | New requests fail when the database is unreachable |
| Error log | `<AgwLogDir>/agw-error-*.log` | Records unhandled failures |
| `Parked` deliveries | **Events → Deliveries** | They reached the retry limit and need attention |
| **Waiting records** | **Events** | Records that stay here were not dispatched |
| Disk space | Data and log directories | Conversations, traces, events, and logs keep growing |

See [Configuration and authentication]({{< relref "/docs/operations/configuration" >}}) for log retention.

## Export OpenTelemetry

Set a receiver address to export traces, metrics, and logs over OTLP:

```bash
OpenTelemetry__OtlpEndpoint=http://collector:4317
```

Nothing is exported when it is empty. Each turn is one trace, from acceptance to completion, even when Distributed execution moves it to another node.

| Span | Represents |
| --- | --- |
| `turn` | The whole turn |
| `invoke_agent {agent}`, `invoke_workflow {agentflow}` | A segment of an agent or Agentflow run |
| `step {n}`, `superstep {n}` | An execution step |
| `chat {model}` | One model request |
| `execute_tool {tool}` | One tool call |

Useful attributes for queries:

| Attribute | Use |
| --- | --- |
| `agw.turn.id` | Find one turn |
| `gen_ai.conversation.id` | Find all turns of a conversation |
| `agw.project.id` | Filter by Project |
| `gen_ai.agent.name` | Filter by agent |
| `gen_ai.tool.name` | Filter by tool |

### Conversation content

`OpenTelemetry:CaptureMessageContent` is `true` by default, so exported data includes prompts, replies, tool arguments, and results, without redaction. Set it to `false` when more people can read the monitoring system:

```bash
OpenTelemetry__CaptureMessageContent=false
```

Long conversations produce large data. If the receiver rejects oversized messages, raise its limit or turn content export off.

## Choose where traces are stored

`Traces:Provider` decides where the Trace page reads details from:

| Value | Storage | Suits |
| --- | --- | --- |
| `Database` (default) | The AGW database, encrypted | Most deployments |
| `Tempo` | Grafana Tempo | Existing Tempo users or high volume |
| `Jaeger` | Jaeger 2.x | Existing Jaeger users |

With an external backend, the AGW database keeps only a summary of each turn. Configure both the export address and the query address, and point them to the same backend and tenant.

Tempo:

```json
{
  "OpenTelemetry": { "OtlpEndpoint": "http://collector:4317" },
  "Traces": {
    "Provider": "Tempo",
    "Tempo": { "Endpoint": "http://tempo:3200" }
  }
}
```

Jaeger (queries use gRPC, port `16685` by default):

```json
{
  "OpenTelemetry": { "OtlpEndpoint": "http://jaeger:4317" },
  "Traces": {
    "Provider": "Jaeger",
    "Jaeger": { "Endpoint": "http://jaeger:16685" }
  }
}
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `Traces:MaxTreeNodes` | `500` | Maximum steps shown in the details |
| `Traces:MaxContentBytes` | `262144` | Content limit for one details response |
| `Traces:Tempo:Username` / `Password` | Empty | Tempo Basic authentication; set both together |
| `Traces:Tempo:TenantId` | Empty | `X-Scope-OrgID` for multi-tenant Tempo |
| `Traces:{Tempo,Jaeger}:TimeoutSeconds` | `15` | Query timeout, 1–120 seconds |
| `Traces:{Tempo,Jaeger}:MaxResponseBytes` | `8388608` | Query response size limit |

Restart every Host after a change, and use the same settings on Control Plane and Data Plane. Earlier traces stay in their original backend, so their details cannot be opened after switching.

## Verify

1. Run a small task in Chat that calls a tool.
2. Open it in **Overview → Trace** and confirm that steps and content appear.
3. Copy the Trace ID and search for it in your monitoring system.

If the page lists executions but cannot open details, check the query address, network, and tenant. If the monitoring system has no data, check `OtlpEndpoint` and the receiver's logs.

## Implementation and references

- [Trace configuration](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Host/Hosting/ExecutionTraceConfiguration.cs)
- [Span and attribute names](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Shared/Diagnostics/AgwTelemetry.cs)
- [Deployment](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
