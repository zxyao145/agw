# Agw

[English](README.md) · [简体中文](README.zh-CN.md) · [官方网站](https://agw-ai.dev/zh/) · [文档站点](https://docs.agw-ai.dev/zh/)

[![Desktop Release](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Desktop&logo=github)](https://github.com/zxyao145/agw/releases)
[![Server Docker Image](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Server%20Image&logo=docker)](https://github.com/zxyao145/agw/pkgs/container/agw)
[![License](https://img.shields.io/badge/license-Apache%202.0%20%2B%20Additional%20Conditions-blue)](LICENSE)

Agw 是自托管的多 Agent 工作平台。让 **Claude Code**、**Codex**、**Pi**、**ACP**、远程 **A2A** 和自定义 Agent 在同一个项目中接力工作，用 **Agentflow** 编排流程，再由定时任务、Webhook 或轮询事件触发执行。

Agw 基于 [Microsoft Agent Framework (MAF)](https://github.com/microsoft/agent-framework) 构建，提供 Web、Desktop 和 Mobile 客户端。

![Agentflow 编辑器：Codex 完成修改，Claude Code 审查，再由人选择返工或提交](medias/agentflow-editor.png)

> [!NOTE]
> Agw 处于 1.0 之前的持续开发阶段，目前不具备操作系统级或容器级沙箱隔离能力。请仅用于个人使用，或部署在可信环境供可信的小型团队使用；升级版本前请备份数据。

## 特色

### 不同引擎接力同一个对话

- 在同一个对话中切换 Agent，接手的 Agent 会收到已有讨论。例如，Codex 完成修改后切换到 Claude Code 审查，再切回 Codex 处理意见。
- 同一引擎可以创建多份 Agent 定义，各自选择模型和配置。例如，用两份 Claude Code 定义分别负责编写代码和审查代码。
- 交接的内容是对话中的公开文字，最多 32,000 个字符。

[多 Agent 上下文复用](https://docs.agw-ai.dev/zh/docs/features/shared-context/) · [接入外部 Agent](https://docs.agw-ai.dev/zh/docs/guides/external-agents/)

### 混合引擎的 Agentflow

- 每个节点选择自己的 Agent 和权限模式。一个节点等待回答时，同时进行的其他分支可以继续运行。
- 支持条件分支、并行与汇合、受控循环、嵌套 Agentflow 和 **Human Gate**，以及 **Concurrent**、**Handoff**、**Group Chat**、**Magentic** 四种协作模块。
- 可以从 **Checkpoint** 恢复，并从该位置继续执行。`InProcess` 模式的 Checkpoint 在 Server 重启后失效，`Distributed` 模式的 Checkpoint 保存在 PostgreSQL 中。

[Agentflow 使用指南](https://docs.agw-ai.dev/zh/docs/guides/agentflows/)

### 事件驱动的连续自动化

- 用 Timer、Webhook 或 HTTP 轮询触发 Agent 和 Agentflow。投递失败后自动重试，每次尝试都有记录。
- Agentflow 可以通过 **Publish Events** 节点发布事件，触发后续任务。
- 绑定 `agw-job` Skill 的 Agent 可以在对话中创建和管理定时任务。
- **TaskPilot** 扩展持续跟进事项，并处理 GitHub Pull Request 的审查、检查、合并、发布和线上版本核实。
- Job 使用 `FullAccess` 权限运行，包含 Human Gate 的流程需要在 Chat 中运行。

[事件中心与通知](https://docs.agw-ai.dev/zh/docs/guides/events/) · [Jobs](https://docs.agw-ai.dev/zh/docs/guides/jobs/) · [TaskPilot](src/extensions/taskpilot/README.md)

### 审查代码后直接交回 Agent

![在 diff 中为 Agent 的修改添加行评论](medias/diff-comments.png)

- 在 Files 中查看 Agent 修改的文件，在 diff 的具体行上写评论，再随下一条消息一起发送。
- Desktop 的 Git 扩展可以为一个功能选择多个仓库，并在每个仓库中创建同名分支的 worktree。
- 行评论支持 Web 和 Desktop，Mobile 可以浏览文件和 diff。

[文件浏览与 Git 变更审查](https://docs.agw-ai.dev/zh/docs/features/files-git/) · [Git 扩展](src/extensions/git/README.md)

### 从任意客户端或飞书回答 Agent

- Agent 等待回答或审批时，可以从 Web、Desktop 或 Mobile 打开同一个对话继续处理，也可以停止任务。
- 安装飞书扩展后，Agent 的提问会以卡片形式发送到飞书。在飞书或 Agw 中首先提交的有效回答生效。
- Web 和 Desktop 还可以用 Steer 向运行中的回合追加要求，支持的引擎见[引擎支持](#引擎支持)。

[Chat 与执行记录](https://docs.agw-ai.dev/zh/docs/guides/chat/) · [飞书扩展](src/extensions/feishu/README.md)

### 可以运行 Agent 的扩展系统

- **Desktop 扩展**可以发起 Agent 执行、调用模型，并添加视图、文件查看器、悬浮按钮和主题。每项权限都由用户批准。
- **Server 扩展**可以提供 Tools、Skills、事件来源、事件处理器、通知渠道和集成。
- Desktop 内置 Markdown、Git、Excalidraw、Image Viewer 和多套主题，以及飞书和 TaskPilot 的界面。
- 飞书、TaskPilot 和 Linear 的 Server 扩展需要另行构建，并在 Server 停机时安装。

[使用 Extensions](https://docs.agw-ai.dev/zh/docs/guides/extensions/) · [Desktop Extension SDK](src/clients/packages/extension-sdk/README.md) · [Server Extension SDK](src/server/Agw.Extensions.Sdk/README.md)

## 示例：编码、审查与提交

用一个 Agentflow 让 Codex 编写代码，由 Claude Code 审查，再由人决定下一步：

```mermaid
flowchart LR
    task["任务说明"] --> coding["Codex<br/>实现修改"]
    coding --> checkpoint["Checkpoint"]
    checkpoint --> review["Claude Code<br/>审查 diff"]
    review --> gate{"Human Gate"}
    gate -->|"继续修改"| coding
    gate -->|"确认提交"| commit["Codex<br/>提交代码"]
```

1. 各节点在同一个 Project 工作目录中读取和修改文件。
2. 在 Human Gate 中选择后续路径，并可以附上修改意见。
3. 需要重新审查时，从 Checkpoint 恢复，保留已经完成的编码步骤。

## 引擎支持

| 引擎 | 模型来源 | Steer | 权限模式 | `Distributed` 执行 |
| --- | --- | --- | --- | --- |
| 自定义 Agent | Agw 中的 Model Provider | 支持 | `AlwaysAsk`、`AllowSameArguments`、`FullAccess` | 支持 |
| Claude Code | Agw 中的 Model Provider 或本地配置 | 不支持 | `AlwaysAsk`、`AllowSameArguments`、`FullAccess` | 不支持 |
| Codex | Agw 中的 Model Provider 或本地配置 | 支持 | `FullAccess` | 不支持 |
| Pi | Agw 中的 Model Provider 或本地配置 | 支持 | `FullAccess` | 不支持 |
| ACP | Agent 自身的配置 | 不支持 | `InProcess` 支持三种，`Distributed` 使用 `FullAccess` | 支持 |
| A2A | 远程 Agent | 不支持 | `FullAccess`，工具由远程 Agent 管理 | 支持 |

目标不支持 Steer 时，新消息会加入队列，在当前回合成功结束后发送。Tools、MCP、Skills 和 Integrations 只对自定义 Agent 生效，外部 Agent 使用自身环境中的工具配置。

## 其他能力

- **自定义 Agent：** 组合模型、系统指令、Tools、MCP、Skills 和 Integrations，支持 Plan 与 Execute 模式和结构化 JSON 输出。
- **后台 Agent：** 自定义 Agent 可以把任务交给允许调用的其他 Agent，并读取结果。
- **Memory：** User Memory 保存个人偏好，Project Memory 保存项目知识。
- **A2A 服务端：** 通过标准的发现与协议端点对外提供 Agw 中的 Agent。
- **Integrations：** 使用 OAuth 2.0、API Key 或 AK/SK 创建用户级 Connection，包含 GitHub。
- **可观测性：** 查看执行追踪和 Token 用量，并可以通过 OpenTelemetry 导出。
- **多用户登录：** 支持管理员密码、具名 API Token 和 OIDC/OAuth2，每个第三方账号对应一个数据隔离的本地用户。

## 客户端界面

### Desktop

![Agw Desktop 的 Conversations 界面，展示项目标签页、会话历史和每周活动报告](medias/desktop-conversations.png)

![Agw Desktop 的 Appearance 界面，展示深色模式下的 Warm Minimalism 主题、字号设置和对话预览](medias/desktop-appearance.png)

### Mobile

<p align="center">
  <img src="medias/ios-conversations.png" alt="iOS 端的项目会话列表" width="31%">
  <img src="medias/ios-chat.png" alt="在 iOS 新对话中输入消息" width="31%">
</p>

## 快速开始

### 1. 选择安装方式

- **Desktop（推荐用于本机体验）：** 从 [GitHub Releases](https://github.com/zxyao145/agw/releases) 下载对应平台安装包。
  - `full`：包含 Desktop 与自包含本地 Server（作为当前用户级后台服务运行）。
  - `client`：仅包含 Desktop 客户端，用于连接已部署的 Server（Windows 同时提供免安装便携 ZIP）。
  - 支持平台：Windows x64、Linux x64、macOS x64 与 arm64（已完成 Developer ID 签名与 Apple 公证）。
- **Docker（自托管 Server + Web UI）：**

  ```bash
  docker run -d --name agw \
    -p 127.0.0.1:30816:8080 \
    -v agw-data:/data \
    ghcr.io/zxyao145/agw:latest
  ```

  基础镜像不包含 Claude Code、Codex、Pi 或 ACP 注册表中的外部 Agent，需要时请在派生镜像中自行安装。在反向代理后运行的配置示例见 [`deploy/compose.yaml`](deploy/compose.yaml)。
- **分离部署（Control Plane + Data Plane）：** 使用 `ghcr.io/zxyao145/agw-control-plane` 与 `ghcr.io/zxyao145/agw-data-plane`，搭配 PostgreSQL 与 Redis。分离部署使用 `Distributed` 执行，可以运行自定义 Agent、ACP 和 A2A Agent。详细配置见[部署指南](docs/4.Deployment.md)、[`deploy/compose.cluster.yaml`](deploy/compose.cluster.yaml)、[`deploy/nginx.split.conf.example`](deploy/nginx.split.conf.example) 和 [`deploy/k8s/`](deploy/k8s/README.md)。

### 2. 首次初始化

1. 在浏览器中打开 `http://localhost:30816/setup`。
2. 设置管理员密码（8 到 256 个字符）。通过 `localhost` 直接访问时只需输入密码；通过域名、反向代理、远程主机或容器端口映射访问时，还需要输入启动日志中打印的一次性 Setup Code（Docker 可通过 `docker logs agw` 查看）。
3. 提交表单后，系统自动完成数据库迁移与初始数据写入，随即进入应用，无需重启。

无人值守部署可通过环境变量 `Setup__AdminPassword` 注入初始密码。忘记管理员密码时，先停止 Server，再运行 `agw-server auth reset-password` 进行重置。

### 3. 连接客户端并完成第一次对话

1. **登录与授权：** Web 支持管理员密码或 OIDC/OAuth2 登录；Desktop Full 初始化后会自动创建 API Token 并存入操作系统凭据库；Desktop Client、Mobile 和自动化脚本需在 Web 的 **Settings → Server access** 中创建具名 API Token（请求头 `Authorization: Bearer agw_...`）。
2. **准备 Agent：** 选择一种方式。
   - 外部 Agent：在 Server 所在主机安装并登录对应的 CLI，或填写远程 A2A Agent 的 Agent Card URL，再创建 External Agent。
   - 自定义 Agent：依次添加 Provider、Model 与 Model Provider 关联，按供应商真实规格填写上下文窗口与最大输出 token 上限，再创建 Agent 并绑定需要的 Tools、MCP Tool Server、Skills 或集成 Connection。
3. **围绕 Project 工作：** 为 Project 指定 Server 可见的目录（`Project.Workspace`），在 Chat 中开展对话，并在流程稳定后编排为 Agentflow 或配置为 Job。

## 架构与部署

Agw 后端采用基于业务领域的模块化单体架构，由共享模块 `Agw.Host` 组合出三种可执行 Host：

- **Standalone（`Agw.Standalone.Host` / `agw-server`）：** 单进程整合管理服务、Web UI、SignalR 执行、A2A 与定时调度，默认使用 SQLite 和 `InProcess` 执行模式。
- **Control Plane（`Agw.ControlPlane.Host`）：** 负责初始化、认证管理、管理 API、静态 Web UI、通知中心以及 Events 定时调度与投递 Worker。
- **Data Plane（`Agw.DataPlane.Host`）：** 负责 SignalR 执行 Hub（`/api/hubs/exec`）、A2A 协议路由以及持久化执行 Worker。

```mermaid
flowchart LR
    subgraph clients["客户端"]
        web["Web (Next.js)"]
        desktop["Desktop (Electron)"]
        mobile["Mobile (Expo)"]
        a2a["A2A 客户端"]
    end

    subgraph server["Agw Server（Standalone 或分离 Host）"]
        cp["Control Plane<br/>管理界面 · Web UI · 认证<br/>Events · Jobs · Notifications · Extensions"]
        dp["Data Plane<br/>SignalR /api/hubs/exec · A2A<br/>Agent 与 Agentflow 执行"]
    end

    subgraph infra["数据与外部运行时"]
        db["SQLite / PostgreSQL"]
        redis["Redis（分离事件传输 / 回放）"]
        providers["Model Providers 与 MCP"]
        ext["Claude Code · Codex · Pi · ACP · A2A"]
    end

    web & desktop & mobile --> cp
    web & desktop & mobile & a2a --> dp
    cp <--> db
    dp <--> db
    cp <--> redis
    dp <--> redis
    dp --> providers
    dp --> ext
```

技术栈和模块说明见[架构说明](docs/2.Architecture.md)。数据目录、数据库、执行模式、OpenTelemetry、OIDC/OAuth2 登录、备份与升级见[部署指南](docs/4.Deployment.md)。

## 本地开发

需要 .NET 10 SDK、Node.js 26 和 pnpm 12.5.1。

```bash
# 仓库根目录
git config core.hooksPath .githooks
dotnet restore Agw.slnx
dotnet tool restore
dotnet watch --project src/server/Agw.Standalone.Host   # http://localhost:30816
```

在另一个终端中启动客户端：

```bash
cd src
pnpm install
pnpm dev:web        # http://localhost:3001
pnpm dev:desktop    # 独立 renderer，监听 http://localhost:3000
pnpm dev:mobile
```

测试、格式检查、API 类型生成、EF Core 迁移和打包见[开发指南](docs/1.Development.md)。

## 文档导航

| 分类 | 文档链接 |
| --- | --- |
| 用户文档站 | [docs.agw-ai.dev/zh/](https://docs.agw-ai.dev/zh/)（提供中英文安装、功能指南、运维与开发文档） |
| 架构与协议 | [架构说明](docs/2.Architecture.md) · [Agent 执行协议](docs/ws-flow.md) · [Execution 子系统](src/server/Agw.Agents.Execution/README.md) |
| 部署与运维 | [部署指南](docs/4.Deployment.md) · [单机 Compose](deploy/compose.yaml) · [集群 Compose](deploy/compose.cluster.yaml) · [Kubernetes](deploy/k8s/README.md) |
| 开发与设计 | [开发指南](docs/1.Development.md) · [模块组织](docs/human/4.module-organization.md) · [领域架构](docs/human/5.domain-architecture.md) · [Agentflow 指南](docs/designs/2.Agentflow.md) · [Chat Suggestions 设计](docs/designs/1.Chat%20Suggestions.md) |
| 客户端与扩展 | [Desktop](src/clients/desktop/README.md) · [Mobile](src/clients/mobile/README.md) · [Desktop Extension SDK](src/clients/packages/extension-sdk/README.md) · [Server Extension SDK](src/server/Agw.Extensions.Sdk/README.md) |
| 后端模块 | [Auth](src/server/Agw.Auth/README.md) · [Setup](src/server/Agw.Setup/README.md) · [Settings](src/server/Agw.Settings/README.md) · [Tools](src/server/Agw.Tools/README.zh-CN.md) · [Integrations](src/server/Agw.Integrations/README.zh-CN.md) · [Jobs](src/server/Agw.Jobs/README.zh-CN.md) · [Files](src/server/Agw.Files/README.zh-CN.md) |

## 许可协议

Agw 在 Apache License 2.0 协议之上增加了附加条款。个人使用与企业内部使用没有任何限制；向第三方提供托管服务或嵌入商业产品对外分发需要获取商业授权。完整条款见 [LICENSE](LICENSE)。
