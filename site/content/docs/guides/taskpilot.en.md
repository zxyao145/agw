---
title: "TaskPilot: follow up on ongoing matters"
description: "Group events into matters that an agent handles in rounds, asking you when needed, or follow a pull request until it is live."
weight: 106
lastmod: 2026-12-26
translationKey: docs/guides/taskpilot
---

A plain event subscription runs one task per event. The TaskPilot extension groups related events into one **matter**, handles them in sequence, and keeps track of progress. For example, an issue being opened, commented on, and closed belongs to one matter, and each time the agent continues from where it left off.

| Term | Meaning |
| --- | --- |
| Rule | Decides which events start work, who handles them, and how they are grouped |
| Matter | Something that needs follow-up, made up of related events |
| Round | One pass over a matter. A matter runs one round at a time |

## Prerequisites

1. An administrator has installed and enabled the TaskPilot Server extension. See [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}).
2. In Desktop, review the permissions and enable TaskPilot under **Settings → Extensions**, then open its main view from the Ribbon.
3. An event source exists under **Events → Sources**. See [Events and Notifications]({{< relref "/docs/guides/events" >}}).

## Choose a rule type

| Type | Purpose |
| --- | --- |
| **Agent follow-up** | An agent or Agentflow handles events, such as issue triage or alert follow-up |
| **PR delivery** | Follows labelled GitHub pull requests: review, wait for checks, merge, and verify the live version |

## Follow up with an agent

To triage GitHub issues, prepare the Webhook source from [Event-driven issue triage]({{< relref "/docs/examples/issue-triage" >}}), then create a rule:

1. **Basics**: enter a name and choose **Agent follow-up**.
2. **Trigger**: choose the event source and enter `github.issue.*` under **Event types**.
3. **Matter grouping**: **Matter key** decides which events belong together. Leave it empty to use the event `subject`, which is the issue URL here, or enter a JSONLogic expression such as `{"var":"data.issue.number"}`.
4. **Agent**: choose the agent, Project, and tool permissions.
5. **Instructions**: say what to do and when to ask, for example “Reproduce the issue and suggest labels. Ask me before closing it.”
6. **Notifications**: choose when to be notified, such as only when something needs you.

Advanced settings control which event fields the agent receives, whether a matter keeps one conversation, how many matters run at once, and when failures are retried or stopped.

After saving and enabling the rule, open **Matters**. Matters that need an answer come first; reply in the matter details or in the [Notification Center]({{< relref "/docs/guides/events" >}}), and the next round continues with your answer. You can also run a round now, pause, resume, or cancel the running round.

At the end of a round the agent can ask questions, send notices, schedule a later check, or publish `taskpilot.*` events that trigger other subscriptions.

## Follow a pull request until it is live

A **PR delivery** rule needs a GitHub Connection (see [Integrations]({{< relref "/docs/guides/integrations" >}})) and a repository name `owner/name`. Commit `.agw/delivery.json` to the target branch:

```json
{
  "repo": "owner/name",
  "branch": "main",
  "review": { "status": "agw/review" },
  "check": { "workflow": "ci.yml", "job": "test" },
  "ship": { "workflow": "release.yml" },
  "health": { "url": "https://app.example.com/version", "version": "$.commit" },
  "internal": ["docs/**"]
}
```

| Field | Purpose |
| --- | --- |
| `repo` / `branch` | Must match the rule's repository and the pull request's target branch |
| `review.status` | Name of the GitHub commit status that receives the review result |
| `check` | Workflow and job that must pass before merging |
| `ship` | Workflow that releases after the merge |
| `health` | HTTPS address used to confirm the live version; `version` is a JSONPath that reads the live commit SHA from the JSON response |
| `internal` | Optional path patterns for internal files. If every change missing from the live version matches, it counts as live |

Start by labelling the pull request:

- `deliver`: the full process, including merge, release, and verification.
- `deliver-review`: review only, without merging.

```mermaid
flowchart LR
    A["Check PR and config"] --> B["Sync with target branch"]
    B --> C["Agent review"]
    C -->|"Findings"| D["Report failure and stop"]
    C -->|"Approved"| E["Wait for checks"]
    E --> F["Merge"]
    F --> G["Wait for release"]
    G --> H["Verify live version"]
```

New commits restart the process from the pull request check, and a review applies only to the commit it covered. Draft and closed pull requests are not processed. When it starts, the extension turns off GitHub auto-merge on the pull request so that TaskPilot decides when to merge.

These rules really merge code. Check review quality with `deliver-review` first, and keep the branch protection you need in GitHub.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Events arrive but no matter appears | Whether the rule is enabled and its types and sources match; see **Events → Deliveries** |
| Unrelated work lands in one matter | Whether the event subject or matter key is too broad |
| Rounds keep failing | Expand the round in the matter details for attempts and errors |
| A matter shows Stopped | It reached the limit of failures in a row; fix the cause and resume |
| A PR keeps waiting | Whether the workflow and job names in `check` and `ship` match the repository |

## Implementation and references

- [TaskPilot extension](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/README.md)
- [Delivery configuration](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/server/TaskPilotDeliveryConfig.cs)
