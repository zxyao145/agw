---
title: "内置工具"
description: "自定义 Agent 可用的 ToolBlock 与独立工具，以及它们所需的权限。"
weight: 10
lastmod: 2026-12-26
translationKey: docs/reference/tools
---

本页列出 AGW 提供给自定义 Agent 的工具。选择与绑定的方法见 [Tools 与 Skills]({{< relref "/docs/guides/tools-skills" >}})。外部 Agent 使用自身环境中的工具，不使用这里列出的工具。

## 权限的含义

每个工具声明一种权限，它决定调用时是否需要审批：

| 权限 | 含义 |
| --- | --- |
| `none` | 只影响当前对话，不访问外部资源 |
| `readOnly` | 读取信息 |
| `write` | 修改文件、记忆或外部状态 |
| `execute` | 执行命令 |

“Plan”一列表示该工具能否在 Plan 模式中使用，参见 [Plan 与 Execute 模式]({{< relref "/docs/features/plan-execute" >}})。审批规则见[工具审批]({{< relref "/docs/features/tool-approval" >}})。

## ToolBlock

ToolBlock 按整组选用。

### File Readonly Access

只读取 Project 工作目录中的文件。可配置在 Agent 或 Project。

| 工具 | 作用 | 权限 | Plan |
| --- | --- | --- | --- |
| `file_access_read` | 读取文件 | `readOnly` | 可用 |
| `file_access_read_lines` | 读取指定行 | `readOnly` | 可用 |
| `file_access_ls` | 列出目录 | `readOnly` | 可用 |
| `file_access_grep` | 用正则表达式搜索内容，不区分大小写 | `readOnly` | 可用 |

### File Access

包含上面的全部只读工具，并增加修改能力。只需要阅读时选择 File Readonly Access。

| 工具 | 作用 | 权限 | Plan |
| --- | --- | --- | --- |
| `file_access_write` | 写入文件 | `write` | 不可用 |
| `file_access_replace` | 替换文件中的文字 | `write` | 不可用 |
| `file_access_replace_lines` | 替换指定行 | `write` | 不可用 |
| `file_access_delete` | 删除文件 | `write` | 不可用 |

### Todo

在一次任务中记录并跟踪待办事项。可配置在 Agent 或 Project。

| 工具 | 权限 | Plan |
| --- | --- | --- |
| `todos_add`、`todos_complete`、`todos_remove` | `none` | 可用 |
| `todos_get_remaining`、`todos_get_all` | `readOnly` | 可用 |

### Mode

查询与切换 Plan、Execute 模式。可配置在 Agent 或 Project。

| 工具 | 权限 | Plan |
| --- | --- | --- |
| `mode_get` | `readOnly` | 可用 |
| `mode_set` | `none`，切换时会请求用户确认 | 可用 |

### User Memory

保存当前用户跨 Project 使用的记忆。可配置在 Agent 或 Project。

| 工具 | 权限 | Plan |
| --- | --- | --- |
| `user_memory_list`、`user_memory_read` | `readOnly` | 可用 |
| `user_memory_write`、`user_memory_delete` | `write` | 不可用 |

### Project Memory

保存当前 Project 的记忆，可以选择存放在数据库或主工作目录中，参见[记忆]({{< relref "/docs/features/memory" >}})。可配置在 Agent 或 Project。

| 工具 | 权限 | Plan |
| --- | --- | --- |
| `project_memory_ls`、`project_memory_read`、`project_memory_grep` | `readOnly` | 可用 |
| `project_memory_write`、`project_memory_replace`、`project_memory_replace_lines`、`project_memory_delete` | `write` | 不可用 |

### Background Agents

把子任务交给其他 Agent 在后台执行，再取回结果。只能配置在 Agent，并需要在 **Allowed delegation targets** 中选择允许的目标。

| 工具 | 作用 | 权限 | Plan |
| --- | --- | --- | --- |
| `background_agents_start_task` | 启动任务并返回 ID | `readOnly` | 不可用 |
| `background_agents_wait_for_first_completion` | 等待其中一个任务完成 | `readOnly` | 不可用 |
| `background_agents_get_task_results` | 查询一个任务的结果或状态 | `readOnly` | 可用 |
| `background_agents_get_all_tasks` | 列出全部任务 | `readOnly` | 可用 |
| `background_agents_continue_task` | 向已结束的任务追加输入 | `readOnly` | 不可用 |
| `background_agents_clear_completed_task` | 移除已完成的任务 | `readOnly` | 不可用 |

这里的权限只针对委派动作。被委派的 Agent 使用自己的工具与权限，不能等待人工审批。

### Notification

向已配置的通知渠道发送消息，例如[飞书]({{< relref "/docs/guides/feishu" >}})。只能配置在 Agent。

| 工具 | 作用 | 权限 | Plan |
| --- | --- | --- | --- |
| `list_notification_channels` | 列出可用的通知目标 | `readOnly` | 可用 |
| `send_notification` | 发送通知，标题最多 200 个字符，正文最多 4,000 个字符 | `write` | 不可用 |
| `get_notification_status` | 查询各渠道的送达状态 | `readOnly` | 可用 |

## 独立工具

| 工具 | 作用 | 权限 | Plan |
| --- | --- | --- | --- |
| `ask_user_question` | 向用户提出选择题，等待回答后继续 | `none` | 可用 |
| `web_search` | 搜索网页。模型服务提供搜索能力时使用该能力，否则由 AGW 执行搜索 | `readOnly` | 可用 |
| `web_fetch` | 读取公开网页。需要登录的网址无法读取 | `readOnly` | 可用 |
| `diff` | 比较两段文字 | `none` | 可用 |
| `git_clone` | 克隆 Git 仓库 | `write` | 不可用 |
| `publish_events` | 向事件中心发布事件，每次最多 20 个 | `write` | 不可用 |
| `run_shell` | 在 Project 工作目录中执行命令 | `execute` | 不可用 |

### run_shell 的使用范围

`run_shell` 用于构建、测试、包管理和 Git 等命令。读取、搜索、修改文件的命令（例如 `cat`、`grep`、`rm`）会被拒绝，并返回错误码 `4030006`，Agent 应改用文件工具。因此通常需要同时配置 File Access。

命令默认直接在 Server 主机上执行，权限与运行 Server 的账号相同。管理员可以改为在 Docker 容器中执行，参见[安全与权限边界]({{< relref "/docs/operations/security" >}})。

## Skill、MCP 与集成提供的工具

| 来源 | 工具 |
| --- | --- |
| 内置 Skill `agw-job` | `agw_job_list`、`agw_job_get`（只读）；`agw_job_create`、`agw_job_update`、`agw_job_delete`（写入） |
| GitHub 集成 | `{alias}__current_user`、`{alias}__list_repositories`、`{alias}__clone_repository` |
| MCP 服务与 Server 扩展 | 由对应服务或扩展决定 |

登录后访问 `GET /api/tools/catalog` 可以取得当前 Server 实际注册的工具，包括扩展提供的工具。

## 实现与参考

- [Tools module](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Tools/README.zh-CN.md)
- [Tool implementations](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Tools/Impl)
