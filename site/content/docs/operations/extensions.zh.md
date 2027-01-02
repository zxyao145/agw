---
title: "Server 扩展与 ACP 主机配置"
description: "安装 Server 扩展、配置 ACP registry Agent，并管理宿主机运行时依赖。"
weight: 35
lastmod: 2026-11-29
translationKey: docs/operations/extensions
---

Server 扩展可以为 AGW Host 增加服务端接口、事件处理器、通知渠道、Skills 和 Desktop 视图。ACP registry Agent 需要在执行主机上安装外部程序或运行环境。

## Server 扩展

### 单实例 Standalone 在线管理

管理员可以在 Web 打开 **System → Server extensions**，也可以在 Desktop 打开 **Settings → Extensions → Marketplace → Server management**。在 **Source** 中使用官网索引 `https://agw-ai.dev/marketplace/v1/index.json`，或填写可信镜像的服务索引地址。私有源可以使用 HTTPS 并配置 Bearer Token。Server 加密保存凭据，只向与索引同源的地址发送凭据。修改地址时会清除原凭据。

服务索引通过 `ExtensionCatalog/1.0.0` 资源提供目录地址。目录中的 `versionsUrl` 指向各扩展的版本清单。每个版本提供 `packageUrl`、ZIP 字节数、完整 ZIP 的 `sha256` 和原始清单的 `releaseHash`。相对地址以当前文档地址为基准。自建源可通过静态站点托管这些文件，由 AGW Server 缓存目录并在本机筛选。

扩展在 Server 进程内运行，请先核对来源。在 **Marketplace** 选择版本并确认安装，扩展随即启用。请将 `AgwDataDir` 保存在持久化存储中。重启时如果缓存缺失，Server 可以通过记录的版本和摘要从原来源重新下载。

- **接管手动安装的扩展**。选择已安装的版本，核验扩展 ID、版本、清单及全部文件。确认接管后，Server 忽略原手动目录。卸载后也不会重新加载该目录，外部文件保持不变。
- **切换来源**。新源必须提供与已装版本完全一致的 ZIP。管理员逐个确认来源后即可升级。
- **升级**。如有任务正在执行或等待审批，先处理相关任务，再手动重试。切换期间只有目标扩展短暂暂停。涉及数据库迁移时需要管理员确认。如果迁移后旧版无法启动，请安装兼容版本或从备份恢复。
- **卸载**。默认保留配置、业务表及数据文件，供重装后使用。选择彻底删除并再次确认后，Server 将清理该扩展在本实例中所有用户的数据。备份、外部服务和客户端本地数据保持不变。

### 手动部署与多 Host 部署

手动修改扩展文件前，先停止全部相关 Host。分离部署的 Control Plane 和 Data Plane 使用此方式。

每个扩展放在 `Extensions:Directory`（默认为相对 Server 可执行文件目录的 `./Extensions`）下的独立子目录中，根部包含 `manifest.json` 和全部声明文件。分离部署时，需要为全部 Host 准备完全一致的扩展目录内容。

```json
{
  "Extensions": {
    "Directory": "./Extensions",
    "PublicBaseUrl": "https://agw.example.com"
  }
}
```

### 启用与管理扩展

1. 停止全部 Host，在 `Extensions:Directory` 中放入或更新扩展目录，再重新启动。每个 Host 在启动时扫描一次目录并保留本地快照；目录不存在时使用空清单，manifest 或文件摘要校验失败会阻止启动。
2. 以管理员身份登录 Web，打开 **System → Server extensions**（`/extensions`），查看已发现的版本以及当前 Host 的运行状态。
3. 启用扩展。新发现的扩展默认为停用状态；启用设置保存在全局 `setting` 表（`extensions.enabled.<id>`）中并作用于各 Host，运行状态和错误则保存在各自 Host 本地。

停用或移除扩展目录后，系统仍保留启用设置、扩展业务表、迁移历史和数据目录。已启用的扩展会在运行时自动提供其注册的 Skills，无需在 Skills 页面导入或手动绑定。

### 仓库内扩展

仓库 `src/extensions/` 下提供以下 Server 扩展。

- **Linear**（`@agw/extension-linear`）提供 Linear 任务、项目和评论的访问能力。

- **TaskPilot**（`@agw/extension-taskpilot`）：把订阅事件转换为用户自己的事项与执行回合，利用用户的 GitHub Connection 管理 Pull Request 投递，并提供 Desktop 视图。在 `src` 目录执行 `pnpm --filter @agw/extension-taskpilot build` 构建。
- **飞书（Feishu）**（`@agw/extension-feishu`）：提供飞书通知与身份绑定。在 `src` 目录执行 `pnpm --filter @agw/extension-feishu build` 构建。运行飞书扩展的 Host 需要 `PATH` 中存在 `node`（Node.js）供其 SDK worker 使用，并配置 `Extensions:PublicBaseUrl` 为浏览器可达的 HTTPS 地址（本地开发允许回环 HTTP）。

## ACP registry Agent

ACP Agent 运行在执行主机（`Standalone` 或 `Data Plane`）上。`acp` 是 Server 可执行文件的子命令，需要通过 Server 程序调用，无法在终端中直接运行 `acp install`。安装命令与运行 Server 必须使用相同的操作系统账号，以及相同的 `AgwDataDir` 或 `AcpAgents:InstallRoot`（默认 `{AgwDataDir}/acp-agents`，显式指定时必须是绝对路径）。

按部署方式调用 `acp install <agentId> [<agentId> ...]`：

- **已发布的 Standalone Server**（在 `agw-server` 所在目录运行，Windows 使用 `agw-server.exe`）：

```bash
./agw-server acp install goose codex-acp
```

- **已发布的 Data Plane 主机**（在 `agw-data-plane` 所在目录运行）：

```bash
./agw-data-plane acp install goose codex-acp
```

- **从仓库源码运行**（在仓库根目录运行；Data Plane 使用 `src/server/Agw.DataPlane.Host`）：

```bash
dotnet run --project src/server/Agw.Standalone.Host -- acp install goose codex-acp
```

如需自定义安装目录，在安装命令与 Server 启动参数中传入相同的 `--AcpAgents:InstallRoot=<绝对路径>`。

官方容器镜像默认不包含 Node.js 和 `uv`。需要使用 `npx` 或 `uvx` 分发的 ACP Agent 时，请在派生执行镜像中安装 Node.js 或 `uv` 并在构建镜像阶段完成安装，同时在安装命令和容器启动参数中保持 `--AcpAgents:InstallRoot=/opt/agw/acp-agents` 一致（Standalone 镜像使用 `ghcr.io/zxyao145/agw:<version>` 与 `./agw-server`）：

```dockerfile
FROM ghcr.io/zxyao145/agw-data-plane:<version>
USER root
RUN apt-get update && apt-get install -y --no-install-recommends nodejs npm \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/agw/acp-agents && chown "$APP_UID:$APP_UID" /opt/agw/acp-agents
USER $APP_UID
RUN ./agw-data-plane acp install goose codex-acp --AcpAgents:InstallRoot=/opt/agw/acp-agents
CMD ["--AcpAgents:InstallRoot=/opt/agw/acp-agents"]
```

在 Distributed 模式下，为全部 Data Plane 副本部署相同的派生镜像，使用 `FullAccess` 权限模式，并把 Agent 自身的会话目录挂载到各副本一致的共享路径（例如在环境变量中配置 `CODEX_HOME=/shared/agw-acp/codex` 并挂载共享卷）。

## 实现与参考

- [配置与认证]({{< relref "/docs/operations/configuration" >}})
- [Server extension SDK](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Extensions.Sdk/README.md)
- [TaskPilot extension](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/README.md)
- [Feishu extension](https://github.com/zxyao145/agw/blob/main/src/extensions/feishu/README.md)
- [ACP 部署配置](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
