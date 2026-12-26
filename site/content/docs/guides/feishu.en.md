---
title: "Notifications and answers in Feishu"
description: "Set up a Feishu app or group bot to receive notices and answer agent questions away from AGW."
weight: 107
lastmod: 2026-12-26
translationKey: docs/guides/feishu
---

The Feishu extension sends AGW notifications to Feishu and lets you answer agent questions from a card, so a task does not have to wait until you are back at your computer. Lark is supported as well.

## Choose a connection mode

| Mode | What it can do | What you need |
| --- | --- | --- |
| **Custom app** | Notify a user or group chats, and receive answers in a private chat card | App ID and App Secret |
| **Group bot Webhook** | Notify one group only | The bot's Webhook URL and an optional signing secret |

Choose a custom app if you want to answer questions in Feishu.

## Prerequisites

- An administrator has installed and enabled the Feishu extension on the Server. See [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}). The host must be able to run `node` and reach the Feishu open platform.
- For a custom app, create it in the Feishu open platform, grant permission to send messages, and subscribe to the `card.action.trigger` callback over a long connection.

## Configure it

1. In Desktop, review the permissions and enable Feishu under **Settings → Extensions**, then open **Feishu settings**.
2. Create an application: choose **Connection mode** and **Platform** (Feishu or Lark), enter the **App ID** and **App Secret**, save, and verify the credentials. For a group bot, enter the **Webhook URL**.
3. Add recipients under **Destinations**:

   | Kind | What to enter |
   | --- | --- |
   | User | A name and the user's Open ID for this app (`ou_…`) |
   | Chat | A discovered chat from the list, or a Chat ID (`oc_…`) |

   Each app currently supports one user and several group chats. Add the bot to a group before selecting that chat.
4. Send a test message to the destination and confirm it arrives.

## Answer questions in Feishu

1. In Desktop, open **Settings → Capabilities → Tools → ask_user_question**.
2. Under **Approval Channels**, enable the user who should receive questions. **System** (answering in chat) is always on.
3. Ask an agent to put a question to you in Chat, for example “First give me a multiple-choice question about the output format.”

Questions arrive as cards in the bot's private chat. Answer in Feishu or in AGW; the first valid answer counts and the conversation continues.

This channel covers questions asked through `ask_user_question`. Tool approvals and Agentflow Human Gates are still handled in AGW.

## Let an agent send notices

With the **Notification** ToolBlock, a custom agent can look up destinations, send a notice, and check delivery. For a daily check, the instructions could say “When something fails, send a Feishu notice listing the failures. Send nothing when everything passes.”

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Credential verification fails | Whether App ID, App Secret, and platform match, and whether the Server can reach the platform |
| A group chat is missing | Whether the bot has joined the group |
| Clicking a card does nothing | Whether `card.action.trigger` is subscribed over a long connection and the app version is published |
| Questions do not arrive | Whether the user is enabled under **Approval Channels** |
| The extension reports an error | Whether `node` is on the Server's `PATH`; check the Server logs |

## Implementation and references

- [Feishu extension](https://github.com/zxyao145/agw/blob/main/src/extensions/feishu/README.md)
- [Notification tools](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Notifications/Application/Tools)
