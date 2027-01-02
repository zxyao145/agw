---
title: "Server extensions and ACP hosts"
description: "Install Server extensions, configure ACP registry agents, and manage host runtime dependencies."
weight: 35
lastmod: 2026-11-29
translationKey: docs/operations/extensions
---

Server extensions add APIs, event handlers, notification channels, Skills, and Desktop views to AGW Hosts. ACP registry agents install external agent binaries or runtimes on execution Hosts.

## Server extensions

### Online management on a single Standalone instance

As an administrator, open **System → Server extensions** in Web or **Settings → Extensions → Marketplace → Server management** in Desktop. In **Source**, use the official index at `https://agw-ai.dev/marketplace/v1/index.json` or enter the URL of a trusted mirror. For a private source, use HTTPS and enter a Bearer token. The Server stores the protected token and sends it only to the index origin. Changing the URL clears the previous token.

The index advertises an `ExtensionCatalog/1.0.0` resource. Each catalog entry links to a version list through `versionsUrl`. A release supplies `packageUrl`, the ZIP size in bytes, `sha256` for the full ZIP, and `releaseHash` for the raw manifest. Resolve relative links against the document that contains them. A static web server can host all of these files. Server caches the catalog and filters it locally.

Review the source before installing. Extensions run inside the Server process. Choose a version in **Marketplace** and confirm installation to enable it immediately. Keep `AgwDataDir` on persistent storage. After a restart, Server can retrieve a missing archive from the original source using the recorded version and digest.

- **Adopt a manual installation.** Select the installed version. Server compares the ID, version, manifest, and files. After confirmation, it manages future updates and ignores the original directory, including after uninstall. The external directory stays intact.
- **Switch sources.** The new source must provide an identical ZIP for the current version. Confirm the change for each installed extension before upgrading it.
- **Upgrade.** Finish any reported tasks, including approvals, and retry manually. Only the selected extension pauses during the switch. Confirm possible database changes before continuing. If the new schema prevents the old release from starting, install a compatible release or restore a backup.
- **Uninstall.** The default keeps settings, database tables and data files for reinstallation. Confirm permanent deletion separately to remove Server-managed data for all users. This leaves backups, external services and client storage untouched.

### Manual deployment and multiple Hosts

Stop every participating Host before changing extension files manually. Deployments with separate Control Plane and Data Plane Hosts use this procedure.

Each extension lives in its own immediate subdirectory under `Extensions:Directory` (default `./Extensions`, relative to the Server executable directory) with `manifest.json` at its root and every declared file present. In split deployments, give every Host the same extension directory contents.

```json
{
  "Extensions": {
    "Directory": "./Extensions",
    "PublicBaseUrl": "https://agw.example.com"
  }
}
```

### Enable and manage extensions

1. Stop all Hosts, copy or update the extension folder under `Extensions:Directory`, and start the Hosts. Each Host scans the directory once at startup and builds an immutable local snapshot; missing directories start with an empty catalog, and invalid manifests or file digests fail startup.
2. Sign in to Web as an administrator and open **System → Server extensions** (`/extensions`) to inspect discovered versions and the current Host's runtime state.
3. Enable the extension. New extensions start disabled. Enablement is stored globally in the `setting` table (`extensions.enabled.<id>`) and applies across Hosts, while runtime state and errors remain local to each Host.

Disabled or removed extension directories retain their enablement settings, extension business tables, migration history, and data directories. Enabled extensions provide their registered Skills automatically during capability composition without importing them on the Skills page.

### Workspace extensions

Server packages under `src/extensions/` include the following extensions.

- **Linear** (`@agw/extension-linear`) provides access to Linear issues, projects and comments.

- **TaskPilot** (`@agw/extension-taskpilot`): turns subscribed events into user-owned matters and rounds, manages GitHub pull request deliveries using the user's GitHub Connection, and exposes a Desktop view. Build from `src` with `pnpm --filter @agw/extension-taskpilot build`.
- **Feishu** (`@agw/extension-feishu`): connects Feishu notifications and identity binding. Build from `src` with `pnpm --filter @agw/extension-feishu build`. Hosts running Feishu require Node.js available on `PATH` as `node` for its SDK worker, and require `Extensions:PublicBaseUrl` to be set to the browser-accessible HTTPS base URL (loopback HTTP is accepted in local development).

## ACP registry agents

An ACP Agent runs on the execution Host (`Standalone` or `Data Plane`). `acp` is a subcommand of the Server executable; invoke it through the Server binary or `dotnet run`, since there is no standalone `acp` program on `PATH`. Run the install command under the same operating-system account and with the same `AgwDataDir` or `AcpAgents:InstallRoot` (default `{AgwDataDir}/acp-agents`; explicit values must be absolute paths) as the running Server.

Invoke `acp install <agentId> [<agentId> ...]` according to your deployment method:

- **Published Standalone Server** (from the directory containing `agw-server`; on Windows use `agw-server.exe`):

```bash
./agw-server acp install goose codex-acp
```

- **Published Data Plane Host** (from the directory containing `agw-data-plane`):

```bash
./agw-data-plane acp install goose codex-acp
```

- **Running from repository source** (from the repository root; use `src/server/Agw.DataPlane.Host` for Data Plane):

```bash
dotnet run --project src/server/Agw.Standalone.Host -- acp install goose codex-acp
```

To use a custom installation directory, pass the same `--AcpAgents:InstallRoot=<absolute-path>` to both the install command and the Server startup arguments.

Official container images omit Node.js and `uv`. For `npx` or `uvx` ACP distributions, install Node.js or `uv` in a derived execution image and install the agent packages at build time, passing `--AcpAgents:InstallRoot=/opt/agw/acp-agents` to both the installer and the container command (for a Standalone image, use `ghcr.io/zxyao145/agw:<version>` and `./agw-server`):

```dockerfile
FROM ghcr.io/zxyao145/agw-data-plane:<version>
USER root
RUN apt-get update && apt-get install -y --no-install-recommends nodejs npm \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/agw/acp-agents && chown "$APP_UID:$APP_UID" /opt/agw/acp-agents
USER $APP_UID
RUN ./agw-data-plane acp install goose codex-acp --AcpAgents:InstallRoot=/opt/agw/acp-agents
CMD ["--AcpAgents:InstallRoot=/opt/agw/acp-agents"]
```

In Distributed mode, deploy the identical derived image to every Data Plane replica, use `FullAccess`, and mount the agent's own session storage at the same shared path across replicas (for example `CODEX_HOME=/shared/agw-acp/codex`).

## Implementation and references

- [Deployment guide]({{< relref "/docs/operations/configuration" >}})
- [Server extension SDK](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Extensions.Sdk/README.md)
- [TaskPilot extension](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/README.md)
- [Feishu extension](https://github.com/zxyao145/agw/blob/main/src/extensions/feishu/README.md)
- [ACP deployment configuration](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
