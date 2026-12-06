# #274：在 Conversations 列表中选择范围并删除会话

- Issue：[zxyao145/agw#274](https://github.com/zxyao145/agw/issues/274)
- 设计基线：`e1c88fbd`（`origin/main`）。本文仅包含设计方案。

## 交互规则

- 普通单击会话照常打开会话，清除已有的范围选择，并将该行记为范围起点。普通双击继续执行现有操作，包括 Desktop 固定预览标签。
- 按住 Shift 单击另一行，选择从起点到该行的所有会话，包含两个端点，支持向上和向下选择。连续 Shift 单击沿用同一个起点，重新计算范围。起点不可用时，当前行成为起点，本次只选择当前行。Shift 操作不会切换当前会话、固定标签或选择页面文字。
- 右键点击已选中的行时，菜单显示 `Delete N conversations`（单条显示 `Delete conversation`），目标是当前选中的会话。右键点击范围外的行时，清除原范围并仅以该行为删除目标；当前打开的会话保持不变。点击空白处不弹出会话菜单。
- 点击菜单中的删除项后，沿用现有确认步骤。单条显示会话标题，多条显示数量，并提示关联执行记录也会被永久删除。取消确认不会发送请求；已有范围选择保留。行内 Rename、Delete、扩展 More 菜单和页眉 `Delete All History` 保留原有作用，行内 Delete 始终只针对该行。
- Web 与 Electron Desktop 共用此交互，包括 Web 窄屏的 Conversations 抽屉。Expo Mobile 使用独立的 `NativeConversationList`，本次不改动。

## 组件与选择状态

在 `src/clients/packages/projects/src/ui-web/components/task/conversation-list.tsx` 中实现。`ChatConversationSidebar` 已经接入 Web 和 Desktop，并将删除事件交给各自的工作区。

1. 在同目录增加 `conversation-range-selection.ts`，以 `anchorId` 与已选 `conversationId` 集合表示范围，和 `currentConversationId` 分开。计算范围时，按 `displayedConversations` 的顺序查找两端索引并截取。这个数组包含已加载的多个分页，也可能包含置顶显示的当前会话补充项；只选择已经显示在列表中的记录。分页加载、列表刷新或排序变动时，保留仍存在的已选 ID，不自动扩大范围，移除不再显示的 ID 并清除失效的起点。通过 `ChatConversationSidebar` 传入的 `serverId`、`projectId` 隔离会话列表状态，切换时关闭旧范围的菜单和确认框。
2. 使用 `@agw/components` 的 `ContextMenu`、`ContextMenuTrigger`、`ContextMenuContent` 与 `ContextMenuItem`，菜单项使用 `variant="destructive"`。每行用会话 ID 作为 React key。将用于打开会话的主区域做成可聚焦的原生按钮，行内操作按钮与它并列，菜单中的事件不会触发行点击；将行内操作区也显示在键盘焦点进入该行时。保留当前会话的标记，范围选择使用独立的主题颜色和标记，并通过辅助文本报告选中状态及数量。键盘用 Enter 打开会话，Shift+Enter 选择范围，菜单键或 Shift+F10 打开右键菜单。用 Escape 或点击菜单外关闭菜单；取消菜单或对话框时将焦点还给触发行，触发行被删除时将焦点移到仍可用的列表控件。
3. 打开确认框时保存 `{ serverId, projectId, targets }`，其中 `targets` 是按显示顺序去重的会话 ID 和确认文案所需标题。刷新、重排和打开其他会话都不扩大这份快照。项目或服务器已切换时，旧确认框不能启动删除。对话框默认聚焦 Cancel；确认后使用同步的执行中检查避免重复提交，同一列表的其他删除入口在操作完成前不可提交。

## 删除和缓存

- 统一右键和行内 Delete 的确认及执行流程。调用现有的 `deleteProjectConversation(projectId, conversationId)`，按快照顺序逐条发送 `DELETE /api/projects/{projectId}/conversations/{conversationId}`。Server 继续校验项目与会话归属，并负责清理每条会话的关联数据。保留 `deleteAllProjectConversations` 专供页眉操作，批量选择不调用项目级删除 API。无需更改 Server、OpenAPI 或数据库。
- 记录各项结果：`true` 计为已删除；`false` 表示记录已不存在，单独计数并继续；请求抛错时停止发送剩余请求。提示已删除、已不存在、删除失败和未尝试的数量，便于用户确认剩余会话。已经成功的请求不会回滚，也不自动重试。执行前记录 `getApiRuntime()` 的连接身份；每次发请求以及触发重新查询前核对该身份，变化时停止后续请求并只将原缓存标记为失效。单个已发出的请求使用 API client 在请求开始时捕获的运行时身份。
- 仅对 API 确认删除的 ID 各调用一次 `onConversationDeleted`，沿用 `ChatConversationSidebar` 清理执行会话、状态及草稿的逻辑。Web 以当前项目及当前打开的会话为准，删除当前会话时进入新会话；尚在加载的侧栏目标被删除时只取消该目标的加载。Desktop 沿用 `getGroup()` 的工作区检查和 `host.tabs.removeConversations([id])`，关闭匹配的会话标签，保留其他标签。完成后对操作发起项目的分页列表和会话摘要调用一次 `refreshConversations`；未激活的项目缓存仅标记失效。刷新后按实际显示的记录整理选择状态。

## 测试与验收

1. 给 `conversation-range-selection.ts` 增加 Node 单测：正向、反向、同一端点、连续 Shift 调整、缺少起点、跨已加载页、顶部补充项，以及刷新移除起点或调整顺序。按 ID 断言结果。扩展现有 `conversation-list.test.ts`，保留普通单击/双击、行内操作和扩展菜单回调的断言，覆盖取消确认、批量与单条目标隔离、重复确认和部分完成时的回调。
2. 新增 `src/clients/web/e2e/conversation-selection.spec.ts`。复用 `standaloneHostTest` 启动隔离的 Standalone Host；参照 `agentflow-collaboration-steer.spec.ts` 通过执行 Hub 创建真实会话。打开会话后 Shift 点击端点，验证选中范围、当前路由不变、右键菜单数量和取消后的服务器列表；再次确认，通过列表 API 断言只有目标 ID 消失。右键未选中行的场景验证只删除单条。确认框显示期间可通过测试请求先删除其中一条，验证收到 404 时仍删除其他目标。使用键盘验证菜单和取消后的焦点；在窄屏打开抽屉验证单条删除入口仍可用。
3. 在 Desktop 验证普通单击预览、双击固定、范围包含当前标签时只关闭已删除的会话标签，以及切换项目后不沿用旧选择。若将场景纳入 `test:extensions`，按 `AGENTS.md` 在每次运行前取得用户确认。

从 `src` 运行 `pnpm --filter @agw/projects test`，以及 `pnpm --filter @agw/projects typecheck`、`pnpm --filter @agw/chat typecheck`。从仓库根目录运行 `dotnet build src/server/Agw.Standalone.Host`，再从 `src` 运行 `pnpm --filter @agw/web test:e2e conversation-selection.spec.ts`。
