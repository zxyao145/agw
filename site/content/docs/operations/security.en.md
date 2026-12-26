---
title: "Security and permission boundaries"
description: "Understand what agents can reach, what AGW protects, and what to check before deployment."
weight: 32
lastmod: 2026-12-26
translationKey: docs/operations/security
---

Agents can read and write files, run commands, and call external services. Before deploying, be clear about which limits AGW enforces and which depend on the operating system, the network, and how you deploy.

**AGW does not provide operating system or container isolation.** It is meant for personal use or small teams that trust each other, in a trusted environment.

## What an agent can actually do

| How it runs | What it can reach |
| --- | --- |
| File tools (File Access and similar) | The Project's primary and additional directories |
| `run_shell` with the `local` backend | Everything the Server's account can reach |
| `run_shell` with the `docker` backend | The Project directories mounted in the container, without network |
| Claude Code, Codex, Pi, ACP | Everything the Server's account can reach, subject to the tool's own settings |
| MCP stdio servers | Everything the Server's account can reach |
| Remote A2A agents, HTTP MCP servers | Decided by the remote side; what you send leaves the host |

The account that runs the Server therefore sets the upper limit of risk. Give AGW its own low-privilege account with access only to the directories it needs, and never use root or an administrator account.

Instructions are not access control. To forbid an operation, remove the tool or restrict the account.

## Isolation between users

Agents, Projects, conversations, Jobs, integrations, and API Keys belong to one user and are invisible to others. Keep in mind:

- Every user's tasks run under the same system account. A user with Shell access or an external agent can reach whatever that account can, including other users' working directories.
- When several people sign in through a third-party provider, set `Projects:Workspace:IsolationEnabled` to `true` so that nobody can select another user's managed directory. It checks directory selection and file access inside the application and does not restrict Shell commands.
- There is no role management, and API Keys cannot be limited in scope. A key has all of its creator's access.

For users who do not trust each other, deploy a separate instance for each.

## Approval and unattended runs

- Start write and command tools with **Always ask**, and relax it after the arguments look right.
- External agents that support only Full access (Codex and Pi) do not ask before each action. Run them in a separate directory or feature worktree.
- Jobs and event-triggered tasks run unattended. Give them only the tools they need.
- Text in events, web pages, issues, and email can try to manipulate an agent. Use read-only tools for agents that process external input, and have a person confirm before anything is written.

## How credentials are stored

| Data | Storage |
| --- | --- |
| Administrator password, API Keys | Hashes only |
| Provider keys, integration credentials, event source secrets | Encrypted in the database with keys in `<AgwDataDir>/keys/` |
| Conversations, and environment variables of agents, Projects, and MCP servers | Stored in the database without extra encryption |
| API Keys saved by Desktop | The operating system credential store |
| API Keys saved by Mobile | The device's secure storage |

`keys/` matters as much as the database. If both leak, encrypted credentials can be decrypted; if `keys/` is lost, they cannot be recovered. Restrict access to it and keep its backup separately.

Environment variables of agents and Projects are passed to the execution process, where tools can read them. Leave out credentials the task does not need, and restrict access to the database file and its backups.

## Exposing AGW

Before allowing remote access, confirm each item:

- [ ] HTTPS is used, AGW listens on a loopback address only, and a reverse proxy receives external requests.
- [ ] `AllowedHosts` is set to the real domain.
- [ ] `ReverseProxy:TrustedProxies` contains only the real proxy IPs.
- [ ] Proxy access logs omit query strings, because SignalR URLs can carry a credential.
- [ ] The administrator password is long and not used elsewhere.
- [ ] Each client has its own API Key, revoked when no longer needed.
- [ ] Only the Server's account can access the data directory and database.

After 5 failed sign-ins from one source within 15 minutes, sign-in pauses for that source. If the proxy does not pass client addresses correctly, all users count as one source.

## What leaves the host

| Situation | What is sent |
| --- | --- |
| Remote model providers | Instructions, conversations, tool results, and images |
| External agents | Decided by the tool and its service |
| `web_search`, `web_fetch` | Search terms and visited URLs |
| Notification channels | Titles, text, and questions |
| OpenTelemetry | Prompts, replies, and tool arguments by default; see [Monitoring and tracing]({{< relref "/docs/operations/monitoring" >}}) |

For sensitive material, use a model that runs locally, for example through Ollama, and remove network tools.

## If something looks wrong

1. Stop the tasks involved and disable the related Jobs, subscriptions, and sources.
2. Revoke suspicious API Keys and change the administrator password.
3. Rotate credentials at the model service, GitHub, and other providers, then update AGW.
4. Review what ran in **Overview → Trace** and the Server logs.
5. Check changes in the working directories and restore from backup if needed.

## Implementation and references

- [Authentication](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Auth/README.md)
- [Shell backend](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Tools/Impl/ContextualTools/Shell/ShellContextualTool.cs)
- [Workspace isolation](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
