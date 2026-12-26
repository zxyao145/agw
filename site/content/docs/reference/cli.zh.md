---
title: "Server 命令行"
description: "启动 Server、传入配置、重置管理员密码与安装 ACP Agent 的命令。"
weight: 30
lastmod: 2026-12-26
translationKey: docs/reference/cli
---

以下命令在 Server 程序所在目录运行。Windows 使用 `agw-server.exe`；分离部署使用 `agw-control-plane` 或 `agw-data-plane`。命令应由运行 Server 的同一个操作系统账号执行，以便使用相同的数据目录与配置。

## 启动

```bash
./agw-server serve
```

默认监听 `http://127.0.0.1:30816`。端口被占用且没有指定地址时，会改用一个空闲端口，并写入 `<AgwDataDir>/runtime/server.json`。

任何配置项都可以作为参数传入，优先级高于环境变量和配置文件：

```bash
./agw-server serve \
  --AgwDataDir=/srv/agw \
  --AgwLogDir=/var/log/agw \
  --urls http://127.0.0.1:30816
```

不要在命令行中传入密码或密钥，其他用户可能通过进程列表看到。这类值通过环境变量或机密配置注入。

## 重置管理员密码

先停止 Server，再运行：

```bash
./agw-server auth reset-password
```

分离部署使用 `agw-control-plane` 执行这条命令。按提示输入新密码，长度为 12–256 个字符。完成后已有的 Web 登录全部失效，API Key 不受影响。使用非默认的数据库或数据目录时，应通过环境变量或配置文件提供相同的配置。

Docker 部署需要在同一数据卷上运行一次临时容器：

```bash
docker stop agw
docker run --rm -it -v agw-data:/data --entrypoint ./agw-server \
  ghcr.io/zxyao145/agw:latest auth reset-password
docker start agw
```

镜像版本应与正在使用的版本一致。

## 安装 ACP Agent

```bash
./agw-server acp install goose codex-acp
```

一次可以安装多个 ACP Registry 中的 Agent。已安装的版本会显示 `already installed`。使用自定义目录时，安装命令与 Server 启动参数需要传入相同的 `--AcpAgents:InstallRoot=<绝对路径>`。运行要求与容器中的安装方法见 [Server 扩展与 ACP 主机配置]({{< relref "/docs/operations/extensions" >}})。

## 退出码与启动错误

| 命令 | 退出码 | 含义 |
| --- | --- | --- |
| `serve` | `1` | 启动失败 |
| `auth reset-password` | `2` | 数据库尚未初始化，或密码长度不符合要求 |
| `acp install` | `1` | Agent ID 无效、下载失败或安装失败 |

启动失败时，Server 向标准错误输出一行 JSON：

```json
{"event":"server-startup-failed","stage":"Directories","hostProfile":"Standalone","path":"/srv/agw/logs","message":"The file '/srv/agw/logs' already exists.","exitCode":1}
```

各阶段的含义与处理方法见[日志与常见问题]({{< relref "/docs/operations/troubleshooting" >}})。

## 实现与参考

- [Server command](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Host/ServerCommand.cs)
- [ACP install command](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents/ExternalAgents/Acp/AcpCommand.cs)
