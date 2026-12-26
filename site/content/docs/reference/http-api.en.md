---
title: "Management API"
description: "Authentication, the common response format, and API paths grouped by feature."
weight: 20
lastmod: 2026-12-26
translationKey: docs/reference/http-api
---

The management API reads and changes agents, Projects, Jobs, and other resources. This page helps you find an endpoint; the OpenAPI document of your running instance defines the complete fields. Starting an agent and streaming its reply uses SignalR; see [Call an agent from a script]({{< relref "/docs/examples/api-automation" >}}).

## Authentication

Automation uses an API Key:

```http
Authorization: Bearer agw_<your-token>
```

Requests run as the key's creator and reach only that user's resources. Another user's resource looks the same as one that does not exist.

Browsers use the sign-in Cookie. POST, PUT, and DELETE then also need the `requestToken` from `GET /api/auth/antiforgery` in the `X-CSRF-TOKEN` header. Requests with an API Key do not.

Managing API Keys and changing the administrator password require signing in to Web and cannot be done with an API Key.

## Response format

```json
{ "code": 0, "title": "OK", "data": {} }
```

| Field | Meaning |
| --- | --- |
| `code` | `0` for success, otherwise a 7-digit error code |
| `title` | A short description, or the error message on failure |
| `data` | The payload; may be absent on failure or when empty |
| `errors` | Reasons by field when validation fails |

On failure, the HTTP status matches the first three digits of the code; see [Error codes]({{< relref "/docs/reference/error-codes" >}}). Timestamps use RFC 3339 with a time zone.

Paged endpoints take `pageIndex` (starting at 1) and `pageSize`, and return `items`, `total`, `pageIndex`, and `pageSize`.

## Service status

| Endpoint | Purpose | Authentication |
| --- | --- | --- |
| `GET /api/health/live` | Whether the process is running | No |
| `GET /api/health/ready` | Whether it is initialized and reaches the database; 503 when not ready | No |
| `GET /api/server-info` | Server version, API major version, and initialization state | No |

## Endpoints by feature

| Feature | Paths |
| --- | --- |
| Agents | `/api/agents`, `/api/agents/paged` |
| Agent capabilities | `/api/agents/permission-capabilities`, `/api/agents/input-capabilities` |
| Agentflows | `/api/agentflows`, with `/revisions`, `/published`, and `/validate` |
| Projects | `/api/projects` |
| Conversations | `/api/projects/{projectId}/conversations`, messages at `/{conversationId}/messages` |
| Model providers | `/api/providers`, `/api/models`, `/api/model-providers` |
| Jobs | `/api/jobs/list`, `/create`, `/update`, `/enable`, `/delete`, `/runs/list` |
| Events | `/api/events/publish`, `/list`, `/chain` |
| Event sources | `/api/events/sources/list`, `/create`, `/update`, `/enable`, `/rotate-secret`, `/test` |
| Subscriptions and deliveries | `/api/events/subscriptions/*`, `/api/events/deliveries/*` |
| Webhook receiver | `POST /api/events/webhooks/receive?sourceId=`, authenticated by the source's secret or signature |
| Notifications | `/api/notifications/list`, `/read`, `/answer`, and live updates at `/stream` (SSE) |
| Skills | `/api/skills`, `/api/skills/paged` |
| Tool catalog | `/api/tools/catalog`, `/api/tools/detail` |
| MCP servers | `/api/mcp-tool-servers`, connection test at `/connect` |
| Integrations | `/api/integrations/plugins`, `/api/integrations/connections` |
| User memory | `/api/user-memories/paged` |
| Files and Git | `/api/files/*`, `/api/files/repositories/*` |
| Execution traces | `/api/execution-traces`, `/detail`, `/node` |
| Usage | `/api/dashboard/stats` |
| Server extensions | `/api/extensions` |

The execution trace list accepts only 10, 20, or 50 for `pageSize`.

## Full definitions

Start Standalone or Control Plane in the Development environment to open the OpenAPI document and Scalar reference page. Production does not serve them. See [Development setup]({{< relref "/docs/development/setup" >}}) to run from source.

APIs may change before 1.0. Recheck the fields your automation uses after upgrading the Server.

## Examples

Create a Project:

```bash
curl -s "$AGW_URL/api/projects" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"demo","workspace":"/work/demo"}'
```

List deliveries that gave up (`state` `6` means `Parked`):

```bash
curl -s "$AGW_URL/api/events/deliveries/list?state=6" \
  -H "Authorization: Bearer $AGW_TOKEN" \
  | jq '.data.items[] | {id, attempt, lastError}'
```

## Implementation and references

- [API client types](https://github.com/zxyao145/agw/tree/main/src/clients/packages/api)
- [Authentication](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Auth/README.md)
