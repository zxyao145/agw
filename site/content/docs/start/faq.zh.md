---
title: "常见问题"
description: "关于费用、数据、安装、外部 Agent、自动化与许可的常见问题。"
weight: 50
lastmod: 2026-12-26
translationKey: docs/start/faq
---

## 使用与费用

### AGW 收费吗，是否包含模型额度？

AGW 本身可以免费用于个人和组织内部，不包含模型额度。使用远程模型产生的费用由对应的模型服务商收取；外部 Agent 使用它自己的账号或订阅。

### 没有模型 API Key 可以使用吗？

可以。选择以下任一方式：

- 接入已经登录的 Claude Code、Codex、Pi 或其他 ACP Agent，参见[接入外部 Agent]({{< relref "/docs/guides/external-agents" >}})。
- 使用 Ollama 在本机运行模型，Provider 的协议选择 `OllamaNative`，参见[模型提供商]({{< relref "/docs/guides/providers" >}})。

### 自定义 Agent 和外部 Agent 应该选哪个？

| 需要 | 选择 |
| --- | --- |
| 完成代码任务，并且已经在使用 Claude Code 或 Codex | 外部 Agent |
| 自由选择模型，逐个控制工具与审批 | 自定义 Agent |
| 使用 AGW 的 Skills、MCP、集成与记忆工具 | 自定义 Agent |
| 分离部署，并使用多个执行节点 | 自定义 Agent、ACP 或 A2A |

两者可以在同一个会话和同一个 Agentflow 中配合使用。

## 数据与隐私

### 我的数据保存在哪里？

配置、对话和执行记录保存在你的 Server 数据库中，项目文件留在原来的目录。使用远程模型时，对话内容与工具结果会发送给模型服务商。详见[安全与权限边界]({{< relref "/docs/operations/security" >}})。

### Desktop 和 Web 的数据会同步吗？

连接同一个 Server 并使用同一个用户时，看到的是同一份数据。主题、会话设置等个人设置保存在各个客户端中。

### 如何迁移到另一台电脑？

停止 Server，复制整个数据目录和项目目录，再在新电脑上使用相同的配置启动。数据库与 `keys/` 必须一起迁移，否则无法读取已保存的凭据。步骤见[备份与升级]({{< relref "/docs/operations/backup" >}})。

## 安装与连接

### Desktop Full 和 Client 有什么区别？

Full 包含 Server，适合在本机使用；Client 只连接已有的 Server。两者只能安装一个，卸载 Full 后可以改装 Client，反之亦然。

### 为什么 Setup 页面要求输入 Setup Code？

通过域名、其他主机或 Docker 端口映射访问时，Server 需要确认你能够查看它的日志。在启动日志中查找 “Agw remote setup code”，Docker 使用 `docker logs agw`。

### 忘记管理员密码怎么办？

停止 Server 后运行 `agw-server auth reset-password`，参见 [Server 命令行]({{< relref "/docs/reference/cli" >}})。

### 手机为什么连接不上 `localhost`？

手机上的 `localhost` 指手机本身。填写电脑在局域网中的地址，或你为 Server 配置的域名，并确认 Server 监听了相应地址。

### Docker 中的 Agent 为什么找不到我的文件？

容器只能访问挂载进去的目录。启动时用 `-v` 挂载项目目录，再在 Project 中填写容器内的路径，参见[单机与 Docker 部署]({{< relref "/docs/operations/standalone" >}})。

## 执行与自动化

### 关闭页面后任务会停止吗？

不会。任务在 Server 上继续执行，重新打开会话可以查看进度。需要停止时，点击停止按钮。单机默认模式下，重启 Server 会中断正在执行的任务。

### 为什么新消息没有立即得到回应？

上一回合还在进行时，新消息会排队，或作为追加输入送入当前回合，取决于所选的 Agent。参见 [Chat 与执行记录]({{< relref "/docs/guides/chat" >}})。

### 定时任务能等待我审批吗？

不能。定时任务使用 Full access，遇到 Human Gate 会失败。需要人工决定的流程应在 Chat 中运行，或使用 [TaskPilot]({{< relref "/docs/guides/taskpilot" >}}) 在需要时询问你。

### Cron 时间为什么与我设置的不同？

Job 的计划使用 UTC。北京时间比 UTC 早 8 小时，因此北京时间 09:00 应填写 `0 1 * * *`。

## 多人使用与许可

### 可以多人共用一个 Server 吗？

可以。启用[第三方账号登录]({{< relref "/docs/features/oidc-login" >}})后，每个人拥有独立的数据。所有任务仍由同一个系统账号执行，因此只适合相互信任的团队。

### 可以在公司中使用，或作为服务提供给客户吗？

组织内部使用（包括商业用途）不受限制。向第三方提供基于 AGW 的托管服务，或把它嵌入商业产品，需要取得商业许可。以 [LICENSE](https://github.com/zxyao145/agw/blob/main/LICENSE) 的完整条款为准。

### 当前版本适合正式使用吗？

AGW 处于 1.0 之前，数据库结构、接口和界面可能变化。升级前阅读发布说明并备份数据。

没有找到答案时，查看[日志与常见问题]({{< relref "/docs/operations/troubleshooting" >}})，或在 [GitHub Issues](https://github.com/zxyao145/agw/issues) 中提问。
