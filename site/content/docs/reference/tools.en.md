---
title: "Built-in tools"
description: "ToolBlocks and standalone tools available to custom agents, with the permissions they need."
weight: 10
lastmod: 2026-12-26
translationKey: docs/reference/tools
---

This page lists the tools AGW offers to custom agents. See [Tools and Skills]({{< relref "/docs/guides/tools-skills" >}}) for how to select and bind them. External agents use the tools in their own environment instead.

## What permissions mean

Each tool declares one permission, which decides whether a call needs approval:

| Permission | Meaning |
| --- | --- |
| `none` | Affects only the current conversation, with no external access |
| `readOnly` | Reads information |
| `write` | Changes files, memory, or external state |
| `execute` | Runs commands |

The “Plan” column shows whether the tool works in Plan mode; see [Plan and Execute modes]({{< relref "/docs/features/plan-execute" >}}). See [Tool approval]({{< relref "/docs/features/tool-approval" >}}) for the approval rules.

## ToolBlocks

A ToolBlock is selected as a whole.

### File Readonly Access

Reads files in the Project workspace. Available on agents and Projects.

| Tool | Effect | Permission | Plan |
| --- | --- | --- | --- |
| `file_access_read` | Read a file | `readOnly` | Yes |
| `file_access_read_lines` | Read selected lines | `readOnly` | Yes |
| `file_access_ls` | List a directory | `readOnly` | Yes |
| `file_access_grep` | Search with a case-insensitive regular expression | `readOnly` | Yes |

### File Access

Includes all the read tools above and adds modification. Choose File Readonly Access when reading is enough.

| Tool | Effect | Permission | Plan |
| --- | --- | --- | --- |
| `file_access_write` | Write a file | `write` | No |
| `file_access_replace` | Replace text in a file | `write` | No |
| `file_access_replace_lines` | Replace selected lines | `write` | No |
| `file_access_delete` | Delete a file | `write` | No |

### Todo

Records and tracks to-do items during a task. Available on agents and Projects.

| Tools | Permission | Plan |
| --- | --- | --- |
| `todos_add`, `todos_complete`, `todos_remove` | `none` | Yes |
| `todos_get_remaining`, `todos_get_all` | `readOnly` | Yes |

### Mode

Reads and switches between Plan and Execute. Available on agents and Projects.

| Tool | Permission | Plan |
| --- | --- | --- |
| `mode_get` | `readOnly` | Yes |
| `mode_set` | `none`; switching asks the user to confirm | Yes |

### User Memory

Memory of the current user across Projects. Available on agents and Projects.

| Tools | Permission | Plan |
| --- | --- | --- |
| `user_memory_list`, `user_memory_read` | `readOnly` | Yes |
| `user_memory_write`, `user_memory_delete` | `write` | No |

### Project Memory

Memory of the current Project, stored in the database or the primary directory; see [Memory]({{< relref "/docs/features/memory" >}}). Available on agents and Projects.

| Tools | Permission | Plan |
| --- | --- | --- |
| `project_memory_ls`, `project_memory_read`, `project_memory_grep` | `readOnly` | Yes |
| `project_memory_write`, `project_memory_replace`, `project_memory_replace_lines`, `project_memory_delete` | `write` | No |

### Background Agents

Hands subtasks to other agents in the background and collects the results. Available on agents only; choose the permitted agents under **Allowed delegation targets**.

| Tool | Effect | Permission | Plan |
| --- | --- | --- | --- |
| `background_agents_start_task` | Start a task and return its ID | `readOnly` | No |
| `background_agents_wait_for_first_completion` | Wait until one of the tasks completes | `readOnly` | No |
| `background_agents_get_task_results` | Read one task's result or status | `readOnly` | Yes |
| `background_agents_get_all_tasks` | List all tasks | `readOnly` | Yes |
| `background_agents_continue_task` | Send more input to a finished task | `readOnly` | No |
| `background_agents_clear_completed_task` | Remove a completed task | `readOnly` | No |

These permissions cover only the delegation itself. The delegated agent uses its own tools and permissions and cannot wait for human approval.

### Notification

Sends messages to configured channels such as [Feishu]({{< relref "/docs/guides/feishu" >}}). Available on agents only.

| Tool | Effect | Permission | Plan |
| --- | --- | --- | --- |
| `list_notification_channels` | List available destinations | `readOnly` | Yes |
| `send_notification` | Send a notice; title up to 200 characters, text up to 4,000 | `write` | No |
| `get_notification_status` | Check delivery per channel | `readOnly` | Yes |

## Standalone tools

| Tool | Effect | Permission | Plan |
| --- | --- | --- | --- |
| `ask_user_question` | Ask the user a multiple-choice question and wait for the answer | `none` | Yes |
| `web_search` | Search the web, using the model service's search when available and AGW's own otherwise | `readOnly` | Yes |
| `web_fetch` | Read a public web page; pages that need sign-in cannot be read | `readOnly` | Yes |
| `diff` | Compare two texts | `none` | Yes |
| `git_clone` | Clone a Git repository | `write` | No |
| `publish_events` | Publish up to 20 events to the Event Center | `write` | No |
| `run_shell` | Run a command in the Project workspace | `execute` | No |

### What run_shell is for

Use `run_shell` for builds, tests, package managers, and Git. Commands that read, search, or change files, such as `cat`, `grep`, and `rm`, are rejected with error code `4030006`, and the agent should use the file tools. In practice you usually configure File Access as well.

Commands run directly on the Server host with the rights of the Server's account by default. An administrator can run them in a Docker container instead; see [Security and permission boundaries]({{< relref "/docs/operations/security" >}}).

## Tools from Skills, MCP, and integrations

| Source | Tools |
| --- | --- |
| Built-in Skill `agw-job` | `agw_job_list`, `agw_job_get` (read); `agw_job_create`, `agw_job_update`, `agw_job_delete` (write) |
| GitHub integration | `{alias}__current_user`, `{alias}__list_repositories`, `{alias}__clone_repository` |
| MCP servers and Server extensions | Defined by the server or extension |

Call `GET /api/tools/catalog` while authenticated for the tools actually registered on your Server, including those from extensions.

## Implementation and references

- [Tools module](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Tools/README.md)
- [Tool implementations](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Tools/Impl)
