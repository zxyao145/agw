---
title: "快捷键"
description: "Chat 输入框、Desktop 工作区、文件与 Agentflow 编辑器中的按键。"
weight: 40
lastmod: 2026-12-26
translationKey: docs/reference/shortcuts
---

表中的 `Cmd/Ctrl` 表示 macOS 使用 `Cmd`，Windows 与 Linux 使用 `Ctrl`。

## Chat 输入框

适用于 Web 与 Desktop。

| 按键 | 作用 |
| --- | --- |
| `Enter` 或 `Ctrl+Enter` | 发送消息 |
| `Shift+Enter` | 换行 |
| `Alt+Enter` | 回合运行期间，用另一种方式提交：在 Queue 与 Steer 之间切换 |
| `/` | 在行首或空格后输入，显示 Skill、工具或斜杠命令 |
| `@` | 搜索当前 Project 中的文件 |
| `↑` / `↓` | 在建议列表中移动 |
| `Enter` 或 `Tab` | 选中当前建议 |

点击 **Expand input** 放大输入框后，`Enter` 用于换行，需要点击发送按钮提交。编写较长的要求时可以使用这个方式。

编辑排队中的消息时，`Ctrl+Enter` 或 `Shift+Enter` 保存，`Esc` 取消。

## Desktop 工作区

| 按键 | 作用 |
| --- | --- |
| `Cmd/Ctrl+W` | 关闭当前标签页 |
| `Shift+Cmd/Ctrl+W` | 关闭窗口 |
| `Ctrl+Tab` | 切换到下一个标签页 |
| `Ctrl+Shift+Tab` | 切换到上一个标签页 |

单击会话或文件会在预览标签页中打开，下一次单击会替换它。双击、拖动或编辑后，标签页会保持打开。

## 文件与差异

| 按键 | 作用 |
| --- | --- |
| `↑` / `↓` | 在文件树中移动 |
| `Home` / `End` | 移动到第一项或最后一项 |
| `Cmd/Ctrl+S` | 在 Desktop 的文件查看器中保存 |
| `Cmd/Ctrl+Enter` 或 `Shift+Enter` | 提交正在编写的行评论 |
| `Esc` | 取消行评论 |

在 Git 扩展的 **Repositories** 侧栏中填写提交信息时，macOS 按 `⌘Enter`、其他系统按 `Ctrl+Enter` 提交。

## Agentflow 编辑器

焦点位于画布时可用：

| 按键 | 作用 |
| --- | --- |
| `Cmd/Ctrl+Z` | 撤销 |
| `Cmd/Ctrl+Shift+Z` 或 `Ctrl+Y` | 重做 |
| `Cmd/Ctrl+A` | 选中全部节点 |
| `Cmd/Ctrl+C` / `Cmd/Ctrl+V` | 复制、粘贴节点 |
| `Cmd/Ctrl+D` | 复制并添加所选节点 |
| `Cmd/Ctrl+F` | 搜索节点库 |
| `Delete` 或 `Backspace` | 删除所选节点或连线 |

## 实现与参考

- [Composer](https://github.com/zxyao145/agw/blob/main/src/clients/packages/chat/src/ui-web/components/message/user-input.tsx)
- [Desktop menu](https://github.com/zxyao145/agw/blob/main/src/clients/desktop/src/main/app-menu.ts)
- [Agentflow canvas](https://github.com/zxyao145/agw/blob/main/src/clients/packages/agents/src/ui-web/pages/agentflows/components/use-agentflow-canvas-keyboard.ts)
