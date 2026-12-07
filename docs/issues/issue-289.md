# #289：统一会话列表单选与多选的高亮样式

- Issue：[zxyao145/agw#289](https://github.com/zxyao145/agw/issues/289)
- 设计基线：GitHub `main` 的 `dcdf21a2814da09277777bb2b59a16c43effb6c3`。
- 适用范围：Web 的 Conversations 侧栏、窄屏历史抽屉，以及 Electron Desktop 共用的会话列表。Expo Mobile 使用独立的 `NativeConversationList`，本次不改动。

## 实现方案

在 [`ConversationList`](../../src/clients/packages/projects/src/ui-web/components/task/conversation-list.tsx) 中修改会话行外层 `div` 的样式条件。源码中，当前会话使用 `bg-accent text-accent-foreground`；范围内的会话使用 `bg-primary/15 ring-1 ring-inset ring-primary/35`，包括同时处于这两种状态的会话。

- 将外层样式合并为一个条件：`isActive || isSelected` 时使用 `bg-accent text-accent-foreground`，否则沿用 `hover:bg-accent/80 hover:text-accent-foreground`。移除范围选择的内描边样式，不添加边框。继续使用现有主题变量，无需新增颜色或修改全局 CSS。
- 保留两种状态各自的标记：当前会话保留标题加粗和 `aria-current`；范围内的会话保留 `Check` 图标、`aria-describedby` 提供的 `Selected` 描述和选中数量播报。当前会话也在范围内时，两种标记同时保留，背景相同。按钮的 `focus-visible` 轮廓仍用于指示键盘焦点，与移除的选中描边无关。
- 保持普通单击、双击、`Shift+单击`、`Shift+Enter`、行内操作和批量删除的行为。无需修改选择状态、API 或数据模型。

## 测试与验收

1. 在现有 [`conversation-selection.spec.ts`](../../src/clients/web/e2e/conversation-selection.spec.ts) 中复用真实会话数据和现有 Playwright 测试辅助函数，覆盖浅色与深色主题。普通单击后记录当前会话行外层的计算背景色；`Shift+单击` 选中至少三行，再把鼠标移出列表，等待颜色过渡结束。验证范围内每行都与记录的背景色一致，包含当前会话及非当前会话；外层 `box-shadow` 为 `none`，边框宽度为 `0px`。范围外的普通行无选中底色。继续断言当前会话及路由不变，只有范围内的按钮具有 `Selected` 描述。
2. 用键盘执行 `Shift+Enter`，确认范围高亮与鼠标操作一致且焦点轮廓可见。再普通单击范围外的会话，确认原范围的背景与 `Selected` 描述都已清除，新打开的会话仍使用 `bg-accent`。在 Electron Desktop 的 Conversations 侧栏复核相同的外观和交互，包含浅色与深色主题。
3. 实现后，从仓库根目录运行 `dotnet build src/server/Agw.Standalone.Host`。从 `src` 目录运行 `pnpm --filter @agw/projects test` 和 `pnpm --filter @agw/web test:e2e conversation-selection.spec.ts`；首次运行 Web E2E 前，按开发文档安装 Chromium。
