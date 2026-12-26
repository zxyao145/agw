---
title: "Architecture and module boundaries"
description: "Understand the modular monolith, data ownership, and client package responsibilities."
weight: 20
lastmod: 2026-12-26
translationKey: docs/development/architecture
---

Prerequisite: a working source setup. Identify the business owner of a use case before tracing cross-module capabilities through Contracts.

## Backend organization

AGW is a modular monolith. `Agw.Host` supplies shared hosting; Control Plane, Data Plane, and Standalone compose the modules they need. Business modules follow `Api → Application → Domain ← Infrastructure`, creating only necessary layers.

```mermaid
flowchart LR
    API[Api] --> APP[Application]
    APP --> DOMAIN[Domain]
    INFRA[Infrastructure] --> DOMAIN
```

| Layer | Responsibility | What to inspect |
| --- | --- | --- |
| Api | Receive requests and return responses | Routes, inputs, and outputs |
| Application | Complete a business operation | Authorization, queries, transactions, and call order |
| Domain | Hold business data and express rules | Entities, Behaviors, and DomainServices |
| Infrastructure | Connect databases and external systems | Persistence and concrete adapters |

Domain entities hold state. A Behavior handles rules within one Aggregate, while a DomainService handles rules that need facts beyond it. Application loads data, coordinates these calls, and persists changes. Ordinary CRUD stays in Application without creating a Behavior for every entity.

## Find a module by feature

The source is under `src/server/`:

| Module | Responsibility |
| --- | --- |
| `Agw.Agents` | Agents, Agentflows, and MCP server definitions |
| `Agw.Agents.Execution` | Turn execution, SignalR, approvals, and checkpoints |
| `Agw.Projects` | Projects, conversations, history, and execution traces |
| `Agw.Events` | Event sources, subscriptions, deliveries, and schedules |
| `Agw.Jobs` | Job API and the `agw-job` Skill; Events owns the timers |
| `Agw.Notifications` | Notices, questions, and channel dispatch |
| `Agw.Tools` | Built-in tools, ToolBlocks, and user memory |
| `Agw.Skills` | Local, Remote, and built-in Skills |
| `Agw.Integrations` | Integration catalog, OAuth, and Connections |
| `Agw.Providers` | Providers, Models, and Model Providers |
| `Agw.Files` | File browsing, search, and Git operations |
| `Agw.Auth` | Sign-in, API Keys, and the current user |
| `Agw.Setup` | First-run initialization |
| `Agw.Extensions` | Loading and managing Server extensions |
| `Agw.A2A` | A2A server |

`Agw.Data` holds all entity types, `Agw.Infrastructure` implements database access, and `Agw.Host` composes the modules. Projects ending in `.Contracts` contain only the interfaces and data types that other modules use.

## Data ownership

Each table has one owning module. Sharing entity types and a database does not permit direct access to another module’s tables; use that module’s published interfaces.

Each module that owns tables declares its persistence interface `I<Module>DbContext` in `Application/Persistence`. The ten modules are Agents, Auth, Events, Integrations, Notifications, Projects, Providers, Settings, Skills, and Tools. Files, Setup, A2A, Jobs, and Extensions own no core `AgwDbContext` tables and have no such interface (Server extensions with their own databases use isolated `ExtensionDbContext` instances via `Agw.Extensions.Sdk.EntityFrameworkCore`). Within a request, one `AgwDbContext` instance implements these interfaces. Modules share database resources while limiting the data each can access. Cross-module calls use Contracts, and approved Infrastructure adapters handle cross-module transactions.

`Agw.Agents.Execution → Agw.Agents` is one-way; both assemblies belong to the Agents module. Selective DDD for Agentflows does not extend to ordinary CRUD modules.

## Example: updating an Agentflow

Api receives the request. Application checks access and loads the flow with its revisions, nodes, and edges. Policy validates the proposed graph and returns a Decision. Behavior applies valid changes to the loaded objects, then Application saves them as an immutable revision.

For edge rules, inspect the Agentflow Policy and Topology. For authorization or loading and saving order, inspect Application. For database implementation, inspect Infrastructure. This separates business rules from network and storage details and makes them easier to test independently.

## Clients

Web and Desktop own independent route shells and builds under `src/clients/`. Business packages live in `src/clients/packages`, and bundled extensions live in `src/extensions/`, sharing one pnpm/Turborepo workspace rooted at `src`. `@agw/execution-types` and `@agw/execution-core` hold transport-neutral execution messages, commands, and stream merging; `chat-core` owns message semantics, `chat-runtime` owns execution connections and state (`ChatHttpClient`), and `chat` owns DOM rendering (`react-markdown` in Web; `@agw/chat/markdown-tiptap` in Desktop). `@agw/code-view` wraps Monaco for Files and diffs; `@agw/events`, `@agw/notifications`, and `@agw/server-extensions` supply Event Center, Notification Center, and Server extension management UIs. Desktop runs extensions out-of-process via `ExtensionHost` and `@agw/extension-sdk`. Mobile uses `chat-native` and RN-safe packages rather than DOM packages.

Identify the owning module and public entry point before adding a feature. Run `pnpm test:boundaries` and the backend architecture tests, `dotnet test tests/Agw.Architecture.Tests`, after boundary changes.

## Implementation and references

- [Architecture](https://github.com/zxyao145/agw/blob/main/docs/2.Architecture.md)
- [Module organization](https://github.com/zxyao145/agw/blob/main/docs/human/4.module-organization.md)
