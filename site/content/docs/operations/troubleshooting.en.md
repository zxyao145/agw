---
title: "Logs and troubleshooting"
description: "Diagnose connection, authentication, model, file, and execution failures."
weight: 50
lastmod: 2026-12-26
translationKey: docs/operations/troubleshooting
---

First locate the failing step: opening the page, signing in, calling a model, or using files and tools. Reproduce the problem with a small task so that each check narrows the cause.

Record the Server, Project, conversation, and time, then inspect the matching logs. In a split deployment, check Control Plane for management problems and Data Plane for execution problems.

## Diagnostic order

| Symptom | Check first |
| --- | --- |
| UI unavailable | Listener, port, container mapping, proxy target |
| Setup fails | Database connection, writable directories, remote Setup Code |
| Login or API Key fails | Actual Server, revoked API Key, database auth state |
| Third-party sign-in fails | `Auth:Oidc:PublicBaseUrl`, the callback URL registered at the provider, client credentials, Server-to-provider network |
| No agent response | Model Provider, model ID, credentials, pending approval/input |
| CLI cannot start | Execution-node executable, account, environment |
| Files missing | Selected root, Server path, mounts, permissions |
| Job does not run | Enablement, future timestamp, UTC Cron, valid target, logs |
| Wrong state after disconnect | Conversation selection, WebSocket proxy, background execution; in InProcess mode, running conversations show Interrupted after a Server restart and do not continue |

## Example: the page opens but the agent does not reply

1. Check whether Chat is waiting for approval or information, and respond if needed.
2. Send a plain text question through the same model connection. If it fails, check the API endpoint, model ID, and credentials.
3. If text works but a tool task fails, check tool bindings, directories, and host permissions.
4. In split deployments, a working management page with a failed chat connection suggests checking that `/api/hubs/exec` routes to Data Plane and supports WebSocket.
5. Find the specific error in Server logs at the recorded time. Repeat the same small task after the fix.

This sequence separates model, tool, and connection failures without changing several settings at once.

## The Server does not start

When startup fails, the Server writes one JSON line to standard error. `stage` names the failing stage, `path` the related path, and `message` the reason. With Docker, use `docker logs agw`.

| `stage` | Common causes |
| --- | --- |
| `Configuration` | A configuration file is not valid JSON, or an argument is malformed |
| `DataPaths` | The data directory setting is invalid, or both the default and an earlier directory exist and `AgwDataDir` must be set explicitly |
| `Directories` | No write permission, or a file already exists at that location |
| `Logger` | The log directory is not writable, or the Serilog configuration is wrong |
| `Deployment` | The combination is not allowed, such as Distributed with SQLite |
| `Database` | The SQLite file is on network storage or not accessible |
| `HostStart` | Database connection or migration failure, a busy port, or a failed extension check |

SQLite databases must be on a local file system. Do not place them on NFS, SMB, or other network storage.

## Collect information about a failed task

1. Note the error code and look it up in [Error codes]({{< relref "/docs/reference/error-codes" >}}).
2. Open the run in **Overview → Trace** and find the failing step; see [Usage and execution traces]({{< relref "/docs/guides/observability" >}}).
3. Copy the Trace ID and search `agw-info-*.log` for the same execution.
4. For tasks started by an event or Job, also check errors and attempts in **Events → Deliveries**.

## Third-party sign-in failures

A failed sign-in returns the browser to the sign-in page with `error=oidc-<category>` in the URL; Desktop shows a message in the Server profile. Pair that category with the `Agw.Auth.Oidc` log, which records the provider, client, failing stage, failure category, and TraceId.

| Category | Usual cause |
| --- | --- |
| `provider-unavailable`, `provider-timeout` | Server cannot reach the provider: network, outbound proxy, or firewall |
| `provider-rejected` | The provider was reached, but its OAuth2 user information endpoint returned an error status: check `UserInfoEndpoint`, `Scopes`, and token permissions |
| `protocol-rejected` | The OIDC provider returned a protocol error: client ID, secret, or registered callback URL does not match |
| `invalid-state`, `invalid-nonce` | Callback validation failed: the browser origin differs from `PublicBaseUrl`, or validation Cookies were blocked |
| `invalid-token` | Token validation failed: Authority, issuer, audience, or signing-key URL does not match |
| `protocol-validation-failed` | Any other protocol failure, including a rejected OAuth2 token exchange: check the client ID, secret, and callback URL first |
| `provisioning-failed`, `grant-creation-failed`, `session-creation-failed` | Local completion failed: check the database connection and applied migrations first |
| `authorization-denied` | The user cancelled authorization at the provider |

Do not work around a failure by disabling issuer, audience, signature, state, nonce, or PKCE validation. A reverse proxy must preserve the original scheme and host; otherwise the callback arrives on a different origin. When reporting a problem, exclude authentication query strings and complete provider responses.

## Logs and telemetry

`AgwLogDir` defaults to `<AgwDataDir>/logs`, for example `~/Library/Application Support/Agw/logs` on macOS. General, error, and role logs are `agw-info-*.log`, `agw-error-*.log`, and `application-{role}-*.log`. Inspect the relevant role's logs in split deployments. Configure `OpenTelemetry:OtlpEndpoint` for centralized telemetry. Blank or missing values disable OpenTelemetry tracing, metrics, and log export.

History uses Interval batch writes. The Host template sets `ConversationHistory:FlushIntervalSeconds` to 10 seconds; omitted configuration falls back to five seconds. Live output and committed history can differ temporarily.

## Web development proxy

Web development runs on `3001`, with backend default `30816`. Proxy target precedence is `BACKEND_API_BASE_URL`, then `NEXT_PUBLIC_API_BASE_URL`, then the local default. Static export does not use the Next.js proxy; Server or ingress must supply same-origin routing.

After a fix, repeat the small failing task and verify both UI state and logs. When reporting an issue, include version, deployment method, reproduction steps, and sanitized errors, without real API Keys or complete OAuth responses.

## Implementation and references

- [Execution persistence](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents.Execution/Persistence/README.md)
- [Host settings](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Host/appsettings.json)
- [Deployment](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
