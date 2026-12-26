---
title: "用飞书接收通知与回答提问"
description: "配置飞书自建应用或群机器人，把 Agent 的提问和通知发送到飞书。"
weight: 107
lastmod: 2026-12-26
translationKey: docs/guides/feishu
---

飞书扩展把 AGW 的通知发送到飞书，也能让你直接在飞书卡片中回答 Agent 的提问。人不在电脑前时，任务不必一直等待。同样支持 Lark。

## 选择连接方式

| 连接方式 | 能做什么 | 需要准备 |
| --- | --- | --- |
| **Custom app**（自建应用） | 发送通知到用户或群聊，在私聊卡片中回答提问 | App ID 和 App Secret |
| **Group bot Webhook**（群机器人） | 只向一个群发送通知 | 机器人的 Webhook 地址，可选签名密钥 |

需要在飞书中回答问题时，选择自建应用。

## 前提

- 管理员已在 Server 上安装并启用飞书扩展，参见 [Server 扩展与 ACP 主机配置]({{< relref "/docs/operations/extensions" >}})。Server 主机需要能运行 `node`，并能访问飞书开放平台。
- 使用自建应用时，在飞书开放平台创建应用，开通发送消息的权限，并通过长连接订阅卡片回调 `card.action.trigger`。

## 配置步骤

1. 在 Desktop 的 **Settings → Extensions** 中核对权限并启用飞书扩展，打开 **Feishu settings**。
2. 新建应用：选择 **Connection mode** 和 **Platform**（Feishu 或 Lark），填写 **App ID** 和 **App Secret**，保存后验证凭据。使用群机器人时填写 **Webhook URL**。
3. 在 **Destinations** 中添加接收目标：

   | Kind | 填写内容 |
   | --- | --- |
   | User | 名称，以及该用户在此应用中的 Open ID（`ou_…`） |
   | Chat | 从列表中选择已发现的群，或填写 Chat ID（`oc_…`） |

   每个应用目前支持一个用户和多个群聊。先把机器人加入目标群，再选择群聊。
4. 对目标发送一条测试消息，确认能够收到。

## 在飞书中回答提问

1. 在 Desktop 打开 **Settings → Capabilities → Tools → ask_user_question**。
2. 在 **Approval Channels** 中启用负责接收提问的用户。**System**（在对话中回答）始终开启。
3. 在 Chat 中让 Agent 提一个问题，例如“先用选择题问我希望输出哪种格式”。

提问会以卡片形式发送到机器人私聊。在飞书或 AGW 中都可以回答，先提交的有效回答生效，对话随后继续。

这个入口处理 Agent 通过 `ask_user_question` 提出的问题。工具审批和 Agentflow 的 Human Gate 仍在 AGW 中处理。

## 让 Agent 主动发送通知

为自定义 Agent 配置 **Notification** ToolBlock 后，它可以查询可用的通知目标、发送通知并检查送达状态。例如，在每日检查任务的指令中写明“发现失败时，向飞书发送一条包含失败项的通知；全部正常时不发送”。

## 排查

| 现象 | 检查 |
| --- | --- |
| 凭据验证失败 | App ID、App Secret 与所选平台是否一致，Server 是否能访问该平台 |
| 找不到群聊 | 机器人是否已加入群 |
| 收到卡片但点击无反应 | 是否已通过长连接订阅 `card.action.trigger`，应用版本是否已发布 |
| 没有收到提问 | **Approval Channels** 是否启用了该用户 |
| 扩展显示错误 | Server 主机的 `PATH` 中是否有 `node`，查看 Server 日志 |

## 实现与参考

- [Feishu extension](https://github.com/zxyao145/agw/blob/main/src/extensions/feishu/README.md)
- [Notification tools](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Notifications/Application/Tools)
