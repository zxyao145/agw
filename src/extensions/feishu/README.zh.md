# 飞书扩展

在 `src` 工作区执行以下命令，构建飞书扩展安装包。

```bash
pnpm --filter @agw/extension-feishu build
```

构建产物位于 `src/extensions/feishu/dist`。飞书 SDK 的工作进程由 Server 作为子进程启动，因此运行 Server 的主机需要安装 Node.js，并确保 Server 能执行 `node` 命令。

## 接收并回答 Agent 的问题

1. 在 Server 上安装飞书扩展，打开 **System → Server extensions** 并启用扩展。
2. 在 Desktop 的 **Settings → Extensions** 中启用 Feishu。打开 **Feishu settings**，填写并保存飞书自建应用的 **App ID** 和 **App Secret**。该应用需要能发送消息，并通过长连接接收 `card.action.trigger` 事件。
3. 在 **Destinations** 中选择 **User**，填写名称和收件人在该应用中的 Open ID（`ou_…`）。目前每个应用可以配置一名用户和多个群聊。
4. 打开 **Settings → Capabilities → Tools → ask_user_question → Approval Channels**，启用负责接收和回答问题的用户。

新问题会以交互卡片的形式发送到你与机器人的私聊中。你可以在飞书或 AGW 中回答。系统收到第一条有效回答后，对话会继续。
