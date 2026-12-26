---
title: "Usage and execution traces"
description: "Check token usage on the Dashboard, then inspect model input, tool calls, and failures step by step in Trace."
weight: 78
lastmod: 2026-12-26
translationKey: docs/guides/observability
---

When a task produces an unexpected result, the final reply rarely explains why. An execution trace records every step of a turn: what the model received, what it answered, which tools ran, their arguments and return values, and how long each step took. Use it to tell apart problems with instructions, context, tools, and external services.

AGW stores traces in its own database by default, so no monitoring system is required. Each user sees only their own usage and traces.

## Check token usage

Open **Overview → Dashboard** in Web, or **Settings → Overview** in Desktop:

| Metric | Meaning |
| --- | --- |
| Total Input Token | Input tokens across recorded executions |
| Total Output Token | Output tokens across recorded executions |
| Total Token | Sum of both |

The figures refresh every 10 seconds. **Execution traces** below them lists recent executions; click **View all** for the full list.

Usage comes from what the model service or external agent reports. Use it to follow trends, and rely on the provider's bill for cost.

## Find an execution

1. Open **Overview → Trace**.
2. Fill in the filters you need and click **Search**. **Reset** clears them.

| Filter | Description |
| --- | --- |
| Project | Executions in one Project |
| Conversation ID | The conversation's ID, shown in **Conversation Settings** in Chat |
| Target type | `Agent` or `Agentflow`; `Agentflow` adds an Agentflow ID field |
| From / To | Start-time range in your local time zone |

Each row is one turn with its Trace ID, target, status, start and end time, and duration. Click the Trace ID to open the details.

## Read the details

**Steps** on the left is the execution tree; the right side shows the selected step. For an Agentflow, the tree lists each node, which makes it easy to spot the one that failed or ran long.

A selected step shows:

- **Model input**: what was sent to the model, split into **System prompt** (**Instructions** and **System messages**) and **User prompt**. “Input forwarded to provider” marks input handed to an external engine.
- **Model response**: the model's reply in this step.
- Tool calls: tool name, duration, status, **Arguments**, and **Response**, plus an error code and description on failure.

Switch the content between **Text** and **JSON**. **Copy trace ID** copies the ID so you can find the same execution in Server logs or an external monitoring system.

## From symptom to cause

| Symptom | What to check in the trace |
| --- | --- |
| The reply ignores a requirement | Whether **System prompt** contains the expected instructions, Skill text, and memory |
| Material was never read | Whether a file tool appears in the steps; if not, check tool bindings |
| A tool keeps failing | Its **Arguments** and error description: path, parameters, credentials |
| The run is slow | Step durations, to separate slow model responses from slow tools |
| Background is missing after switching agents | Whether **User prompt** includes the handed-over discussion |
| An Agentflow took the wrong branch | The upstream node's reply, compared with the edge conditions |

## When trace data is incomplete

The details page shows a notice at the top:

| Notice | Meaning and action |
| --- | --- |
| Trace data is partial. | Only part of the data was returned, usually because there are many steps or large content. Ask the administrator to raise `Traces:MaxTreeNodes` or `Traces:MaxContentBytes` |
| Trace data is not available yet or may have expired. | Refresh shortly after a run ends; with an external backend, retention may have passed |
| Trace query is not configured for this Server. | The Server uses an external trace backend without a query address |
| Trace data could not be queried. | The backend timed out, returned an error, or sent too much data; check the backend and network |

Secrets that appear in prompts or tool arguments also appear in traces, so keep credentials out of conversations. Trace content in the AGW database is encrypted; content exported to a monitoring system follows that system's storage rules.

Administrators can store traces in Tempo or Jaeger instead; see [Monitoring and tracing]({{< relref "/docs/operations/monitoring" >}}).

## Implementation and references

- [Trace UI](https://github.com/zxyao145/agw/tree/main/src/clients/packages/observability/src/ui-web/pages/traces)
- [Execution trace API](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Projects/Controllers/ExecutionTracesController.cs)
- [Execution tracing](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents.Execution/README.md)
