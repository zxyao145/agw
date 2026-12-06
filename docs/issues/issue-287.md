# #287：点击外部时关闭 Agentflow 画布的节点选择器

- Issue：[zxyao145/agw#287](https://github.com/zxyao145/agw/issues/287)
- 设计基线：`origin/main` (`dcdf21a2814da09277777bb2b59a16c43effb6c3`)
- 状态：待实施；本次只审阅源码并编写设计，未运行浏览器复现或验收。

## 问题与验收标准

点击节点的输出锚点会打开带 `Search nodes` 输入框的节点选择器。Issue 报告点到外部后它还留在画布上。预期一次点击即可关闭，同时该次点击照常交给目标：点空白沿用画布的取消选择逻辑，点其他节点仍选中该节点，点 `Agentflow name` 仍能聚焦输入框。选择器继续使用**非模态浮层**，不加遮罩，不改变外层编辑器的关闭规则。

点击浮层内的输入框或滚动结果，不应关闭浮层；选择结果仍按原规则添加、插入或连线。按 `Escape` 仍只关闭选择器而非编辑器。取消选择器本身不应创建节点或边，也不应改变未保存状态或撤销历史；重新打开时查询为空。该行为适用于画布共用的三个入口：输出锚点（`connect`）、边上插入（`insert`）、画布菜单新增（`add`）。左侧常驻节点库、`Find a node` 与节点卡片／检查器的 `Add member` 不变。

## 当前代码路径

1. [`useAgentflowConnections`](../../src/clients/packages/agents/src/ui-web/pages/agentflows/components/use-agentflow-connections.ts) 在符合条件的连线结束事件中调用 `picker.openConnect`；[`useAgentflowNodePicker`](../../src/clients/packages/agents/src/ui-web/pages/agentflows/components/use-agentflow-node-picker.ts) 用 `request` 保存来源、插入位置和浮层锚点。没有选择项目时，不需要改动流程文档。
2. [`VisualAgentflowBuilder`](../../src/clients/packages/agents/src/ui-web/pages/agentflows/components/visual-agentflow-builder.tsx) 将请求状态和回调传入 [`AgentflowCanvasView`](../../src/clients/packages/agents/src/ui-web/pages/agentflows/components/agentflow-canvas-view.tsx)，后者渲染受控 [`AgentflowNodeMenu`](../../src/clients/packages/agents/src/ui-web/pages/agentflows/components/agentflow-node-menu.tsx)。内容由 Radix `PopoverContent` 渲染到 portal，不在画布容器的 DOM 子树内。
3. 现有 `onMenuOpenChange(false)` 能清除请求，但普通外部交互依靠 Radix 通知；画布的 `onPaneClick` 没有关闭节点选择器的逻辑，也无法覆盖节点和编辑器工具栏。先用下方回归用例确认哪些真实点击未触发现有关闭路径；不把事件被拦截或特定组件当作已经证实的根因。

## 实现设计

- **在画布入口启用外部按下关闭。** 给 `AgentflowNodeMenu` 增加 `dismissOnOutsidePointerDown`，仅由 `AgentflowCanvasView` 显式启用，默认为关。通过 `PopoverContent` 的 `ref` 获取实际浮层 DOM；仅在启用、打开且该元素已挂载时，在它的 `ownerDocument` 注册一个捕获阶段的 `pointerdown` 监听器。主指针的主键按下（包括主触点）且 `event.composedPath()` 不包含该元素时，调用现有 `onOpenChange(false)`。关闭、元素替换或组件卸载时移除监听器。不要在 document 上全局查找浮层，也不要用画布 DOM 作为内外边界。
- **让点击继续传给原目标。** 监听器不调用 `preventDefault()`、`stopPropagation()` 或 `focus()`。捕获阶段不依赖画布或工具栏事件冒泡；用 `pointerdown` 而不是 `click`，避免把打开浮层的那次点击尾部或连线松开误算成外点。保留 Radix 定位、输入自动聚焦、键盘关闭与其他默认交互；不改 React Flow 的画布点击处理和外层编辑器的 Dialog。仅给 `onPaneClick` 加关闭逻辑无法覆盖整个编辑器；修改共享 Popover 则会影响不在本 issue 范围内的浮层。
- **让关闭作用于发起它的请求。** `request` 仍是唯一的打开状态。为每个请求分配递增 `id`，经 `VisualAgentflowBuilder` 传入画布，作为受控 `AgentflowNodeMenu` 的 `key`。这样即使快速换到另一个锚点、未经历一次已关闭的渲染，新菜单也从空查询开始。`onMenuOpenChange(false)` 用函数式更新，仅清除该回调捕获的请求（`setRequest(current => current === request ? null : current)`）；监听器与 Radix 重复通知不会影响后来打开的请求。选择项目时已经由菜单立即调用 `setOpen(false)`，移除 `onSelectMenuNode` 在异步操作结束后的重复关闭，避免布局计算完成时关掉新浮层。保留原来的添加、连线、插入、选择结果及画布键盘关闭命令。

不改变 API、持久化、流程模型或依赖。

## 验证与回归测试

在 [`agentflow-editor.spec.ts`](../../src/clients/web/e2e/agentflow-editor.spec.ts) 沿用 `agentflowTest` 的独立编辑器会话和 `AgentflowEditor_ClickSourceHandle_OpensNodePickerBesideHandle` 的开关方式。用页面级 `[data-slot="popover-content"]` 加带精确名称 `Search nodes` 的输入框定位实际浮层，避免命中左侧常驻搜索框。

| 场景 | 断言 |
| --- | --- |
| 输出锚点打开后，分别点击空白 pane、另一节点和顶部名称输入框 | 每种目标独立重开后，只点一次。浮层不可见，编辑器仍可见；另一节点正常选中、名称输入框获得焦点。节点数、边数、`Unsaved changes` 和 `Undo` 状态不变。 |
| 在浮层内点击、输入筛选词、滚动列表，然后按 `Escape` | 内部交互保持打开；`Escape` 关闭浮层而非编辑器；重开时输入为空。 |
| 从一个输出锚点直接切换到另一个，再选 `Clear Messages` | 新浮层保持打开直到选中；恰好新增一个节点和一条从新来源节点发出的边。保留已有锚点距离和插边行为断言。 |
| 通过 `Add a node here` 和 `Insert a node` 分别打开后点空白 | 两个入口都能取消且不改图。运行 `agentflow-inspector.spec.ts` 覆盖 `Add member`。 |

先在基线上运行第一条，确认至少一个外点用例因浮层仍可见而失败；若无法复现，先核对报告所用客户端版本和点击命中元素。空白坐标用 `elementFromPoint` 确认落在没有节点、边或浮层遮挡的 pane；使用 Playwright 的真实鼠标动作与自动等待，不用 `force`、合成事件或固定延时。实现后在 Web Chromium 跑回归，并在 Electron 做一次冒烟测试，确认点击锚点后的空白关闭和工具栏点击都正常；触屏可用时补测外部轻触与浮层内滚动。

实施后的本地验证命令（先按仓库开发文档准备 pnpm 依赖和 Playwright Chromium）：

```sh
dotnet build src/server/Agw.Standalone.Host
cd src
pnpm --filter @agw/agents typecheck
pnpm --filter @agw/web test:e2e --project=desktop-chromium agentflow-editor.spec.ts agentflow-inspector.spec.ts
```
