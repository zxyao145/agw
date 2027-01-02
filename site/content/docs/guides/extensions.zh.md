---
title: "使用 Extensions"
description: "在 Desktop 和 Server 中安装、启用、配置与管理扩展，切换文件查看器与界面主题。"
weight: 105
lastmod: 2027-01-02
translationKey: docs/guides/extensions
---

AGW 支持通过扩展为桌面工作区和服务端增加额外能力。Desktop 扩展用于增强本地文件查看、工作区视图和界面主题；Server 扩展用于向服务端增加业务接口、事件处理、通知渠道和专属 Skills，并可附带对应的 Desktop 视图。

## Desktop 扩展

Desktop 随安装包内置了一组常用扩展，首次启动时默认启用，可按需停用或卸载：

| 内置扩展 | 用途 |
| --- | --- |
| **Markdown** | 打开 `*.md` / `*.markdown` 与文本文件，提供 **Mixed**（分块编辑）、**Preview**（只读渲染）与 **Code**（Monaco 代码编辑与格式化）三种视图，支持 Mermaid 图表渲染与文件编码切换 |
| **Image Viewer** | 查看 PNG、APNG、JPEG、GIF、WebP、AVIF、BMP、ICO 与 SVG 图片，支持缩放、拖拽平移与像素/文件大小显示 |
| **Git** | 在 Ribbon 增加 **Repositories** 侧边栏与 **Git** 管理视图，按目录约定管理主分支检出与[功能 worktree]({{< relref "/docs/guides/git-worktrees" >}})，浏览任意分支和未提交变更 |
| **Soft Theme** | 提供柔和色调的浅色与深色主题 |
| **暖纸山居** | 提供带有山水背景的浅色与深色主题 |

在 **Settings → Extensions → Marketplace** 中可以按需安装 Excalidraw、Warm Minimalism Theme、[极昼冰川](https://agw-ai.dev/zh/extensions/svalbard-fjord-theme/)、[浮光掠影](https://agw-ai.dev/zh/extensions/turrell-halo-theme/)和[漆器莳绘](https://agw-ai.dev/zh/extensions/urushi-makie-theme/)。如果升级前使用的是内置版本，请从市场安装需要的扩展。用户自行安装的副本和扩展数据会保留。

### 安装与管理步骤

前提：已打开 AGW Desktop 并连接到目标 Server（安装本地文件夹或 `.zip` 包时无需连接远程 Server）。

1. 打开 **Settings → Extensions**（选择主题分类可只查看主题扩展）。
2. 选择安装来源：
   - **Marketplace** 中可以按名称或作者搜索扩展。对于标记为 **Desktop** 的扩展，选择 **Install** 或 **Update**，核对权限并确认安装。
   - **从文件夹安装**：选择包含 `manifest.json` 的扩展目录。
   - **从 `.zip` 包安装**：在[扩展市场](https://agw-ai.dev/zh/extensions/#desktop)下载 Desktop 扩展，核对详情页中的 SHA-256 后选择 ZIP 文件。
   - 已连接的 Server 启用 TaskPilot、Feishu 等组合扩展后，Desktop 自动同步对应的视图包。
3. 点击启用扩展。Desktop 会在独立的确认窗口中列出该扩展请求的全部权限；涉及本地文件读写、云端文件写入、仓库操作、会话执行、A2A、对话观察或读取剪贴板等高风险权限会以警示颜色标出。核对后确认授权。
4. 启用后检查预期入口：
   - 带 Ribbon 或视图的扩展会出现在左侧 Ribbon 或主区标签页。
   - 文件查看器会在打开匹配后缀的文件时显示在文件标题栏右侧；可点击切换查看器，或在 **More** 菜单中设为该文件类型的默认查看器。
   - 主题扩展会出现在 **Settings → Appearance** 的主题列表中，可与 System / Light / Dark 模式组合使用。

在扩展详情页可以执行 **Reload**（重新加载扩展）、停用、**Uninstall**（卸载时可选择是否同时删除扩展数据目录），也可以打开扩展目录或数据目录。如果扩展导致界面异常，可通过托盘菜单的 **Reload without extensions** 进入安全模式，再在 **Settings → Extensions** 点击 **Resume extensions** 恢复。

## Server 扩展

在单实例 Standalone 上，以管理员身份打开 Desktop 的 **Settings → Extensions → Marketplace → Server management** 或 Web 的 **System → Server extensions**。在 **Marketplace** 选择版本并确认安装，Server 无需重启即可启用扩展。Desktop 会自动同步配套视图。配置私有源、升级和卸载的步骤见[在线管理说明]({{< relref "/docs/operations/extensions" >}})。

### 手动安装

在扩展市场下载 [Server](https://agw-ai.dev/zh/extensions/#server) 或 [Desktop + Server](https://agw-ai.dev/zh/extensions/#combined) 扩展的 ZIP。也可以在 Desktop 市场选择 **Download ZIP**。核对 SHA-256 后，停止所有相关 Host，将完整安装包解压到每台 Host 的 `Extensions:Directory` 下独立的子目录，确保 `manifest.json` 位于该子目录的根部。更新时请替换整个子目录。

Server 扩展在 AGW Host 进程中运行。仓库中提供以下扩展。

- **Linear**：让 Agent 读取 Linear 中的 issue、项目与评论，并可按需授予写入权限，参见[配置 Integrations]({{< relref "/docs/guides/integrations" >}})。
- **TaskPilot**（[使用方法]({{< relref "/docs/guides/taskpilot" >}})）：将事件中心订阅的事件转化为用户自己的事项与串行执行回合，支持驱动 Agent 或通过用户的 GitHub Connection 管理 Pull Request 投递，并提供 Desktop 主视图。
- **飞书（Feishu）**（[使用方法]({{< relref "/docs/guides/feishu" >}})）：提供飞书通知渠道、卡片交互与账号身份绑定，并提供 Desktop 设置视图。

### 启用手动安装的扩展

前提：管理员已在所有相关 Host 停机时放入扩展目录并完成重启，配置方法见[Server 扩展与 ACP 主机配置]({{< relref "/docs/operations/extensions" >}})。

1. 管理员登录 Web，打开 **System → Server extensions**（`/extensions`）。
2. 核对已扫描到的扩展版本与当前 Host 的运行状态，点击启用。新发现的扩展默认为停用状态；启用设置对所有 Host 生效。
3. 启用后即可直接使用扩展提供的能力：
   - 扩展注册的 Skills 会自动参与运行时能力组合，无需在 **Skills** 页面手动导入或绑定。
   - 扩展注册的通知渠道与事件处理器会在 **Events** 与 **Notifications** 中可用。
   - 若扩展附带 Desktop 视图，等待同步完成后，在 Desktop 的 **Settings → Extensions** 中核对权限并启用。

停用或移除 Server 扩展后，原有启用设置、扩展业务表、迁移历史和数据目录会被保留。

## 限制与延伸阅读

- Desktop 扩展的网络访问受其声明并获批的 `hostPermissions` 限制；查看器或后台页异常时，可在扩展详情页查看最近被拦截的请求。
- 多 Host 部署仍需手动安装扩展并协调各 Host 重启。
- 运维部署细节见[Server 扩展与 ACP 主机配置]({{< relref "/docs/operations/extensions" >}})。
- 开发自定义扩展见[开发 Server 与 Desktop 扩展]({{< relref "/docs/development/extension-sdk" >}})。

## 实现与参考

- [Desktop extension runtime](https://github.com/zxyao145/agw/blob/main/src/clients/desktop/README.md)
- [Server extension SDK](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Extensions.Sdk/README.md)
- [TaskPilot extension](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/README.md)
- [Feishu extension](https://github.com/zxyao145/agw/blob/main/src/extensions/feishu/README.md)
