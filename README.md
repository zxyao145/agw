# Agw

[English](README.md) · [简体中文](README.zh-CN.md) · [Website](https://agw-ai.dev/) · [Documentation](https://docs.agw-ai.dev/)

[![Desktop Release](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Desktop&logo=github)](https://github.com/zxyao145/agw/releases)
[![Server Docker Image](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Server%20Image&logo=docker)](https://github.com/zxyao145/agw/pkgs/container/agw)
[![License](https://img.shields.io/badge/license-Apache%202.0%20%2B%20Additional%20Conditions-blue)](LICENSE)

Agw is a self-hosted multi-agent workspace and agent gateway built on [Microsoft Agent Framework (MAF)](https://github.com/microsoft/agent-framework). Bring custom agents and external agents (**Claude Code**, **Codex**, **Pi**, **ACP**, and remote **A2A**) into one interface, organize conversations and files by project, orchestrate multi-agent workflows (**Agentflows**), and schedule recurring work with **Jobs**, **Events**, and **Extensions**.

![Agw Desktop Chat workspace](medias/desktop-chat.png)

> [!NOTE]
> Agw is under active pre-1.0 development and does not provide OS or container sandbox isolation. Deploy it for personal use or trusted small teams in trusted environments, and back up your data before upgrading.

## Capabilities

### Unified Agent Runtime & Gateway

- **Custom Agents:** Combine a Model Provider, system instructions, Tools, MCP tool servers, Skills, and Integration connections. Configure a Response Schema for structured JSON output, and attach the Mode ToolBlock for Plan and Execute modes.
- **External Agents:** Run **Claude Code**, **Codex**, **Pi**, **ACP** agents, and remote **A2A** agents alongside custom agents. Claude Code, Codex, and Pi can optionally use a Model Provider configured in Agw or keep their own local credentials.
- **A2A Protocol:** Expose Agw agents externally through standard A2A discovery and protocol endpoints.

### Project-Centered Workspace & Chat

- **Projects & Local Workspaces:** Bind each Project to a Server-visible directory (`Project.Workspace`). Browse files, edit source files in Desktop with Monaco, inspect Git diffs, and send line comments directly back to an agent.
- **Interactive Chat:** Send text with images, switch agents within the same conversation, approve tool calls according to the target's permission mode, and queue follow-up input while a turn is running.
- **Memory & Observability:** Persist User Memory and Project Memory across conversations. Inspect execution traces and token usage in the built-in dashboard, with optional OpenTelemetry export to Tempo or Jaeger.

### Orchestration, Events & Automation

- **Agentflows:** Build executable directed workflow graphs with Agents, nested Agentflows, Human Gates, Checkpoints, controlled cycles, and **Concurrent**, **Handoff**, **Group Chat**, and **Magentic** orchestration blocks.
- **Jobs & Events:** Schedule one-shot, interval, or Cron runs for Agents and Agentflows on top of `Agw.Events` (CloudEvents ingestion, Timer sources, subscriptions, delivery retries, and per-attempt history).
- **Notifications:** Deliver interactive alerts, human approval answers, and Desktop notification streams through `Agw.Notifications`.

### Extensions, Integrations & Clients

- **Integrations:** Create per-user Connections from built-in Integrations (OAuth 2.0, API Key, or AK/SK, including GitHub) and bind them to Agents and Projects.
- **Extensions:** Extend both Server and Desktop. Bundled extensions include Markdown (editor and preview), Git, Excalidraw, Image Viewer, Feishu, TaskPilot, Linear, and Desktop themes.
- **Clients & Multi-User Auth:** Access your Server from **Web**, **Electron Desktop** (Windows, macOS, Linux), and **Expo Mobile** (iOS, Android). Authenticate with an administrator password, named API Tokens, or OIDC/OAuth2 providers where each external account becomes an isolated local user.

## Clients & Screenshots

### Desktop

![Agw Desktop Conversations showing project tabs, chat history, and a weekly activity report](medias/desktop-conversations.png)

![Agw Desktop Appearance showing the Warm Minimalism theme in dark mode, font sizes, and a chat preview](medias/desktop-appearance.png)

### Mobile

<p align="center">
  <img src="medias/ios-conversations.png" alt="Project conversations on iOS" width="31%">
  <img src="medias/ios-chat.png" alt="Drafting a message in a new chat on iOS" width="31%">
  <img src="medias/ios-server-config.png" alt="Adding an Agw Server on iOS" width="31%">
</p>

## Common Workflows

### Multi-Agent Collaboration (Agentflow)

Connect specialized agents with human approval gates and resumable checkpoints:

```mermaid
flowchart LR
    research["Research Agent"] --> analysis["Analysis Agent"]
    analysis --> draft["Drafting Agent"]
    draft --> gate["Human Gate"]
    gate --> publish["Publish / Archive Agent"]
```

### Event-Driven & Scheduled Automation (Jobs)

Validate a task interactively in Chat, then automate it on a schedule or event trigger with full execution history:

```mermaid
flowchart LR
    trigger["Human / Cron / Event"] --> exec["Agent or Agentflow"]
    exec --> review["Human Review / Notification"]
    review --> record["Persisted Trace & History"]
```

Typical tasks include daily operational summaries, GitHub issue and pull request triage, periodic dependency or documentation checks, release note generation, and scheduled internal system updates.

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
- **Split Cluster (Control Plane + Data Plane):** Use `ghcr.io/zxyao145/agw-control-plane` and `ghcr.io/zxyao145/agw-data-plane` with PostgreSQL and Redis. See the [Deployment Guide](docs/4.Deployment.md), [`deploy/compose.cluster.yaml`](deploy/compose.cluster.yaml), [`deploy/nginx.split.conf.example`](deploy/nginx.split.conf.example), and [`deploy/k8s/`](deploy/k8s/README.md).

### 2. First Run

1. Open `http://localhost:30816/setup`.
2. Set the administrator password (8 to 256 characters). Direct `localhost` access needs only the password; access through a domain, reverse proxy, remote host, or container port mapping also requires the one-time Setup Code printed in the startup logs (`docker logs agw`).
3. Submit to migrate and seed the database and enter the application immediately.

For unattended deployments, inject `Setup__AdminPassword` as an environment variable. To reset a forgotten password, stop the Server and run `agw-server auth reset-password`.

### 3. Connect & Run Your First Task

1. **Sign in:** Web signs in with the administrator password or configured OIDC/OAuth2 provider. Desktop Full creates and stores its API Token in the OS credential store automatically. Desktop Client, Mobile, and automation scripts use named API Tokens created under **Settings → Server access** (`Authorization: Bearer agw_...`).
2. **Configure a model:** Add a Provider, Model, and Model Provider link (set each model's context window and max output tokens to the provider's actual limits).
3. **Create an agent:** Define a custom agent or connect an external agent, then attach Tools, MCP servers, Skills, or Integrations.
4. **Work in a Project:** Point a Project to a Server-visible directory (`Project.Workspace`), run tasks in Chat, and promote repeatable workflows to Agentflows and Jobs.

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

### Tech Stack

| Layer | Technologies |
| --- | --- |
| Backend | .NET 10, ASP.NET Core, SignalR, EF Core (SQLite & PostgreSQL), Microsoft Agent Framework (`Microsoft.Agents.AI`), MCP C# SDK, A2A .NET SDK, Serilog, OpenTelemetry |
| Web & Shared UI | Next.js 16 (App Router), React 19, Tailwind CSS 4, shadcn/ui (Radix UI), TanStack Query 5, React Flow, Monaco Editor |
| Desktop | Electron 44, Electron Forge, isolated Extension Host |
| Mobile | Expo SDK 57, Expo Router, React Native |
| Client Tooling | pnpm Workspace, Turborepo, oxlint, oxfmt |

### Configuration Essentials

Backend configuration follows the standard ASP.NET Core precedence chain over [`src/server/Agw.Host/appsettings.json`](src/server/Agw.Host/appsettings.json):

- `AgwDataDir`: Stores the database, `skills/`, and Data Protection `keys/` (defaults to `~/Library/Application Support/Agw` on macOS, `~/.local/share/agw` on Linux, `%LOCALAPPDATA%\Agw` on Windows, and `/data` in containers).
- `Database:Provider` & `Database:ConnectionString`: Supports `sqlite` (default) and `postgres`.
- `Execution:Provider`: Supports `InProcess` (default) and `Distributed` (requires PostgreSQL for database and lock; event stream uses PostgreSQL or Redis).
- `OpenTelemetry:OtlpEndpoint`: Blank by default; set to a collector URL to export traces, metrics, and logs.

See the [Deployment Guide](docs/4.Deployment.md) for split deployments, reverse proxies, OIDC/OAuth2 setup, ACP agent installation, backups, and upgrades.

## Development

### Prerequisites

- **.NET 10 SDK**
- **Node.js 26**
- **pnpm 12.5.1**
- Docker with Buildx (for container builds)

### Setup & Local Run

```bash
# Repository root
git config core.hooksPath .githooks
dotnet restore Agw.slnx
dotnet tool restore

# Client workspace
cd src
pnpm install
```

Run the backend (`http://localhost:30816`) and a client in separate terminals:

```bash
# Backend (repository root)
dotnet watch --project src/server/Agw.Standalone.Host

# Web (src/ — http://localhost:3001, proxies /api and /openapi to :30816)
pnpm dev:web

# Desktop (src/ — independent renderer on http://localhost:3000)
pnpm dev:desktop

# Mobile (src/ — also pnpm android:mobile / pnpm ios:mobile)
pnpm dev:mobile
```

### Verification

```bash
# Repository root
dotnet build Agw.slnx
dotnet test Agw.slnx
dotnet csharpier check .

# src/
pnpm build
pnpm lint
pnpm test
pnpm fmt:check
```

Run `pnpm gen:api` from `src/` after backend API contract changes, and `dotnet test tests/Agw.Architecture.Tests` after modifying project references, module boundaries, entities, or Behaviors. For focused tests, EF Core migrations, PostgreSQL integration suites, and release packaging (`publish.sh` and `pnpm release:desktop`), see the [Development Guide](docs/1.Development.md) and [Deployment Guide](docs/4.Deployment.md).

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
