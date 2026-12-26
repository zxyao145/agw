---
title: "Standalone and Docker"
description: "Run a Standalone Server with its bundled Web UI."
weight: 10
lastmod: 2026-12-26
translationKey: docs/operations/standalone
---

Standalone provides management pages, conversations, and scheduled jobs in one Server. It suits a local trial or a single host. Defaults use SQLite for storage and run tasks in the Server process, without a separate database service.

Use the Docker image, or build a Portable Server for your operating system and processor. Both include Web. Start with local access, then configure directory mounts and remote access as needed.

## Local Docker trial

```bash
docker run -d --name agw \
  --restart unless-stopped \
  -p 127.0.0.1:30816:8080 \
  -v agw-data:/data \
  ghcr.io/zxyao145/agw:latest
```

Open `http://localhost:30816/setup` and initialize. Through a Docker port mapping, the container does not see a loopback source address, so Setup asks for the one-time Setup Code; find “Agw remote setup code” in the startup log with `docker logs agw`. The image includes static Web assets, so the browser connects directly to Server. `latest` is convenient for evaluation; use a fixed release tag for a maintained deployment.

To access host projects, add an explicit bind mount and configure its container-side path as Project Workspace. Do not confuse a host path with the path visible inside the container.

## Mount project directories

This example mounts `/home/me/projects` from the host as `/work` in the container. Then enter `/work/<project>` as the Project's **Primary directory**:

```bash
docker run -d --name agw \
  --restart unless-stopped \
  -p 127.0.0.1:30816:8080 \
  -v agw-data:/data \
  -v /home/me/projects:/work \
  ghcr.io/zxyao145/agw:<version>
```

The container runs as a non-root account. If agents should modify files, that account needs write access to the host directory. To check:

```bash
docker exec agw id
docker exec agw sh -c 'touch /work/.agw-write-test && rm /work/.agw-write-test && echo writable'
```

The form's default workspace `~/.agw/...` lives in the container's own file system and is lost when the container is removed. With Docker, always choose a mounted directory.

## Update a Docker deployment

1. Back up the data volume; see [Backups and upgrades]({{< relref "/docs/operations/backup" >}}).
2. Pull the new version: `docker pull ghcr.io/zxyao145/agw:<new-version>`.
3. Stop and remove the old container: `docker stop agw && docker rm agw`. Data stays in the `agw-data` volume.
4. Run it again with the same options and the new tag. The Server updates the database schema on startup.
5. Check that `http://localhost:30816/api/health/ready` returns 200, then run a small task.

## Portable Server

Portable Server is not attached to Releases. Build it from the repository root, for example:

```bash
PUBLISH_MODE=portable APP_VERSION=0.1.0 RIDS=linux-x64 ./publish.sh
```

The output lands in `artifacts/publish/portable/agw-server-<version>-<RID>/`, along with a matching archive. Start it from that directory:

```bash
./agw-server serve
```

On Windows, use `agw-server.exe serve`. The default listener is `http://127.0.0.1:30816`; override it with `ASPNETCORE_URLS` when needed. Without `ASPNETCORE_URLS`, if port 30816 is busy, Server picks a random free local port and records the actual address in `<AgwDataDir>/runtime/server.json`. Verify local Setup, Web, and a conversation before configuring remote access.

## Storage and networking

Docker uses `/data` for data. By default, `AgwLogDir` resolves to `<AgwDataDir>/logs` (`/data/logs` inside the container volume); if you configure a separate `AgwLogDir`, mount that path separately. Project workspaces are also independent of the data volume.

Official container images omit external CLIs and Node.js/uv runtimes for ACP registry agents or the Feishu Server extension; install them in a derived image when needed. See [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}).

Remote hosting requires correct AllowedHosts, trusted proxies, HTTPS, and WebSocket forwarding. The repository Compose example includes domain and proxy settings; replace them with actual environment values. See [Backup and upgrades]({{< relref "/docs/operations/backup" >}}) for the complete persistence set.

## Use a domain and HTTPS

Keep AGW on a loopback address and let a reverse proxy handle HTTPS. With Caddy a few lines are enough; it obtains the certificate and supports WebSocket automatically:

```text
agw.example.com {
    reverse_proxy 127.0.0.1:30816
}
```

Configure AGW to match:

| Setting | Value |
| --- | --- |
| `AllowedHosts` | `agw.example.com` |
| `ReverseProxy__TrustedProxies__0` | The proxy's IP. No change is needed when both run directly on the same host; when AGW runs in Docker, use the gateway address the container sees |
| `Integrations__OAuth__PublicBaseUrl` | `https://agw.example.com`, needed for integrations such as GitHub |

AGW needs its own domain and cannot run under a subpath such as `/agw`. For Nginx, start from [nginx.conf.example](https://github.com/zxyao145/agw/blob/main/deploy/nginx.conf.example), which forwards WebSocket and keeps query strings out of the logs.

Before opening access, go through the checklist in [Security and permission boundaries]({{< relref "/docs/operations/security" >}}).

## Implementation and references

- [Compose example](https://github.com/zxyao145/agw/blob/main/deploy/compose.yaml)
- [Deployment](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
