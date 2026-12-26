---
title: "Error codes"
description: "How 7-digit error codes are formed, and the causes and fixes for common errors."
weight: 50
lastmod: 2026-12-26
translationKey: docs/reference/error-codes
---

The APIs and execution connection report errors as 7-digit numbers: the first three digits are the HTTP status and the last four are a sequence number. For example, `4090021` is error 21 under status 409. Programs should branch on the code, since the text in `title` may change between versions.

This page covers common errors that users can act on. See the [source](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Shared/Exceptions/ErrorCodes.cs) for the complete list.

## Requests and authentication

| Code | Meaning | What to do |
| --- | --- | --- |
| `4000001` | Invalid parameters | Read the reason in `errors` or `title` |
| `4000025` | Invalid page size | Use a `pageSize` the endpoint allows |
| `4010003` | Authentication required | Check the API Key or sign in again |
| `4010004` | Wrong administrator password | Check it, or [reset]({{< relref "/docs/reference/cli" >}}) it if forgotten |
| `4010006` | Webhook authentication failed | Check the secret, signature header, and timestamp |
| `4030002` | Sign in to Web for this operation | Tasks such as managing API Keys cannot use an API Key |
| `4030004` | Administrator required | Use the administrator account |
| `4290001` | Too many sign-in attempts | Sign-in pauses after 5 failures from one source within 15 minutes; try later |
| `5030002` | The Server is not initialized or cannot read authentication state | Complete Setup and check the database connection |

## Execution and conversations

| Code | Meaning | What to do |
| --- | --- | --- |
| `4090021` | The previous turn is still running | Wait for it or interrupt it |
| `4090019` | The conversation changed or is running | Retry after execution ends |
| `4000079` | The target does not accept input while running | Use Queue |
| `4090036` | The turn to steer has ended | Send it as a new message |
| `4090037` | Too many inputs are waiting for delivery | Wait for delivery; the default limit is 8 |
| `4030003` | The tool is unavailable in Plan mode | Switch to Execute |
| `4030006` | Shell commands must not access files | Configure File Access for the agent |
| `5000005` | The agent could not be created | Check the Model Provider, credentials, and external CLI installation |
| `5000011` | Execution failed | Inspect the steps under **Overview → Trace** |
| `5030001` | Distributed execution is unavailable | Check the PostgreSQL connection |

## Agents and Agentflows

| Code | Meaning | What to do |
| --- | --- | --- |
| `4000035` | A custom agent has no Model Provider | Select one |
| `4090018` | The agent is used by an Agentflow or Job | Remove the reference before deleting |
| `4000080` | The Agentflow definition has problems | See the editor's **Problems** panel |
| `4090038` | A newer revision was saved elsewhere | Open the latest revision and redo the change |
| `4090039` | The Agentflow has no published revision | Click **Publish** |
| `4090040` | The revision is used by an execution or checkpoint | Wait for it to end, or clear the related conversations |

## Files and Git

| Code | Meaning | What to do |
| --- | --- | --- |
| `4030005` | The path is outside the allowed directories | Check the Project's primary and additional directories |
| `4090024` | The file changed after it was read | Reload before editing |
| `4130001` | The file exceeds 100 MiB | Transfer it another way |
| `4090025` | The repository state does not allow this | Handle uncommitted changes or an ongoing merge |
| `4090026` | The changes conflict; nothing was modified | Resolve the conflict by hand |
| `5010008` | Git on the Server is too old | Install Git 2.40 or later |
| `5020006` | The remote Git operation failed | Check the network, proxy, and credentials |

## Models, Skills, and integrations

| Code | Meaning | What to do |
| --- | --- | --- |
| `4000066` | Fetching models needs an API Key | Enable a credential in Auth Configs |
| `5020003` | Fetching models failed | Check the address and protocol type |
| `4090011` | The Model Provider is in use | Change the agents that reference it |
| `4000019` | The Skill archive has no `SKILL.md` | Check the ZIP layout |
| `4090013` | The remote Skill's name changed | Edit and save the Skill |
| `5020004` | The remote Skill could not be downloaded | Make sure the Server can fetch it without sign-in |
| `4090008` | The integration alias exists | Choose another Alias |
| `5000016` | The integration credential is unavailable | Authorize again; after a migration, check that `keys/` was kept |
| `5000023` | Encrypted data cannot be read | Restore the Data Protection keys that match the database |

## External agents

| Code | Meaning | What to do |
| --- | --- | --- |
| `5020014` | The ACP agent is not installed | Run [`acp install`]({{< relref "/docs/reference/cli" >}}) on the execution host |
| `5020015` | The ACP agent could not start | Check the command, `PATH`, and runtime dependencies |
| `5020016` | The ACP agent needs sign-in | Sign in as the Server's account or set environment variables |
| `5040002` | The ACP agent timed out | Test the agent on its own; adjust timeouts if needed |
| `5020008` | The A2A Agent Card could not be read | Check the URL and network |
| `5020011` | The remote A2A agent rejected the credentials | Update the header credentials for that origin |

## Events and extensions

| Code | Meaning | What to do |
| --- | --- | --- |
| `4030010` | The event type is reserved | Avoid types starting with `agw.` |
| `4130002` | The event is too large | Send only the fields you need; the default limit is 256 KiB |
| `4090034` | The source is managed by a Job | Change it on the Jobs page |
| `4090035` | The source name is taken | Choose another name |
| `5020007` | HTTP polling failed | Check the address, authentication, and format; `/api/events/sources/test` performs a trial run |
| `5030004` | Event transport is unavailable | Check Redis in a split deployment |
| `4000077` | The extension package is invalid | Get the complete package again and verify its checksum |
| `5000032` | The extension could not be loaded | Check the Server logs and the extension's requirements |

When reporting a problem, include the error code, the time, and the Server version. `TraceId` in the logs helps locate the same request.
