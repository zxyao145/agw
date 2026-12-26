---
title: "Operations"
description: "Run, configure, and maintain a self-hosted instance."
weight: 30
lastmod: 2026-12-26
translationKey: docs/operations/_index
icon: fa-solid fa-server
---

This chapter is for people installing and maintaining Server. Start with Standalone; read split deployment when management and execution need separate services.

- [Standalone and Docker]({{< relref "/docs/operations/standalone" >}}): start Server, persist data, and mount workspaces.
- [Split deployment]({{< relref "/docs/operations/split" >}}): prepare shared services and route requests to each role.
- [Configuration and authentication]({{< relref "/docs/operations/configuration" >}}): find settings, defaults, and when changes apply.
- [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}): install Server extensions and host-side ACP registry agents.
- [Security and permission boundaries]({{< relref "/docs/operations/security" >}}): understand what agents can reach and check before exposing the service.
- [Monitoring and tracing]({{< relref "/docs/operations/monitoring" >}}): health checks, OpenTelemetry, and trace backends.
- [Backups and upgrades]({{< relref "/docs/operations/backup" >}}): preserve databases, keys, and files, then verify restoration.
- [Troubleshooting]({{< relref "/docs/operations/troubleshooting" >}}): narrow down a failure by its symptoms.
