---
title: "Chat and execution history"
description: "Run conversations, attach images, queue or steer turns, handle human input, and inspect execution state."
weight: 40
lastmod: 2026-12-26
translationKey: docs/guides/chat
---

Chat is where you send tasks to an agent or agentflow and inspect the results. Keep related questions in one conversation to retain the discussion and tool activity; start another conversation for a different topic.

Connect to the intended Server and prepare a working agent or agentflow. For an initial setup, follow [Your first conversation]({{< relref "/docs/start/first-chat" >}}).

## An interaction

1. Open Chat and select the Project: in Desktop, use the project tabs at the top of the window; in Web, use the dropdown at the top of the left sidebar. Then choose the execution target in the selector at the top-left of the message box.
2. Enter the task, optionally attach images, and press Enter or click the send button. Shift+Enter inserts a new line. For longer text, click **Expand input** to enlarge the composer; Enter then inserts a new line.
3. Read streamed output and tool activity. Handle approval or user input requests in the conversation.
4. Review the conversation history and final execution state.

Web, Desktop, and Mobile accept text plus JPEG, PNG, GIF, or WebP images. Paste images in Web and Desktop; choose them from the photo library on Mobile. A message may contain up to five images, each at most 5 MB and at most 10 MB combined. Image understanding also depends on the model. When Codex generates or views images, those images are saved in chat history and displayed in Web and Desktop chat.

![AGW Desktop chat: select a Project and Agent, then enter a message.](/images/screenshots/desktop-chat.png)
{caption="AGW Desktop chat: select a Project and Agent, then enter a message."}

## Message box helpers

| Action | Effect |
| --- | --- |
| Type `/` at the start of a line or after a space | Shows command suggestions: available Skills and Tools for custom agents, or Claude Code's slash commands |
| Type `@` | Searches files in the current Project, showing up to 8 matches |
| Arrow keys and Enter | Move through and select suggestions |
| **+** button | Turns on Plan mode (custom agents with the Mode ToolBlock) or inserts Skills and Tools |
| Lightning button | Opens **Quick Text Insert** to insert text maintained on the **Quick prompts** page |
| Permission menu | Chooses the tool permission mode; changes apply to the next turn |
| **Go to latest message** / **Go to first message** | Jump to the newest message, or load the full history and jump to the first message |

The **Quick prompts** page has **My prompts** (entries of the current user) and **System prompts** (visible to all users, editable only by the administrator). Web opens it from the navigation; Desktop opens it from Settings.

## Queue and steer while a turn runs

While a turn is running, the composer stays editable in Web and Desktop so you can submit follow-up messages without waiting:

- **Queue**: sends your message automatically after the current turn completes successfully. Queued items appear above the composer, where you can edit or remove them, or click **Resume** if a failed or interrupted turn pauses the queue. The queue lives in memory for the current client session and is cleared if you stop the run or reload the page.
- **Steer**: delivers your message into the active turn (up to 8 pending inputs by default). Custom agents receive it after the current tool batch and before the next model call; Codex and Pi receive it through their own engines while they run. When a target supports steering, use the split send button or `Alt+Enter` to choose between **Queue** and **Steer**. When a target does not support steering, submissions fall back to **Queue**.

| Target | `InProcess` | `Distributed` |
| --- | --- | --- |
| Custom agent | Steer | Steer |
| Codex, Pi | Steer | Cannot run |
| Claude Code | Queue | Cannot run |
| ACP, remote A2A | Queue | Queue |

While an Agentflow runs, Steer goes to a running Agent node. Whether the node accepts it depends on the type of agent it uses.

## Understand progress

| What you see | What to do |
| --- | --- |
| Replies or tool activity keep arriving | Wait for completion and watch for errors |
| A tool approval request | Inspect the operation, arguments, and paths before deciding |
| A request for information | Answer in the current conversation so work can continue |
| Execution has finished | Check the reply and, for file work, the actual files or diff |
| An error or lost connection | Check execution state before retrying to avoid duplicate actions |

Icons in the conversation list show each conversation's status: **Running** means it is still running, **Last turn failed** means the previous turn failed, and **Last turn interrupted** means the previous turn was interrupted.

After a turn ends with a Result, its tool activity and intermediate messages collapse into one “Worked for …” line that you can expand. Model reasoning starts collapsed; click **Expand reasoning** to read it. Hovering over a user message or Result shows its time and a **Copy message** button.

A successful execution still needs a result check. For a documentation edit, inspect the changes as well as the agent’s completion message.

## Conversation list and settings

The top of the conversation list refreshes the list, deletes all history (**Delete All History**), and opens **Conversation Settings** through the Info button. Each conversation can be renamed or deleted.

Conversation Settings shows the conversation ID, message count, and creation and update times, **Engine Sessions** (for listing and archiving External Agent provider sessions when the conversation is not running), and two execution settings:

- **Only Stream Turn Result** (shown as **Only Turn Result** in Web): streams only each turn's Result and automatically declines questions and tool approvals that need a person; the full history is still saved. It applies only to external agents and to custom agents with Generate Turn Summary enabled, starting with the next turn.
- **Environment Variables**: environment variables sent with each execution.

These settings are stored per Project in the current client, so another device or browser needs its own settings.

## State and connections

Closing a page or losing a connection does not cancel execution. A turn that is waiting for an approval, user input, or a HumanGate keeps waiting. After you reconnect, or open the same conversation in another client, you can answer it or stop the task. In InProcess mode, a Server restart interrupts running and waiting turns. Use the explicit interrupt action to stop a task.

When the connection drops, the UI shows “Reconnecting to Server…” and retries automatically; click **Retry now** to retry immediately. After reconnecting, the client restores execution state; check whether the task is running, awaiting input, or finished.

Desktop gives each Server/Project/Conversation combination an independent execution connection. Switching Project tabs detaches the visible subscriber without automatically stopping background work. A status dot on each project tab shows background work, and closing a tab with a running task asks for confirmation first. Inside each Project, conversations, files, and extension views open in Main Workspace tabs (single-clicking opens a preview tab; double-clicking, dragging, or editing keeps it open), alongside a separate **Floating Chat** panel that extensions can open with context. Jobs, Events, and Notifications fill the workspace and temporarily hide the sidebar and tab bar.

## History

The server persists conversation and tool activity in batches. The Host template sets a 10-second flush interval; code falls back to five seconds when omitted. Live output that has not yet flushed is not confirmed durable history.

A conversation opens at its most recent messages, and scrolling up loads 50 older messages at a time. Desktop also offers user input navigation, which lists every user input in the conversation, including early inputs that are not loaded yet; selecting one jumps to it and loads older history as needed.

When a turn is interrupted or fails, unfinished messages and messages with fatal errors stay visible in the conversation but are excluded from later turns' model context and from handoffs to another agent.

To see what the model actually received or why a tool failed, use [execution traces]({{< relref "/docs/guides/observability" >}}).

If the UI looks wrong, first check the selected Server and conversation, then pending input requests and Server logs. Workspace and permission changes take effect on the next turn.

## Implementation and references

- [Conversation persistence](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents.Execution/Persistence/README.md)
- [Execution connections](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents.Execution/README.md)
