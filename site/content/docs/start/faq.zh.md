---
title: "常见问题"
description: "关于费用、数据、安装、外部 Agent、自动化与许可的常见问题。"
weight: 50
lastmod: 2027-01-01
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

## Linux 服务器上的 Codex {#codex-linux}

在 **OpenAI Codex** 对话中遇到错误时，请在运行 `agw-server` 的主机上排查。下面以 systemd 服务 `agw-standalone.service` 和系统账号 `agw-standalone` 为例。请按部署情况替换服务名、账号和目录。使用 Docker 时，在运行 Server 的容器内检查程序和登录状态。

### 为什么 root 可以运行 Codex，AGW 却找不到它？

`Could not locate the Codex executable 'codex'.` 表示 Server 找不到可执行文件。SSH 登录账号和服务账号可能使用不同的程序搜索路径（`PATH`）。先查看服务的 `User`，再用这个账号和服务进程的 `PATH` 检查 Codex。

```bash
systemctl show agw-standalone.service -p User -p ProtectHome
pid=$(systemctl show agw-standalone.service -p MainPID --value)
service_path=$(sudo grep -az '^PATH=' "/proc/$pid/environ" | tr -d '\0')
sudo -Hu agw-standalone env "$service_path" /bin/sh -c 'command -v codex && codex --version'
```

正常时会显示程序路径和版本。如果 root 执行 `command -v codex` 得到 `/root/.local/bin/codex`，服务账号通常无法访问它。启用 `ProtectHome=yes` 时，服务也无法通过符号链接访问 `/root` 中的文件。

将 [Codex CLI 完整包](https://developers.openai.com/codex/cli/) 安装到服务账号可访问的目录。在 `PATH` 包含的目录中创建指向包内 `bin/codex` 的符号链接，或在 Agent 的 **Extra Settings** 中将 `codexOptions.codexPathOverride` 设置为可执行文件的绝对路径。

即使先启动 AGW 再安装 Codex，只要服务已有的 `PATH` 能找到程序，通常就可以直接新建对话验证。单独重启服务无法解决目录权限问题。如果修改了 systemd 服务文件中的 `PATH`，请重新加载配置并重启服务。

### 为什么 Codex 反复重连，最后返回 401？

如果 OpenAI 的 `/v1/responses` 返回 `401 Unauthorized: Missing bearer or basic authentication in header`，说明请求缺少认证信息。使用 **Model Provider** 时，检查所选提供商的凭据。使用 Codex 自身登录时，服务账号默认不会继承 root 的登录状态。请检查服务账号的登录状态。如果配置了自定义程序路径，请将下面命令中的 `codex` 替换为对应的绝对路径。

```bash
cd /var/lib/agw-standalone
sudo -Hu agw-standalone codex login status
```

如果尚未登录，运行 `sudo -Hu agw-standalone codex login --device-auth`，按提示在浏览器中完成授权。再次检查登录状态，在 AGW 新建对话并发送 `1+1=?`，确认收到回复。

### 可以复用 root 的 Codex 登录吗？

建议为服务账号单独登录。如果无法完成设备授权，并且允许服务使用同一账号和额度，可以按 [OpenAI 登录说明](https://developers.openai.com/codex/auth/) 迁移文件形式的登录凭据。只需要将 `auth.json` 复制到服务账号的 Codex 目录，本例为 `/var/lib/agw-standalone/.codex/auth.json`。文件所有者应为 `agw-standalone`，权限为 `600`。不要覆盖已有凭据，也不要将令牌、会话历史或整个 `.codex` 目录发给他人。

### 为什么 AGW 已经可以对话，终端还要添加 `--no-daemon`？

`this CLI has no complete local package` 表示交互式 CLI 缺少启动后台服务所需的文件。单独复制 `codex` 主程序会遗漏包内的辅助程序和资源。`--no-daemon` 可以临时跳过后台服务。

例如，将完整包安装到由 root 管理的 `/usr/local/lib/codex/<版本号>/`，让 `/usr/local/bin/codex` 指向其中的 `bin/codex`。升级时同步更新完整包和链接。在服务账号有权访问的项目目录中运行以下命令，应能直接进入交互界面。

```bash
sudo -Hu agw-standalone codex
```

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
