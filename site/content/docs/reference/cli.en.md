---
title: "Server command line"
description: "Commands to start the Server, pass settings, reset the administrator password, and install ACP agents."
weight: 30
lastmod: 2026-12-26
translationKey: docs/reference/cli
---

Run these commands in the directory that contains the Server program. Windows uses `agw-server.exe`; split deployments use `agw-control-plane` or `agw-data-plane`. Use the same operating system account that runs the Server, so that the data directory and settings match.

## Start

```bash
./agw-server serve
```

It listens on `http://127.0.0.1:30816` by default. When that port is taken and no address is set, it picks a free port and writes it to `<AgwDataDir>/runtime/server.json`.

Any setting can be passed as an argument, which overrides environment variables and configuration files:

```bash
./agw-server serve \
  --AgwDataDir=/srv/agw \
  --AgwLogDir=/var/log/agw \
  --urls http://127.0.0.1:30816
```

Keep passwords and keys off the command line, where other users may see them in the process list. Supply them through environment variables or secrets.

## Reset the administrator password

Stop the Server, then run:

```bash
./agw-server auth reset-password
```

In a split deployment, run it with `agw-control-plane`. Enter a new password of 12–256 characters when prompted. Existing Web sign-ins become invalid; API Keys are unaffected. With a non-default database or data directory, supply the same settings through environment variables or configuration files.

With Docker, run a temporary container on the same volume:

```bash
docker stop agw
docker run --rm -it -v agw-data:/data --entrypoint ./agw-server \
  ghcr.io/zxyao145/agw:latest auth reset-password
docker start agw
```

Use the same image version as your deployment.

## Install ACP agents

```bash
./agw-server acp install goose codex-acp
```

One command can install several agents from the ACP Registry. Versions already present are reported as `already installed`. For a custom directory, pass the same `--AcpAgents:InstallRoot=<absolute path>` to the install command and to the Server. See [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}) for runtime requirements and containers.

## Exit codes and startup errors

| Command | Exit code | Meaning |
| --- | --- | --- |
| `serve` | `1` | Startup failed |
| `auth reset-password` | `2` | The database is not initialized, or the password length is invalid |
| `acp install` | `1` | Unknown agent ID, or the download or installation failed |

When startup fails, the Server writes one JSON line to standard error:

```json
{"event":"server-startup-failed","stage":"Directories","hostProfile":"Standalone","path":"/srv/agw/logs","message":"The file '/srv/agw/logs' already exists.","exitCode":1}
```

See [Logs and troubleshooting]({{< relref "/docs/operations/troubleshooting" >}}) for each stage and what to do.

## Implementation and references

- [Server command](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Host/ServerCommand.cs)
- [ACP install command](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents/ExternalAgents/Acp/AcpCommand.cs)
