---
title: "单机与 Docker 部署"
description: "在本机运行包含 Web 的 Standalone Server。"
weight: 10
lastmod: 2026-12-26
translationKey: docs/operations/standalone
---

Standalone 在一个 Server 中提供管理页面、对话执行和定时任务，适合本机试用或单台主机部署。默认使用 SQLite 保存数据，由当前进程运行任务，无需另行部署数据库服务。

可以使用 Docker 镜像，或自行构建与操作系统及处理器架构匹配的 Portable Server。两种方式都包含 Web 界面；下面先完成本机访问，再说明目录挂载和远程访问。

## Docker 本机试用

```bash
docker run -d --name agw \
  --restart unless-stopped \
  -p 127.0.0.1:30816:8080 \
  -v agw-data:/data \
  ghcr.io/zxyao145/agw:latest
```

打开 `http://localhost:30816/setup` 完成初始化。通过 Docker 端口映射访问时，容器看到的请求来源不是回环地址，Setup 页面会要求填写一次性 Setup Code；用 `docker logs agw` 在启动日志中查找 “Agw remote setup code”。镜像包含静态 Web，浏览器直接访问 Server 即可。示例的 `latest` 适用于试用；持续运行的部署应换成 Releases 对应的固定版本标签。

要让 Agent 访问主机项目，额外添加显式 bind mount，再将容器内路径配置为 Project Workspace。不要将主机路径误填成容器可见路径。

## 挂载项目目录

下面的例子把主机的 `/home/me/projects` 挂载为容器内的 `/work`，然后在 Project 的 **Primary directory** 中填写 `/work/<项目>`：

```bash
docker run -d --name agw \
  --restart unless-stopped \
  -p 127.0.0.1:30816:8080 \
  -v agw-data:/data \
  -v /home/me/projects:/work \
  ghcr.io/zxyao145/agw:<version>
```

容器以非 root 账号运行。Agent 需要修改文件时，应确保该账号对主机目录有写入权限。可以这样检查：

```bash
docker exec agw id
docker exec agw sh -c 'touch /work/.agw-write-test && rm /work/.agw-write-test && echo writable'
```

表单默认的工作目录 `~/.agw/...` 位于容器自身的文件系统中，删除容器后会丢失。在 Docker 中始终选择挂载目录。

## 更新 Docker 部署

1. 备份数据卷，参见[备份与升级]({{< relref "/docs/operations/backup" >}})。
2. 拉取新版本：`docker pull ghcr.io/zxyao145/agw:<new-version>`。
3. 停止并删除旧容器：`docker stop agw && docker rm agw`。数据保存在 `agw-data` 卷中，不会随容器删除。
4. 使用相同参数和新版本标签重新运行。Server 启动时会自动更新数据库结构。
5. 检查 `http://localhost:30816/api/health/ready` 返回 200，再运行一个小任务。

## Portable Server

Portable Server 不随 Release 提供，需要在仓库根目录构建，例如：

```bash
PUBLISH_MODE=portable APP_VERSION=0.1.0 RIDS=linux-x64 ./publish.sh
```

产物位于 `artifacts/publish/portable/agw-server-<版本>-<RID>/`，同时生成对应的压缩包。在产物目录中启动：

```bash
./agw-server serve
```

Windows 使用 `agw-server.exe serve`。默认监听 `http://127.0.0.1:30816`，需要调整时使用 `ASPNETCORE_URLS`。未设置 `ASPNETCORE_URLS` 且 30816 端口已被占用时，Server 会改用一个随机的本机空闲端口，并把实际地址记录在 `<AgwDataDir>/runtime/server.json` 中。先验证本机 Setup、Web 和一次对话，再配置远程访问。

## 持久化与网络

Docker 数据目录为 `/data`，`AgwLogDir` 默认位于 `<AgwDataDir>/logs`（容器内即 `/data/logs`）；如果单独配置了其他 `AgwLogDir` 路径，需要另外挂载。Project Workspace 也独立于数据卷。

官方容器镜像默认不包含外部 Agent CLI，也不包含安装 ACP registry Agent 或运行飞书 Server 扩展所需的 Node.js / uv；需要时请在派生镜像中安装。参见 [Server 扩展与 ACP 主机配置]({{< relref "/docs/operations/extensions" >}})。

远程部署需要正确配置 AllowedHosts、受信代理、HTTPS 和 WebSocket 转发。仓库 Compose 是带域名与代理配置的示例，使用前替换成真实环境值。完整持久化范围见[备份与升级]({{< relref "/docs/operations/backup" >}})。

## 用域名和 HTTPS 访问

保持 AGW 只监听回环地址，由反向代理处理 HTTPS。使用 Caddy 时，配置只有几行，证书会自动申请，并且自动支持 WebSocket：

```text
agw.example.com {
    reverse_proxy 127.0.0.1:30816
}
```

同时为 AGW 设置：

| 配置项 | 填写 |
| --- | --- |
| `AllowedHosts` | `agw.example.com` |
| `ReverseProxy__TrustedProxies__0` | 代理的 IP。代理运行在同一台主机且 AGW 直接运行时无需修改；AGW 运行在 Docker 中时，填写容器看到的网关地址 |
| `Integrations__OAuth__PublicBaseUrl` | `https://agw.example.com`，使用 GitHub 等集成时需要 |

AGW 需要使用独立的域名，不支持部署在 `/agw` 这样的子路径下。使用 Nginx 时，参照仓库中的 [nginx.conf.example](https://github.com/zxyao145/agw/blob/main/deploy/nginx.conf.example)，其中已包含 WebSocket 转发，并避免在日志中记录查询参数。

对外开放前，按[安全与权限边界]({{< relref "/docs/operations/security" >}})中的清单逐项检查。

## 实现与参考

- [Compose example](https://github.com/zxyao145/agw/blob/main/deploy/compose.yaml)
- [Deployment](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
