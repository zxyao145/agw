# #295：Agw Web 与 Desktop 文字选取和复制

- Issue：[zxyao145/agw#295](https://github.com/zxyao145/agw/issues/295)
- 设计基线：`origin/main` 的 `d0580a4ce8e13e6173413ebf6e84c52d3f6d5596`。
- 范围：Web 和 Electron Desktop 的共用界面，以及 Desktop 标题栏和工作区标签。不改 Expo Mobile、服务端接口、数据模型或 Electron 剪贴板 API。

## 行为约定

可见内容使用浏览器原生文字选取和 `⌘C` / `Ctrl+C`。表单标签、正文、字段和状态值、可见路径及名称可选取；菜单命令、普通按钮文案和下拉选项仍按控件交互。会话行、文件树节点和 Desktop 名称既显示内容又能激活：拖出与该文字重叠的选区，不触发这次激活；有旧选区时重新单击、双击或用键盘，仍执行原动作。保留截断和布局，不将仅存在于 `title` 提示或无障碍属性中的文本当作可选正文。

## 实现方案

### 1. 共用 Label 与正文

在 [`label.tsx`](../../src/clients/packages/components/src/ui-web/shadcn/label.tsx) 中处理选取样式。Issue 提到已有改动，但本基线的 Radix `Label` 仍带 `select-none`；实现前复查，如果已合入就复用，否则去掉该类。保留 Radix、`data-slot`、`htmlFor`、禁用样式和调用方属性。不用 JS 手动聚焦，也不阻止标签的普通点击。以 [`ProjectFormFields`](../../src/clients/packages/projects/src/ui-web/pages/projects/components/project-form-fields.tsx) 的 `Description` 标签和关联文本框验证。

正文、字段值、路径及状态详情默认沿用原生选取。以 [`FileContent`](../../src/clients/packages/projects/src/ui-web/components/file-explorer/file-content.tsx) 中 `FileHeader` 的可见路径和保存状态、[`ChatAside`](../../src/clients/packages/chat/src/ui-web/components/message/chat-aside.tsx) 的 `Token usage` 为回归样本；只在实际阻断的位置修正局部样式。不向 `body` 或全部控件施加新的 `user-select` 规则，也不拦截 `copy` 或 `keydown` 来实现复制。

### 2. 会话行和文件树：按单次手势区分选字与激活

- [`ConversationList`](../../src/clients/packages/projects/src/ui-web/components/task/conversation-list.tsx)：在现有原生按钮内将标题 `span` 标为可选（显式 `select-text`），其余按钮区域和图标保持原交互。保护普通点击的打开动作及双击的 `{ pinned: true }`；保留已有 `Shift+鼠标` 的 `mousedown.preventDefault()` 和聚焦逻辑，以及 `Shift+Enter`、Enter/Space、`Shift+F10`、行内菜单、范围选中样式和播报。
- [`FileTreeNode`](../../src/clients/packages/projects/src/ui-web/components/file-explorer/explorer-file-tree.tsx)：在已有名称 `span` 上启用选取，将保护接在当前行的 `onClick` / `onDoubleClick` 上，不放在包住子树的外层。拖选文件或目录名称不打开文件、不固定预览、不折叠/展开目录；原有单击文件/目录、双击固定文件、右键菜单和 Git 暂存按钮不变。普通树和变更树共用该节点。
- 在 `@agw/components` 增加小型 DOM 手势辅助模块，通过 `src/index.ts` 导出供 `projects` 和 Desktop 复用。在 `pointerdown` 记录主鼠标左键、`pointerId`、动作元素、坐标、选区各 Range 的起止节点和偏移量；用 ref 保存，不因拖选重新渲染列表。在对应手势的移动/抬起中记录位移，不调用 `preventDefault()`、不捕获指针；在即将执行动作的 `click` 中读最终选区。只有同一指针在同一动作元素开始的手势发生移动、产生非折叠且不同于按下前的选区、且选区与标记的文字实际重叠时才抑制。比较 Range 边界而非选中文字字符串或仅看 `anchorNode`，以支持反向拖选、跨节点选区和相同字串的不同位置。会话列表可在 `ScopedConversationList` 维护单个 ref，用当前行元素关联手势，不在 `.map()` 中调用 Hook。
- 命中时仅对该 `click` 调用 `preventDefault()` 并跳过动作；保留本次结果给同一次点击序列可能跟随的 `dblclick`，以免误固定。新一轮按下、取消、失焦或卸载使旧手势失效；未完成的手势不能影响后续点击。无关或已存在的选区、无位移的原生双击选词、没有匹配鼠标手势的键盘/辅助技术点击（含 `detail === 0`）、触控和右键不被拦截。不主动清空选区。会话 `Shift` 选择按原分支处理；项目链接保留原有修饰键点击。

### 3. Electron 标题栏与工作区标签

- [`app-shell.tsx`](../../src/clients/desktop/renderer/src/runtime/components/app-shell.tsx) 的项目名和当前服务器名，只在相应文字节点启用 `select-text`。在项目 `Link` 上设 `draggable={false}`，并在该链接的 `onClick` 先用上述判定，拖选产生点击时 `preventDefault()` 以阻止 Next 导航。服务器 pill 保留 `PopoverTrigger asChild` 和按钮语义，在同一按钮 `onClick` 中先判定、按需 `preventDefault()`，让已受控的 Popover 不因本次拖选而切换；仍可点击或键盘打开，列表里的 `role="option"` 保持控件交互。
- [`tokens.css`](../../src/clients/packages/components/src/ui-tokens/tokens.css) 保留 `.agw-titlebar` 的空白区域作为窗口 `drag` 命中区，交互控件、项目链接和可选文字保持 `no-drag`，不加覆盖整个标题栏的透明层。保留 macOS 和 Windows/Linux 窗口按钮的预留空间，以及全屏弹窗打开时停用底层标题栏拖动的规则。
- 对 Desktop 全屏弹窗，移除 `dialog-title` 的 `drag` 规则，只给弹窗 header 的空白区域提供窗口拖动。用 `data-agw-desktop` 和 `data-size="fullscreen"` 限定样式；标题、说明、可见状态文字和原生/自定义表单控件为 `no-drag`。处理 [`visual-agentflow-dialog.tsx`](../../src/clients/packages/agents/src/ui-web/pages/agentflows/components/visual-agentflow-dialog.tsx) 里 `EditorHeader` 的整行 `data-window-drag` 例外，确保 `EditorName` 和 `RevisionLabels` 不落入拖动区。保留 `DialogTitle`、焦点管理、关闭操作及各平台的 header 布局。
- [`WorkspaceTabLabel`](../../src/clients/desktop/renderer/src/runtime/components/workspace/workspace-tab-bar.tsx)：保留 `button[role=tab]`、roving tabIndex 和聚焦逻辑；把 `draggable` / `onDragStart` 从整颗按钮移到现有 `WorkspaceIconView` 的图标容器（不可选、非额外 Tab 停靠点；图片图标不得发起独立的原生图片拖动）。标题及可见的路径/目录描述启用选取，并使用相同点击保护。`useTabDrag` 只调整 `start` 的事件元素类型，保留已有 preview 固定、插入线、drop 索引计算、清理和排序持久化路径；保留双击固定、菜单、关闭按钮、中键关闭和键盘导航。复制继续走 Electron [`app-menu.ts`](../../src/clients/desktop/src/main/app-menu.ts) 的原生 Edit 菜单，不新增 IPC 或快捷键。

### 4. 侧栏分隔条：用指针捕获替代全局状态

修改 [`split-layout.tsx`](../../src/clients/packages/chat/src/ui-web/pages/chat/components/split-layout.tsx) 的 `ColResizeSplit`，Web 和 Desktop 共用。保持 5px 占位命中区、1px 可见线、折叠逻辑、初始宽度、抓取偏移和现有 min/max 限制，尤其不能让 Electron `WebContentsView` 覆盖手柄。

- 分隔条收到主指针按下时（鼠标只接受左键），确认左栏及容器存在，对该手柄调用 `setPointerCapture(pointerId)`。仅在手柄阻止默认文字选取，`touch-action: none` 也只在手柄上；只有成功捕获才进入拖动状态。`pointermove` 只处理匹配的 `pointerId`；通过 `clientX - container.left - grabOffset` 计算宽度，继续钳制到现有边界。
- 用同一个幂等清理处理 `pointerup`、`pointercancel`、`lostpointercapture`、`window.blur`，以及分隔条消失（折叠/左槽移除）或组件卸载。先清除会话引用，再在仍持有捕获时释放，避免 `lostpointercapture` 重入；卸载不再更新 React 状态。保留最后一个有效宽度。拖动样式只应用于当前分栏实例，删除 `document.body.style.cursor` / `userSelect` 的写入和全局鼠标移动/抬起监听，不覆盖页面已有的内联样式。

## 验收与验证

| 场景 | 验收方法 |
| --- | --- |
| Web 表单、正文、路径与状态值 | 新增 `src/clients/web/e2e/text-selection.spec.ts`，用真实 `Create project` 弹窗拖选 `Description`，断言非空选区及复制内容、弹窗不关闭；再单击标签，验证关联文本框获焦并可输入。补测可见正文/字段或详情。使用实际 `page.mouse` 拖动，不用脚本直接造选区代替交互；`ControlOrMeta+c` 后读取剪贴板（测试 origin 读权限），比对选中文字。 |
| Web 会话与文件树 | 扩展 `conversation-selection.spec.ts`：拖选别的会话标题后断言选区存在，路由、当前行和批量选中状态不变；紧接着单击同一个标题可打开，再验证双击、`Shift+单击`、`Shift+Enter` 和键盘菜单。扩展 `file-code-view.spec.ts`：拖选文件或目录名称不改变已打开文件、`aria-selected` 或目录展开状态；下一次单击正常。用同组件的 `conversation-list.test.ts` / `explorer-file-tree.test.ts` 验证 open/pin 回调；Web 如无独立固定指示，不用路由变化代替 pin 断言。加入反向拖选、旧选区、无重叠拖动和空白/图标普通点击的定向回归。 |
| 分隔条 | 扩展 `@agw/chat` 的 `browser-tests/split-layout.test.ts` 和 `split-layout-fixture`。保留原有宽度/边缘几何测试；验证拖出手柄仍调整宽度并钳制，松手后移动不再改变宽度。以实际按下建立捕获，再分别触发 cancel、丢失捕获、失焦、折叠和卸载；每条路径验证拖动状态清理、可开始下一次拖动，且正文及弹窗标签可立即拖选。可给 `body` 预置无害内联值，断言全过程未被改写。 |
| Electron | 更新 `workspace-tab-bar.test.ts`：从图标拖动才排序，验证 preview 固定、插入线和原有关闭/菜单/键盘；标题拖选不激活或固定。实际 Electron 窗口验证逐个拖选并复制项目名、服务器名、工作区标题和全屏弹窗标题；粘贴核对文本，再普通点击切换项目、打开服务器 picker、切换标签或双击固定。验证空白处可拖窗口、图标可排序、表单可聚焦和编辑；macOS 测 `⌘C`，Windows/Linux 测 `Ctrl+C` 并检查窗口按钮区。Chromium DOM 测试不能替代原生窗口命中与剪贴板的验证。 |

实现后执行：

```bash
# 仓库根目录：会话和文件用例的隔离 Standalone Host
dotnet build src/server/Agw.Standalone.Host

# src/：按需先安装 workspace 依赖和 Chromium
pnpm --filter @agw/web exec playwright install chromium
pnpm test:boundaries
pnpm exec turbo run test typecheck lint --filter=@agw/components --filter=@agw/projects --filter=@agw/chat --filter=@agw/agents --filter=@agw/desktop --filter=@agw/web
pnpm --filter @agw/chat test:browser
pnpm --filter @agw/web test:e2e text-selection.spec.ts conversation-selection.spec.ts file-code-view.spec.ts
pnpm dev:desktop  # 使用测试项目和服务器配置做实际窗口检查
```

本文件是实现计划；以上应用测试均留待实现后运行。
