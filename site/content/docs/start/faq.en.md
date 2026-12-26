---
title: "Frequently asked questions"
description: "Common questions about cost, data, installation, external agents, automation, and licensing."
weight: 50
lastmod: 2026-12-26
translationKey: docs/start/faq
---

## Use and cost

### Is AGW free, and does it include model credits?

AGW is free for personal and internal organizational use and includes no model credits. Remote models are billed by their provider, and external agents use their own account or subscription.

### Can I use it without a model API Key?

Yes, in either of these ways:

- Connect Claude Code, Codex, Pi, or another ACP agent you are already signed in to. See [External agents]({{< relref "/docs/guides/external-agents" >}}).
- Run a model locally with Ollama and choose the `OllamaNative` protocol. See [Model providers]({{< relref "/docs/guides/providers" >}}).

### Custom agent or external agent?

| You want to | Choose |
| --- | --- |
| Work on code and already use Claude Code or Codex | An external agent |
| Choose any model and control each tool and approval | A custom agent |
| Use AGW Skills, MCP, integrations, and memory tools | A custom agent |
| Run a split deployment with several execution nodes | A custom, ACP, or A2A agent |

Both can work together in one conversation or Agentflow.

## Data and privacy

### Where is my data stored?

Settings, conversations, and execution records are in your Server's database, and project files stay where they are. With a remote model, conversations and tool results are sent to its provider. See [Security and permission boundaries]({{< relref "/docs/operations/security" >}}).

### Do Desktop and Web share data?

Yes, when they connect to the same Server as the same user. Preferences such as themes and conversation settings stay in each client.

### How do I move to another computer?

Stop the Server, copy the whole data directory and your project directories, then start with the same settings on the new computer. Move the database together with `keys/`, or saved credentials cannot be read. See [Backups and upgrades]({{< relref "/docs/operations/backup" >}}).

## Installation and connections

### What is the difference between Desktop Full and Client?

Full includes a Server for use on your own computer. Client only connects to an existing Server. Install one or the other; you can uninstall one and switch.

### Why does Setup ask for a Setup Code?

When you reach the Server through a domain, another host, or a Docker port mapping, it needs to know that you can read its logs. Look for “Agw remote setup code” in the startup log, with `docker logs agw` for Docker.

### I forgot the administrator password.

Stop the Server and run `agw-server auth reset-password`. See [Server command line]({{< relref "/docs/reference/cli" >}}).

### Why can't my phone connect to `localhost`?

On a phone, `localhost` is the phone itself. Use your computer's LAN address or the Server's domain, and make sure the Server listens on it.

### Why can't an agent in Docker find my files?

A container sees only mounted directories. Mount the project with `-v` and enter the path inside the container in the Project. See [Standalone and Docker]({{< relref "/docs/operations/standalone" >}}).

## Execution and automation

### Does closing the page stop a task?

No. It keeps running on the Server, and reopening the conversation shows its progress. Use the stop button to stop it. In the default Standalone mode, restarting the Server interrupts running tasks.

### Why was my new message not answered right away?

While a turn runs, a new message is queued or delivered into the current turn, depending on the agent. See [Chat and execution history]({{< relref "/docs/guides/chat" >}}).

### Can a scheduled task wait for my approval?

No. Scheduled tasks use Full access and fail at a Human Gate. Run flows that need a decision from Chat, or use [TaskPilot]({{< relref "/docs/guides/taskpilot" >}}) to be asked when needed.

### Why is my Cron time off?

Job schedules use UTC. Beijing is 8 hours ahead, so 09:00 in Beijing is `0 1 * * *`.

## Teams and licensing

### Can several people share one Server?

Yes. With [third-party account sign-in]({{< relref "/docs/features/oidc-login" >}}), each person has separate data. Every task still runs under the same system account, so share it only within a team that trusts each other.

### Can I use it at work or offer it to customers?

Internal use, including commercial use, is unrestricted. Offering a hosted service based on AGW to third parties, or embedding it in a commercial product, requires a commercial license. The full terms are in [LICENSE](https://github.com/zxyao145/agw/blob/main/LICENSE).

### Is the current version ready for production?

AGW is pre-1.0, so database schemas, APIs, and the UI may change. Read the release notes and back up before upgrading.

If your question is not here, see [Logs and troubleshooting]({{< relref "/docs/operations/troubleshooting" >}}) or ask in [GitHub Issues](https://github.com/zxyao145/agw/issues).
