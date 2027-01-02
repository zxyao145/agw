---
title: "Frequently asked questions"
description: "Common questions about cost, data, installation, external agents, automation, and licensing."
weight: 50
lastmod: 2027-01-01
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

## Codex on a Linux server {#codex-linux}

For errors in an **OpenAI Codex** conversation, run these checks on the host running `agw-server`. The examples use the systemd unit `agw-standalone.service` and the system account `agw-standalone`. Substitute your own unit, account, and directories. For Docker, check the executable and sign-in status inside the Server container.

### Why can root run Codex when AGW cannot find it?

`Could not locate the Codex executable 'codex'.` means the Server cannot find the executable. Your SSH session and the service may have different executable search paths (`PATH`). Check the service's `User`, then test Codex with that account and the running service's `PATH`.

```bash
systemctl show agw-standalone.service -p User -p ProtectHome
pid=$(systemctl show agw-standalone.service -p MainPID --value)
service_path=$(sudo grep -az '^PATH=' "/proc/$pid/environ" | tr -d '\0')
sudo -Hu agw-standalone env "$service_path" /bin/sh -c 'command -v codex && codex --version'
```

Expect a path and version. If `command -v codex` as root returns `/root/.local/bin/codex`, the service account usually cannot access it. With `ProtectHome=yes`, the service cannot access files under `/root` even through a symbolic link.

Install the [complete Codex CLI package](https://developers.openai.com/codex/cli/) in a directory the service account can access. Link the package's `bin/codex` into a directory on the service's `PATH`, or set `codexOptions.codexPathOverride` in the agent's **Extra Settings** to the absolute path of the executable.

Even if you installed Codex after starting AGW, you can usually retry in a new conversation immediately if the existing `PATH` finds it. Restarting alone cannot fix directory permissions. If you edit `PATH` in the systemd unit, reload the unit files and restart the service.

### Why does Codex keep reconnecting and then return 401?

If OpenAI's `/v1/responses` returns `401 Unauthorized: Missing bearer or basic authentication in header`, the request lacks credentials. If you selected a **Model Provider**, check its credentials. If you rely on Codex sign-in, the service account does not inherit root's sign-in by default. Check the service account's status. If you configured a custom executable path, replace `codex` in the commands below with that absolute path.

```bash
cd /var/lib/agw-standalone
sudo -Hu agw-standalone codex login status
```

If signed out, run `sudo -Hu agw-standalone codex login --device-auth` and follow the browser instructions. Check the status again, then send `1+1=?` in a new AGW conversation and confirm you get a reply.

### Can the service reuse root's Codex sign-in?

Prefer a separate sign-in for the service account. If device authorization is unavailable and the service may use the same account and quota, follow [OpenAI's authentication guide](https://developers.openai.com/codex/auth/) to transfer file-based credentials. Copy only `auth.json` to the service account's Codex directory, here `/var/lib/agw-standalone/.codex/auth.json`. Set the owner to `agw-standalone` and the mode to `600`. Do not overwrite existing credentials or share tokens, session history, or the entire `.codex` directory.

### Why do I need `--no-daemon` in the terminal when AGW chat works?

`this CLI has no complete local package` means the interactive CLI cannot find the files it needs to start its background server. Copying the `codex` executable alone leaves out helper programs and resources. Use `--no-daemon` to skip the background server temporarily.

For example, install the complete package under a root-owned `/usr/local/lib/codex/<version>/` and point `/usr/local/bin/codex` to its `bin/codex`. Update both the package and the link when upgrading. From a project directory the service account can access, the following command should open the interactive CLI directly.

```bash
sudo -Hu agw-standalone codex
```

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
