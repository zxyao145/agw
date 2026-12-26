---
title: "安全与权限边界"
description: "了解 Agent 能访问什么、AGW 保护什么，以及部署前应完成的检查。"
weight: 32
lastmod: 2026-12-26
translationKey: docs/operations/security
---

Agent 可以读写文件、执行命令并访问外部服务。部署前需要清楚哪些限制由 AGW 负责，哪些需要由操作系统、网络和你的部署方式来保证。

**AGW 不提供操作系统或容器级别的隔离。** 它适合个人或相互信任的小型团队，在可信环境中使用。

## Agent 实际拥有的权限

| 执行方式 | 能访问的范围 |
| --- | --- |
| 文件工具（File Access 等） | Project 的主目录与附加目录 |
| `run_shell`，`local` 后端 | 运行 Server 的账号能访问的全部内容 |
| `run_shell`，`docker` 后端 | 挂载进容器的 Project 目录，没有网络 |
| Claude Code、Codex、Pi、ACP | 运行 Server 的账号能访问的全部内容，受外部工具自身设置限制 |
| MCP stdio 服务 | 运行 Server 的账号能访问的全部内容 |
| 远程 A2A Agent、HTTP MCP 服务 | 由远端决定，发送的内容会离开本机 |

因此，运行 Server 的账号决定了风险上限。为 AGW 使用单独的低权限账号，只授予所需目录的访问权，不要使用 root 或管理员账号。

提示词不能作为权限控制。需要禁止某项操作时，应移除对应工具，或限制运行账号的权限。

## 用户之间的隔离

每个用户的 Agent、Project、会话、Job、集成和 API Key 相互独立，其他用户看不到。以下情况需要额外注意：

- 所有用户的任务都由同一个系统账号执行。能够使用 Shell 或外部 Agent 的用户，可以接触该账号能访问的文件，包括其他用户的工作目录。
- 启用第三方登录供多人使用时，把 `Projects:Workspace:IsolationEnabled` 设为 `true`，防止用户在 Project 中选择他人的托管目录。该设置检查目录选择与应用内的文件访问，不限制 Shell 命令。
- 当前没有角色管理，也不能为 API Key 限定范围。API Key 拥有创建者的全部访问权。

需要在互不信任的用户之间共享时，为每一方部署单独的实例。

## 审批与自动执行

- 第一次使用写入或命令类工具时，选择 **Always ask**，确认参数符合预期后再放宽。
- 仅支持 Full access 的外部 Agent（Codex、Pi）不会逐次请求确认，应在独立的工作目录或功能 worktree 中运行。
- Job 与事件触发的任务无人值守。只给它们完成任务所需的工具。
- 事件、网页、issue 和邮件中的文字可能包含试图操纵 Agent 的内容。处理外部输入的 Agent 使用只读工具，并由人确认后再执行写入。

## 凭据如何保存

| 内容 | 保存方式 |
| --- | --- |
| 管理员密码、API Key | 只保存哈希值 |
| 模型提供商密钥、集成凭据、事件来源密钥 | 加密后存入数据库，密钥位于 `<AgwDataDir>/keys/` |
| 对话记录、Agent、Project 与 MCP 服务的环境变量 | 存入数据库，不额外加密 |
| Desktop 保存的 API Key | 操作系统凭据存储 |
| Mobile 保存的 API Key | 设备的安全存储 |

`keys/` 与数据库同等重要：两者同时泄露时，已加密的凭据可以被解密；`keys/` 丢失时，这些凭据无法恢复。限制该目录的访问权限，并单独保管备份。

Agent 与 Project 的环境变量会传给执行进程，执行过程中的工具可以读取。避免放入与任务无关的凭据，并限制数据库文件与备份的访问权限。

## 对外提供访问

远程访问 AGW 前，逐项确认：

- [ ] 使用 HTTPS，AGW 自身只监听回环地址，由反向代理接收外部请求。
- [ ] `AllowedHosts` 设为实际域名。
- [ ] `ReverseProxy:TrustedProxies` 只包含真实代理的 IP。
- [ ] 代理的访问日志不记录查询参数，SignalR 连接的 URL 中可能包含访问凭据。
- [ ] 管理员密码足够长且未在其他地方使用。
- [ ] 每个客户端使用单独的 API Key，不再使用时撤销。
- [ ] 数据目录与数据库只允许运行账号访问。

同一来源在 15 分钟内登录失败 5 次后，会暂时停止接受登录。反向代理没有正确传递客户端地址时，所有用户会被视为同一个来源。

## 哪些内容会离开本机

| 场景 | 发送的内容 |
| --- | --- |
| 远程模型提供商 | 指令、对话、工具结果与图片 |
| 外部 Agent | 由该工具及其服务决定 |
| `web_search`、`web_fetch` | 搜索词与访问的网址 |
| 通知渠道 | 通知标题、正文与提问 |
| OpenTelemetry | 默认包含提示词、回复与工具参数，参见[监控与链路追踪]({{< relref "/docs/operations/monitoring" >}}) |

处理敏感资料时，可以选择本机运行的模型（例如通过 Ollama），并移除网络类工具。

## 发现异常时

1. 停止相关任务，停用对应的 Job、订阅和来源。
2. 撤销可疑的 API Key，修改管理员密码。
3. 在模型服务、GitHub 等外部服务中轮换凭据，再更新 AGW 中的配置。
4. 在 **Overview → Trace** 与 Server 日志中检查执行过的操作。
5. 核对工作目录中的改动，必要时从备份恢复。

## 实现与参考

- [Authentication](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Auth/README.md)
- [Shell backend](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Tools/Impl/ContextualTools/Shell/ShellContextualTool.cs)
- [Workspace isolation](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
