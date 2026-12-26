---
title: "Shortcuts"
description: "Keys for the Chat composer, Desktop workspace, files, and Agentflow editor."
weight: 40
lastmod: 2026-12-26
translationKey: docs/reference/shortcuts
---

`Cmd/Ctrl` means `Cmd` on macOS and `Ctrl` on Windows and Linux.

## Chat composer

In Web and Desktop:

| Key | Action |
| --- | --- |
| `Enter` or `Ctrl+Enter` | Send the message |
| `Shift+Enter` | New line |
| `Alt+Enter` | While a turn runs, submit the other way: switches between Queue and Steer |
| `/` | At the start of a line or after a space, suggest Skills, tools, or slash commands |
| `@` | Search files in the current Project |
| `↑` / `↓` | Move through suggestions |
| `Enter` or `Tab` | Accept the highlighted suggestion |

After **Expand input** enlarges the composer, `Enter` inserts a new line and you submit with the send button. This suits longer requests.

When editing a queued message, `Ctrl+Enter` or `Shift+Enter` saves and `Esc` cancels.

## Desktop workspace

| Key | Action |
| --- | --- |
| `Cmd/Ctrl+W` | Close the current tab |
| `Shift+Cmd/Ctrl+W` | Close the window |
| `Ctrl+Tab` | Next tab |
| `Ctrl+Shift+Tab` | Previous tab |

Clicking a conversation or file opens it in the preview tab, which the next click replaces. Double-clicking, dragging, or editing keeps the tab open.

## Files and diffs

| Key | Action |
| --- | --- |
| `↑` / `↓` | Move in the file tree |
| `Home` / `End` | Go to the first or last item |
| `Cmd/Ctrl+S` | Save in a Desktop file viewer |
| `Cmd/Ctrl+Enter` or `Shift+Enter` | Submit the line comment you are writing |
| `Esc` | Cancel the line comment |

In the Git extension's **Repositories** sidebar, `⌘Enter` on macOS or `Ctrl+Enter` elsewhere commits with the message you typed.

## Agentflow editor

With the focus on the canvas:

| Key | Action |
| --- | --- |
| `Cmd/Ctrl+Z` | Undo |
| `Cmd/Ctrl+Shift+Z` or `Ctrl+Y` | Redo |
| `Cmd/Ctrl+A` | Select all nodes |
| `Cmd/Ctrl+C` / `Cmd/Ctrl+V` | Copy and paste nodes |
| `Cmd/Ctrl+D` | Duplicate the selected nodes |
| `Cmd/Ctrl+F` | Search the node library |
| `Delete` or `Backspace` | Delete the selected nodes or connection |

## Implementation and references

- [Composer](https://github.com/zxyao145/agw/blob/main/src/clients/packages/chat/src/ui-web/components/message/user-input.tsx)
- [Desktop menu](https://github.com/zxyao145/agw/blob/main/src/clients/desktop/src/main/app-menu.ts)
- [Agentflow canvas](https://github.com/zxyao145/agw/blob/main/src/clients/packages/agents/src/ui-web/pages/agentflows/components/use-agentflow-canvas-keyboard.ts)
