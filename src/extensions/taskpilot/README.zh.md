# TaskPilot

TaskPilot 将订阅的事件归入用户自己的事项，按顺序逐个执行回合。规则可以运行 Agent，也可以跟进 GitHub Pull Request 的交付。每个回合可以提出问题、发送通知、安排复查、发布 `taskpilot.*` 事件，还可以在无需调用工具的情况下请求修复回执。

## 构建

在 `src` 工作区执行以下命令。

```sh
pnpm --filter @agw/extension-taskpilot build
```

构建产物包括 `dist/manifest.json`、Server 程序集和随包发布的 Desktop 视图。生成的清单包含安装包中每个文件的校验值。

## Desktop

从 Desktop 的 **Extensions** 面板打开 TaskPilot。在 **Rules** 中按名称选择事件来源，留空表示接收所有符合条件的来源。在同一个搜索菜单中选择 Agent 或 Agentflow。如果要跟进 Pull Request 的交付，请在 **Integrations** 中选择已就绪的 GitHub 连接。

## Server API

TaskPilot 的接口位于 `/api/ext/taskpilot/` 下。Desktop 视图通过这些接口管理规则、事项、回合和复查，并查询交付状态。修改规则时，系统会写入新的修订版本，同时将托管订阅的更新请求写入扩展的发件箱。

扩展只发布清单允许的 `taskpilot.*` 事件。每次调用时，Server 运行时都会确定当前用户和本次调用使用的扩展 generation。
