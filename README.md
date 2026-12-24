# Agw

[English](README.md) · [简体中文](README.zh-CN.md) · [Website](https://agw-ai.dev/) · [Documentation](https://docs.agw-ai.dev/)

[![Desktop Release](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Desktop&logo=github)](https://github.com/zxyao145/agw/releases)
[![Server Docker Image](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Server%20Image&logo=docker)](https://github.com/zxyao145/agw/pkgs/container/agw)
[![License](https://img.shields.io/badge/license-Apache%202.0%20%2B%20Additional%20Conditions-blue)](LICENSE)

Agw is a self-hosted multi-agent platform where **Claude Code**, **Codex**, **Pi**, **ACP**, remote **A2A**, and custom agents hand work to each other in the same project. Connect them with **Agentflows**, then trigger runs from schedules, webhooks, or polled events.

Agw is built on [Microsoft Agent Framework (MAF)](https://github.com/microsoft/agent-framework) and has Web, Desktop, and Mobile clients.

![Agentflow editor: Codex implements a change, Claude Code reviews it, and a person sends it back or commits it](medias/agentflow-editor.png)

> [!NOTE]
> Agw is under active pre-1.0 development and does not provide OS or container sandbox isolation. Deploy it for personal use or trusted small teams in trusted environments, and back up your data before upgrading.

## Highlights

### One conversation, handed between engines

- Switch agents within a conversation and the next agent receives the discussion so far. For example, let Codex make a change, switch to Claude Code for a review, then switch back to Codex to address the comments.
- Create several agent definitions on the same engine, each with its own model and settings. For example, use one Claude Code definition to write code and another to review it.
- The handoff carries the conversation's public text, up to 32,000 characters.

[Shared context](https://docs.agw-ai.dev/docs/features/shared-context/) · [External agents](https://docs.agw-ai.dev/docs/guides/external-agents/)

### Agentflows that mix engines

- Each node has its own agent and permission mode. While one node waits for an answer, parallel branches can keep running.
- Build with conditional branches, parallel paths and joins, controlled cycles, nested Agentflows, **Human Gates**, and **Concurrent**, **Handoff**, **Group Chat**, and **Magentic** blocks.
- Resume from a **Checkpoint** and continue from that point. `InProcess` checkpoints are lost when the Server restarts; `Distributed` checkpoints are stored in PostgreSQL.

[Agentflow guide](https://docs.agw-ai.dev/docs/guides/agentflows/)

### Event-driven automation that chains

- Trigger agents and Agentflows from timers, webhooks, or HTTP polling. Failed deliveries retry automatically, and every attempt is recorded.
- Use the **Publish Events** node in an Agentflow to trigger follow-up work.
- Agents with the `agw-job` Skill can create and manage scheduled jobs from a conversation.
- The **TaskPilot** extension follows up on ongoing matters and takes GitHub pull requests through review, checks, merge, release, and verification of the live version.
- Jobs run with `FullAccess`. Run flows that contain a Human Gate from Chat.

[Events and notifications](https://docs.agw-ai.dev/docs/guides/events/) · [Jobs](https://docs.agw-ai.dev/docs/guides/jobs/) · [TaskPilot](src/extensions/taskpilot/README.md)

### Review code and send it straight back

![Line comments on an agent's change in the diff view](medias/diff-comments.png)

- Inspect an agent's changes in Files, comment on specific lines of the diff, and send the comments with your next message.
- The Desktop Git extension lets you select several repositories for one feature and creates a worktree on the same branch name in each.
- Line comments work in Web and Desktop. Mobile can browse files and diffs.

[Files and Git review](https://docs.agw-ai.dev/docs/features/files-git/) · [Git extension](src/extensions/git/README.md)

### Answer agents from any client or Feishu

- When an agent waits for an answer or approval, open the same conversation in Web, Desktop, or Mobile to respond or stop the task.
- With the Feishu extension installed, agent questions arrive as Feishu cards. The first valid answer from Feishu or Agw counts.
- Web and Desktop can also use Steer to add instructions to a running turn. See [Engine support](#engine-support) for the engines that accept it.

[Chat and execution history](https://docs.agw-ai.dev/docs/guides/chat/) · [Feishu extension](src/extensions/feishu/README.md)

### Extensions that can run agents

- **Desktop extensions** can start agent runs, call models, and add views, file viewers, floating buttons, and themes. Users approve the permissions each extension requests.
- **Server extensions** can provide Tools, Skills, event sources, event handlers, notification channels, and integrations.
- Desktop bundles Markdown, Git, Excalidraw, Image Viewer, several themes, and the Feishu and TaskPilot views.
- The Feishu, TaskPilot, and Linear Server extensions are built separately and installed while the Server is stopped.

[Using extensions](https://docs.agw-ai.dev/docs/guides/extensions/) · [Extension SDK (Desktop)](src/clients/packages/extension-sdk/README.md) · [Extension SDK (Server)](src/server/Agw.Extensions.Sdk/README.md)

## Example: Code, Review, Commit

In one Agentflow, Codex writes the code, Claude Code reviews it, and a person decides what happens next:

```mermaid
flowchart LR
    task["Task"] --> coding["Codex<br/>Implement"]
    coding --> checkpoint["Checkpoint"]
    checkpoint --> review["Claude Code<br/>Review the diff"]
    review --> gate{"Human Gate"}
    gate -->|"Request changes"| coding
    gate -->|"Commit"| commit["Codex<br/>Commit"]
```

1. Every node reads and edits files in the same Project workspace.
2. At the Human Gate, choose the next path and add comments if needed.
3. To repeat the review, resume from the Checkpoint and keep the finished implementation step.

## Engine Support

| Engine | Model source | Steer | Permission modes | `Distributed` execution |
| --- | --- | --- | --- | --- |
| Custom agent | Model Provider in Agw | Yes | `AlwaysAsk`, `AllowSameArguments`, `FullAccess` | Yes |
| Claude Code | Model Provider in Agw or local settings | No | `AlwaysAsk`, `AllowSameArguments`, `FullAccess` | No |
| Codex | Model Provider in Agw or local settings | Yes | `FullAccess` | No |
| Pi | Model Provider in Agw or local settings | Yes | `FullAccess` | No |
| ACP | The agent's own settings | No | All three with `InProcess`, `FullAccess` with `Distributed` | Yes |
| A2A | The remote agent | No | `FullAccess`; the remote agent manages its tools | Yes |

When a target does not accept Steer, new messages are queued and sent after the current turn succeeds. Tools, MCP, Skills, and Integrations apply to custom agents only. External agents use the tools configured in their own environment.

## More Capabilities

- **Custom agents:** Combine a model, system instructions, Tools, MCP, Skills, and Integrations, with Plan and Execute modes and structured JSON output.
- **Background agents:** Custom agents can delegate tasks to other permitted agents and read the results.
- **Memory:** User Memory keeps personal preferences, and Project Memory keeps project knowledge.
- **A2A server:** Expose Agw agents through standard discovery and protocol endpoints.
- **Integrations:** Create per-user Connections with OAuth 2.0, API Key, or AK/SK, including GitHub.
- **Observability:** Inspect execution traces and token usage, with optional OpenTelemetry export.
- **Multi-user sign-in:** Use an administrator password, named API Tokens, or OIDC/OAuth2. Each external account becomes an isolated local user.

## Clients

### Desktop

![Agw Desktop Conversations showing project tabs, chat history, and a weekly activity report](medias/desktop-conversations.png)

![Agw Desktop Appearance showing the Warm Minimalism theme in dark mode, font sizes, and a chat preview](medias/desktop-appearance.png)

### Mobile

<p align="center">
  <img src="medias/ios-conversations.png" alt="Project conversations on iOS" width="31%">
  <img src="medias/ios-chat.png" alt="Drafting a message in a new chat on iOS" width="31%">
</p>

## Quick Start

### 1. Install

- **Desktop (recommended for local use):** Download an installer from [GitHub Releases](https://github.com/zxyao145/agw/releases).
  - `full`: Installs Desktop plus a self-contained local Server running as a current-user daemon.
  - `client`: Installs Desktop only to connect to an existing Server (Windows also offers a portable ZIP).
  - Supported targets: Windows x64, Linux x64, macOS x64 and arm64 (signed and notarized).
- **Docker (self-hosted Server + Web UI):**

  ```bash
  docker run -d --name agw \
    -p 127.0.0.1:30816:8080 \
    -v agw-data:/data \
    ghcr.io/zxyao145/agw:latest
  ```

  External CLIs (Claude Code, Codex, Pi, ACP registry agents) are omitted from the base image; install them in a derived image when needed. See [`deploy/compose.yaml`](deploy/compose.yaml) for running behind a reverse proxy.
- **Split Cluster (Control Plane + Data Plane):** Use `ghcr.io/zxyao145/agw-control-plane` and `ghcr.io/zxyao145/agw-data-plane` with PostgreSQL and Redis. Split deployments use `Distributed` execution, which runs custom, ACP, and A2A agents. See the [Deployment Guide](docs/4.Deployment.md), [`deploy/compose.cluster.yaml`](deploy/compose.cluster.yaml), [`deploy/nginx.split.conf.example`](deploy/nginx.split.conf.example), and [`deploy/k8s/`](deploy/k8s/README.md).

### 2. First Run

1. Open `http://localhost:30816/setup`.
2. Set the administrator password (8 to 256 characters). Direct `localhost` access needs only the password; access through a domain, reverse proxy, remote host, or container port mapping also requires the one-time Setup Code printed in the startup logs (`docker logs agw`).
3. Submit to migrate and seed the database and enter the application immediately.

For unattended deployments, inject `Setup__AdminPassword` as an environment variable. To reset a forgotten password, stop the Server and run `agw-server auth reset-password`.

### 3. Connect & Run Your First Task

1. **Sign in:** Web signs in with the administrator password or configured OIDC/OAuth2 provider. Desktop Full creates and stores its API Token in the OS credential store automatically. Desktop Client, Mobile, and automation scripts use named API Tokens created under **Settings → Server access** (`Authorization: Bearer agw_...`).
2. **Prepare an agent:** Choose one of the following.
   - External agent: install and sign in to its CLI on the Server's host, or enter the Agent Card URL of a remote A2A agent, then create an External agent.
   - Custom agent: add a Provider, Model, and Model Provider link (set each model's context window and max output tokens to the provider's actual limits), then create the agent and attach the Tools, MCP servers, Skills, or Integrations it needs.
3. **Work in a Project:** Point a Project to a Server-visible directory (`Project.Workspace`), run tasks in Chat, and promote repeatable workflows to Agentflows and Jobs.

## Architecture & Deployment

Agw uses a domain-based modular monolith backend with three executable Hosts assembled from `Agw.Host`:

- **Standalone (`Agw.Standalone.Host` / `agw-server`):** Combines management, Web UI, SignalR execution, A2A, and scheduling in one process. Defaults to SQLite and `InProcess` execution.
- **Control Plane (`Agw.ControlPlane.Host`):** Owns Setup, authentication management, management APIs, static Web UI, Notifications, and Events scheduling/delivery workers.
- **Data Plane (`Agw.DataPlane.Host`):** Owns the SignalR execution hub (`/api/hubs/exec`), A2A endpoints, and durable execution workers.

```mermaid
flowchart LR
    subgraph clients["Clients"]
        web["Web (Next.js)"]
        desktop["Desktop (Electron)"]
        mobile["Mobile (Expo)"]
        a2a["A2A Clients"]
    end

    subgraph server["Agw Server (Standalone or Split Hosts)"]
        cp["Control Plane<br/>Management · Web UI · Auth<br/>Events · Jobs · Notifications · Extensions"]
        dp["Data Plane<br/>SignalR /api/hubs/exec · A2A<br/>Agent & Agentflow Execution"]
    end

    subgraph infra["Data & External Runtimes"]
        db["SQLite / PostgreSQL"]
        redis["Redis (Split Events / Replay)"]
        providers["Model Providers & MCP"]
        ext["Claude Code · Codex · Pi · ACP · A2A"]
    end

    web & desktop & mobile --> cp
    web & desktop & mobile & a2a --> dp
    cp <--> db
    dp <--> db
    cp <--> redis
    dp <--> redis
    dp --> providers
    dp --> ext
```

See [Architecture](docs/2.Architecture.md) for the tech stack and modules, and the [Deployment Guide](docs/4.Deployment.md) for data directories, databases, execution modes, OpenTelemetry, OIDC/OAuth2 sign-in, backups, and upgrades.

## Development

You need the .NET 10 SDK, Node.js 26, and pnpm 12.5.1.

```bash
# Repository root
git config core.hooksPath .githooks
dotnet restore Agw.slnx
dotnet tool restore
dotnet watch --project src/server/Agw.Standalone.Host   # http://localhost:30816
```

Start a client in another terminal:

```bash
cd src
pnpm install
pnpm dev:web        # http://localhost:3001
pnpm dev:desktop    # independent renderer on http://localhost:3000
pnpm dev:mobile
```

See the [Development Guide](docs/1.Development.md) for tests, format checks, API type generation, EF Core migrations, and packaging.

## Documentation

| Topic | Resources |
| --- | --- |
| User Documentation | [docs.agw-ai.dev](https://docs.agw-ai.dev/) (English & Chinese: installation, guides, operations, development) |
| Architecture & Protocols | [Architecture](docs/2.Architecture.md) · [Execution Protocol](docs/ws-flow.md) · [Execution Subsystem](src/server/Agw.Agents.Execution/README.md) |
| Operations & Deployment | [Deployment Guide](docs/4.Deployment.md) · [Compose](deploy/compose.yaml) · [Cluster Compose](deploy/compose.cluster.yaml) · [Kubernetes](deploy/k8s/README.md) |
| Development & Design | [Development Guide](docs/1.Development.md) · [Module Organization](docs/human/4.module-organization.md) · [Domain Architecture](docs/human/5.domain-architecture.md) · [Agentflow Guide](docs/designs/2.Agentflow.md) · [Chat Suggestions](docs/designs/1.Chat%20Suggestions.md) |
| Clients & Extensions | [Desktop](src/clients/desktop/README.md) · [Mobile](src/clients/mobile/README.md) · [Extension SDK (Desktop)](src/clients/packages/extension-sdk/README.md) · [Extension SDK (Server)](src/server/Agw.Extensions.Sdk/README.md) |
| Backend Modules | [Auth](src/server/Agw.Auth/README.md) · [Setup](src/server/Agw.Setup/README.md) · [Settings](src/server/Agw.Settings/README.md) · [Tools](src/server/Agw.Tools/README.md) · [Integrations](src/server/Agw.Integrations/README.md) · [Jobs (ZH)](src/server/Agw.Jobs/README.zh-CN.md) · [Files (ZH)](src/server/Agw.Files/README.zh-CN.md) |

## License

Agw is licensed under the Apache License 2.0 with additional conditions. Personal use and internal enterprise use are unrestricted; hosted services and embedded commercial offerings for third parties require a commercial license. See [LICENSE](LICENSE) for full terms.
