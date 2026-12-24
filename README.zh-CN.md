# Agw

[English](README.md) · [简体中文](README.zh-CN.md) · [官方网站](https://agw-ai.dev/zh/) · [文档站点](https://docs.agw-ai.dev/zh/)

[![Desktop Release](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Desktop&logo=github)](https://github.com/zxyao145/agw/releases)
[![Server Docker Image](https://img.shields.io/github/v/release/zxyao145/agw?include_prereleases=true&sort=date&display_name=tag&label=Server%20Image&logo=docker)](https://github.com/zxyao145/agw/pkgs/container/agw)
[![License](https://img.shields.io/badge/license-Apache%202.0%20%2B%20Additional%20Conditions-blue)](LICENSE)

Agw 是一个基于 [Microsoft Agent Framework (MAF)](https://github.com/microsoft/agent-framework) 构建的自托管多 Agent 工作平台与 Agent 网关。它把自定义 Agent 以及 **Claude Code**、**Codex**、**Pi**、**ACP** 和远程 **A2A** 等外部 Agent 汇总到同一个界面中，围绕 Project 管理对话与工作目录，并通过 **Agentflow**、**Jobs**、**Events** 和 **Extensions** 支持多步骤协作与持续自动化。

![Agw Desktop 对话工作区](medias/desktop-chat.png)

> [!NOTE]
> Agw 处于 1.0 之前的持续开发阶段，目前不具备操作系统级或容器级沙箱隔离能力。请仅用于个人使用，或部署在可信环境供可信的小型团队使用；升级版本前请备份数据。

## 核心能力

### 统一 Agent 运行时与网关

- **自定义 Agent：** 自由组合 Model Provider、系统指令、Tools、MCP Tool Server、Skills 与集成 Connection；支持通过 Response Schema 输出结构化 JSON，通过 Mode ToolBlock 启用 Plan 与 Execute 模式。
- **外部 Agent：** 在同一平台中运行 **Claude Code**、**Codex**、**Pi**、**ACP** Agent 和远程 **A2A** Agent。Claude Code、Codex 和 Pi 可以选用 Agw 中配置的 Model Provider，也可以继续使用各自的本地配置。
- **A2A 协议暴露：** 通过标准的 A2A 发现与协议端点对外提供 Agw 中的 Agent。

### 围绕 Project 的工作区与对话

- **Project 与本地 Workspace：** 每个 Project 绑定一个 Server 进程可见的工作目录（`Project.Workspace`）。支持浏览项目文件、在 Desktop 中通过 Monaco 编辑器修改源码、查看 Git 差异，并直接把行级评论发送给 Agent。
- **交互式 Chat：** 支持文字与多张图片输入、在同一对话中随时切换 Agent、按权限模式审批工具调用，以及在执行期间将新消息加入队列等待处理。
- **记忆与可观测性：** 内置 User Memory 与 Project Memory，跨对话保存个人偏好与项目知识；提供执行追踪与 Token 用量面板，支持通过 OpenTelemetry 导出到 Tempo 或 Jaeger。

### 编排、事件与自动化

- **Agentflow：** 可视化有向工作流编排，支持组合 Agent、嵌套 Agentflow、Human Gate 人工审批、Checkpoint 检查点、受控循环，以及 **Concurrent（并发）**、**Handoff（交接）**、**Group Chat（群聊）** 和 **Magentic** 协作模块。
- **Jobs 与 Events：** 基于 `Agw.Events`（CloudEvents 接收、Timer 定时源、订阅、投递重试与每次尝试记录），按一次性、固定间隔或 Cron 计划运行 Agent 和 Agentflow。
- **通知中心：** 通过 `Agw.Notifications` 统一管理通知消息、人工回复与 Desktop 实时通知流。

### 扩展、集成与跨平台客户端

- **集成（Integrations）：** 基于内置集成（OAuth 2.0、API Key 或 AK/SK，包含 GitHub）创建用户级 Connection，并按需绑定到 Agent 与 Project。
- **扩展系统（Extensions）：** 同时支持 Server 扩展与 Desktop 扩展。内置扩展涵盖 Markdown（编辑与预览）、Git、Excalidraw、Image Viewer、飞书（Feishu）、TaskPilot、Linear 以及多套 Desktop 主题。
- **跨平台客户端与多用户认证：** 提供 **Web**、**Electron Desktop**（Windows、macOS、Linux）和 **Expo Mobile**（iOS、Android）客户端；支持管理员密码、具名 API Token 以及 OIDC/OAuth2 登录，每个第三方账号自动对应数据隔离的本地用户。

## 客户端与界面截图

### Desktop（桌面端）

![Agw Desktop 的 Conversations 界面，展示项目标签页、会话历史和每周活动报告](medias/desktop-conversations.png)

![Agw Desktop 的 Appearance 界面，展示深色模式下的 Warm Minimalism 主题、字号设置和对话预览](medias/desktop-appearance.png)

### Mobile（移动端）

<p align="center">
  <img src="medias/ios-conversations.png" alt="iOS 端的项目会话列表" width="31%">
  <img src="medias/ios-chat.png" alt="在 iOS 新对话中输入消息" width="31%">
  <img src="medias/ios-server-config.png" alt="在 iOS 中添加 Agw Server" width="31%">
</p>

## 典型场景

### 多 Agent 协作流程（Agentflow）

将不同职责的 Agent 与人工审批节点连接起来，并借助 Checkpoint 支持状态恢复与分支继续：

```mermaid
flowchart LR
    research["资料收集 Agent"] --> analysis["分析 Agent"]
    analysis --> draft["内容生成 Agent"]
    draft --> gate["Human Gate 人工审批"]
    gate --> publish["发布与归档 Agent"]
```

### 事件驱动与定时自动化（Jobs）

先在 Chat 中验证任务步骤与工具权限，再交给定时计划或事件触发持续运行，并保留完整追踪记录：

```mermaid
flowchart LR
    trigger["人工触发 / Cron / 事件"] --> exec["Agent 或 Agentflow 执行"]
    exec --> review["人工审核与通知"]
    review --> record["持久化历史与追踪"]
```

常见自动化任务包括：每日经营数据汇总、GitHub Issue 与 Pull Request 分类总结、依赖安全与文档漂移定期巡检、周报与发布说明生成，以及定时同步内部系统数据。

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
- **分离部署（Control Plane + Data Plane）：** 使用 `ghcr.io/zxyao145/agw-control-plane` 与 `ghcr.io/zxyao145/agw-data-plane`，搭配 PostgreSQL 与 Redis。详细配置见[部署指南](docs/4.Deployment.md)、[`deploy/compose.cluster.yaml`](deploy/compose.cluster.yaml)、[`deploy/nginx.split.conf.example`](deploy/nginx.split.conf.example) 和 [`deploy/k8s/`](deploy/k8s/README.md)。

### 2. 首次初始化

1. 在浏览器中打开 `http://localhost:30816/setup`。
2. 设置管理员密码（8 到 256 个字符）。通过 `localhost` 直接访问时只需输入密码；通过域名、反向代理、远程主机或容器端口映射访问时，还需要输入启动日志中打印的一次性 Setup Code（Docker 可通过 `docker logs agw` 查看）。
3. 提交表单后，系统自动完成数据库迁移与初始数据写入，随即进入应用，无需重启。

无人值守部署可通过环境变量 `Setup__AdminPassword` 注入初始密码。忘记管理员密码时，先停止 Server，再运行 `agw-server auth reset-password` 进行重置。

### 3. 连接客户端并完成第一次对话

1. **登录与授权：** Web 支持管理员密码或 OIDC/OAuth2 登录；Desktop Full 初始化后会自动创建 API Token 并存入操作系统凭据库；Desktop Client、Mobile 和自动化脚本需在 Web 的 **Settings → Server access** 中创建具名 API Token（请求头 `Authorization: Bearer agw_...`）。
2. **配置模型：** 依次添加 Provider、Model 与 Model Provider 关联，并按供应商真实规格填写上下文窗口与最大输出 token 上限。
3. **创建 Agent：** 定义自定义 Agent 或接入外部 Agent，按需绑定 Tools、MCP Tool Server、Skills 或集成 Connection。
4. **围绕 Project 工作：** 为 Project 指定 Server 可见的目录（`Project.Workspace`），在 Chat 中开展对话，并在流程稳定后编排为 Agentflow 或配置为 Job。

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

### 技术栈

| 层级 | 技术选型 |
| --- | --- |
| 后端 | .NET 10、ASP.NET Core、SignalR、EF Core（SQLite 与 PostgreSQL）、Microsoft Agent Framework（`Microsoft.Agents.AI`）、MCP C# SDK、A2A .NET SDK、Serilog、OpenTelemetry |
| Web 与共享 UI | Next.js 16（App Router）、React 19、Tailwind CSS 4、shadcn/ui（Radix UI）、TanStack Query 5、React Flow、Monaco Editor |
| Desktop | Electron 44、Electron Forge、独立隔离的 Extension Host |
| Mobile | Expo SDK 57、Expo Router、React Native |
| 客户端工具链 | pnpm Workspace、Turborepo、oxlint、oxfmt |

### 常用配置说明

后端遵循标准 ASP.NET Core 配置优先级链，基础配置模板见 [`src/server/Agw.Host/appsettings.json`](src/server/Agw.Host/appsettings.json)：

- `AgwDataDir`：保存数据库、`skills/` 与 Data Protection `keys/`（默认路径在 macOS 上为 `~/Library/Application Support/Agw`，Linux 上为 `~/.local/share/agw`，Windows 上为 `%LOCALAPPDATA%\Agw`，容器中为 `/data`）。
- `Database:Provider` 与 `Database:ConnectionString`：支持 `sqlite`（默认）和 `postgres`。
- `Execution:Provider`：支持 `InProcess`（默认）与 `Distributed`（分布式模式要求 PostgreSQL 作为数据库与锁提供方，事件流可选 PostgreSQL 或 Redis）。
- `OpenTelemetry:OtlpEndpoint`：默认留空；填入 Collector 地址即可导出 traces、metrics 与日志。

分离部署、反向代理、OIDC/OAuth2 登录、ACP Agent 安装、备份与版本升级详见[部署指南](docs/4.Deployment.md)。

## 本地开发

### 环境要求

- **.NET 10 SDK**
- **Node.js 26**
- **pnpm 12.5.1**
- 带 Buildx 的 Docker（仅构建容器镜像时需要）

### 安装依赖与启动

```bash
# 仓库根目录
git config core.hooksPath .githooks
dotnet restore Agw.slnx
dotnet tool restore

# 客户端工作区
cd src
pnpm install
```

在独立终端中分别启动后端（`http://localhost:30816`）与所需客户端：

```bash
# 后端（仓库根目录）
dotnet watch --project src/server/Agw.Standalone.Host

# Web（src/ 目录，监听 http://localhost:3001，自动代理 /api 与 /openapi 到 :30816）
pnpm dev:web

# Desktop（src/ 目录，独立 renderer 监听 http://localhost:3000）
pnpm dev:desktop

# Mobile（src/ 目录，同时提供 pnpm android:mobile 与 pnpm ios:mobile）
pnpm dev:mobile
```

### 验证命令

```bash
# 仓库根目录
dotnet build Agw.slnx
dotnet test Agw.slnx
dotnet csharpier check .

# src/ 目录
pnpm build
pnpm lint
pnpm test
pnpm fmt:check
```

修改后端 API 定义后，在 `src/` 下运行 `pnpm gen:api` 更新类型化客户端；调整项目引用、模块边界、实体或 Behavior 后，运行 `dotnet test tests/Agw.Architecture.Tests` 校验架构约束。单个测试执行、EF Core 迁移、PostgreSQL 集成测试以及发布打包（`publish.sh` 与 `pnpm release:desktop`）详见[开发指南](docs/1.Development.md)和[部署指南](docs/4.Deployment.md)。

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
