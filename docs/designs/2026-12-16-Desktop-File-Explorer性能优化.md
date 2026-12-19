# Desktop File Explorer 文件打开、编辑与渲染性能优化

## 名词解释

- **已保存版本**指 Desktop 最近一次从 Server 读到，或由 Server 确认写入的文件内容。以原始字节的 SHA-256 标识。
- **草稿**指当前编辑器中尚未保存的修改。Source 使用 Monaco 的文本模型，Mixed 使用 ProseMirror 的文档节点。
- **预览标签**指单击文件生成的临时标签。双击文件或开始编辑会固定标签。Preview 是 Markdown 的只读查看器，两者有不同的生命周期。

## 背景

连续单击打开 `A.md → B.md → A.md` 时，[WorkspaceTabsStore](../../src/clients/desktop/renderer/src/runtime/extensions/workspace-tabs-store.ts) 会替换预览标签并释放原标签的资源。[SourceDocuments](../../src/clients/desktop/renderer/src/runtime/source/source-documents.ts) 按 `tabId` 保存文档，[ExtensionHost](../../src/clients/desktop/renderer/src/runtime/extensions/extension-host.ts) 按标签和查看器管理 iframe。回到 A 时，刚刚读取和解析的内容可能已经释放。

固定标签保留了更多状态。重新显示时，[文档会话](../../src/clients/packages/extension-sdk/src/sdk/document-state.ts) 对 `clean` 文档发起完整读取，取得 SHA-256 后判断是否更新。处于 `dirty` 的文档跳过刷新。[Markdown Preview](../../src/extensions/markdown/src/preview/markdown-document.tsx) 每次显示也会读取文件。Source 与扩展各自创建了 `CloudFileSystem`，分别运行在工作台 renderer 和 Extension Host utility process。

2026-12-16 已有的 Desktop 性能记录中，每个输入测量三次。下表从 `runs` 取中位数，单位为毫秒。样本由 [test-extensions.mjs](../../src/clients/desktop/scripts/test-extensions.mjs) 生成。

| 样本 | Mixed 重新加载至可编辑 | 保存后的首次正文或单元格输入 | 代码块输入 |
| --- | ---: | ---: | ---: |
| 631 KiB 标题与正文 | 516.9 | 16.8 | 未测量 |
| 631 KiB 标题与表格 | 1,566.4 | 51.6 | 未测量 |
| 631 KiB 表格、任务列表和代码块 | 2,455.3 | 40.0 | 176.7 |

[现有测试](../../src/clients/desktop/src/main/extensions.integration.ts) 对 Mixed 计时从新页面导航开始。Source 在 Monaco 加载后才计时，从点击文件到 10 MiB TypeScript 显示并获得焦点的中位数为 85.5 ms。这两组数字无法用来推算网络耗时。现有验收取三次中的最小值，代码块输入只记录时间。

在 UTM macOS 中，用项目的 `editorExtensions`、`loadMarkdown` 和高亮插件单独执行 ProseMirror 事务。在包含 1,000 个 TypeScript 代码块的文档中输入一个字符，V8 记录到正文输入调用 `lowlight.highlight` 0 次，代码块输入调用 1,000 次。后者两组各五次测量的中位数为 130.31 ms 和 128.97 ms。这里没有 HTTP、iframe 初始化或 DOM 布局。输入期间的全文高亮可以独立于文件传输进行验证。

## 设计目标

### 功能目标

1. **打开文件与切换标签**。同一文件共用已保存内容。恢复最近使用的文档时保留编辑位置。
2. **本地编辑与渲染**。输入、撤销、搜索和滚动在本地完成，代码高亮只处理受影响的代码块。
3. **异步保存与冲突处理**。本机和远程 Project 均由 Server 读写。保存期间允许继续输入，外部修改不能覆盖草稿。
4. **外部修改与文件树刷新**。Agent、其他 Desktop 或外部程序修改文件时，按路径校验文档和更新目录。断线后能够恢复一致。

### 技术目标

以下是建议的验收值。测试使用同一台 UTM macOS、正式构建和本机 Standalone Host。首次加载模块、已加载模块后首次读取文件、再次显示文件分别统计。

| 操作 | P95 目标 | 验收条件 |
| --- | ---: | --- |
| 切换已打开且内容有效的标签 | ≤ 30 ms | 同一目录根，恢复可见内容、选区和滚动位置，切换操作不触发文件 HTTP 请求 |
| 再次打开缓存中的普通文本 | ≤ 50 ms | 1 MiB 以内，Monaco 已加载，编辑器可接受输入 |
| 首次读取本机 Server 上的源码 | ≤ 100 ms | 1 MiB，Monaco 已加载，文档未缓存 |
| 首次读取并编辑 Markdown | ≤ 150 ms | 100 KiB 混合内容，查看器已初始化，文档未缓存 |
| 正文输入、代码块输入 | ≤ 16 ms、≤ 32 ms | 631 KiB 混合内容，按键到文字显示并完成布局 |
| 表格单元格输入 | ≤ 50 ms | 631 KiB 表格样本，包含保存后首次输入 |
| 保存反馈 | ≤ 16 ms | 下一次绘制可见保存状态，另计 Server 确认时间 |

冷启动记录从点击文件到首次可见、首次可编辑的 P50 和 P95，分别记录 158 KiB、631 KiB 三种 Markdown 和 10 MiB Source。现有测试没有相同起点的冷启动分布，绝对目标待确认。每个场景同时报告能否通过正确性检查。

## 总体设计

让 Server 维护 Project 文件，Desktop 保留可复用的已保存版本和编辑器状态。用户在第 10 版按下保存后继续输入，第 11 版可以立即显示。Agent 在 Server 提交第 10 版后才能读取这次修改。

```mermaid
flowchart LR
    subgraph Desktop["Agw Desktop"]
        subgraph UI["工作台 renderer"]
            Tree["Explorer 与标签页"]
            Source["Source · Monaco"]
        end
        subgraph Frames["Markdown 扩展 iframe"]
            Mixed["Mixed · Tiptap"]
            Preview["Preview"]
        end
        subgraph Utility["Extension Host utility process"]
            Broker["已有 ExtensionBridgeBroker"]
            Store["新增 ProjectDocumentStore"]
            Cloud["CloudFileSystem 与 text-codec"]
        end
        Tree -->|"选中文件、订阅目录"| Store
        Source <-->|"专用文档端口"| Store
        Mixed <-->|"页面 RPC"| Broker
        Preview <-->|"页面 RPC"| Broker
        Broker <-->|"校验页面与文件授权"| Store
        Store --> Cloud
    end
    subgraph Server["Agw Server"]
        Files["FilesController 与 FileAppService"]
        Storage["已授权的 Project 文件系统"]
        Observe["新增文件变化通知"]
        Files --> Storage
        Storage --> Observe
    end
    Cloud <-->|"读取与条件写入"| Files
    Observe -->|"SSE 变化提示"| Store
    Store -->|"目录变化"| Tree
    Tree <-->|"目录与 Git Diff"| Files
    Agent["Agent 文件工具"] --> Storage
```

| 位置 | 负责的状态 | 生命周期 |
| --- | --- | --- |
| Server 的 `Agw.Files` | 已持久化的字节、路径访问、写入锁、内容校验 | 沿用 Project 文件系统 |
| 新增 `ProjectDocumentStore` | 已保存版本、正在进行的读取、变化通知、按文件串行的保存 | 每个 `UtilityExtensionBroker` 一个实例，随工作台身份清理 |
| 工作台与 Markdown iframe | 各自的草稿、撤销历史、选区、滚动位置、解析结果 | 与文档和所属查看器关联 |
| `Explorer` | 已展开目录、选中路径、目录条目和 Git 状态 | 当前 Project 与目录 |

范围为 Desktop File Explorer 的 Project 文本文件、内置 Markdown 和目录树。保留现有默认查看器选择、文件评论、Diff、二进制查看器和第三方扩展的读取语义。Web、Mobile 和扩展自己的本机文件访问沿用现有流程。无需新增数据库表、迁移或 Project 磁盘副本。关闭 Desktop 后，已保存内容的内存缓存随进程释放。

## 详细设计

### 打开文件与切换标签

#### 文件身份和缓存

在 [UtilityExtensionBroker](../../src/clients/desktop/src/extension-host/utility-broker.ts) 中创建 `ProjectDocumentStore`。由它复用同一连接的授权上下文、文件 API 和编解码服务。只缓存已通过授权的 Project 文件。

- 缓存键使用当前连接代次、Server 配置身份、当前用户、`projectId`、`directoryId` 和规范化相对路径。主目录使用 `null`。沿用 [agw-cloud URI](../../src/clients/desktop/renderer/src/runtime/extensions/cloud-file-system.ts) 的解析规则，保持文件名大小写。不同目录下的同名文件互相独立。
- `ContextService` 的连接身份包含凭据。使用进程内递增代次标识一次身份，凭据不进入文档键、日志或持久化文件。切换账号、Server 或工作台实例时终止旧请求和订阅，清理旧缓存。切换 Project 时释放原 Project 的已保存缓存，按现有规则保留带原身份的未保存页面。
- 每项保存原始字节、`sha256`、解码结果和校验状态。解码结果含 `text`、`encoding`、`bom`、`eol`。自动识别与用户指定编码分别索引。同一文件的编码选择共用原始字节，显式重新加载直接向 Server 读取。
- 建议已保存缓存上限为 64 MiB 和 64 个文件，先达到任一上限即按最近使用时间释放。按字节数组长度和字符串 UTF-16 长度估算。单项超出预算时只交付当前读取结果。编辑器模型、DOM 和传输中的内存单独计量，不能用此上限估算整个进程。
- 已打开的编辑器持有自己的文档。缓存淘汰不能销毁打开的编辑器、草稿、保存快照或冲突现场。关闭标签后释放编辑器，保留预算内的已保存内容。明确关闭文件后重新打开时不承诺恢复撤销历史。

#### 首次打开

1. [filesSidebar](../../src/clients/desktop/renderer/src/runtime/components/workspace/desktop-workspace.tsx) 确定当前目录、文件和查看器。用户选中文本文件后立即显示标签，同时发起文件读取和编辑器初始化。Source 并行加载 Monaco。Mixed 并行准备 iframe、设置和文档。浮动聊天注册从显示正文的等待步骤中移出，注册结束前不显示相应入口。
2. 首次读取直接调用 `GET /api/files/download`，省去额外的 `stat`。同一文件同一代次的并发打开共用一个下载任务。解码按编码要求合并。不同调用方分别校验访问权限，取消一个等待者只移除它自己。
3. Source、Mixed、Preview 各自登记所需的文件和当前版本。已持有相同版本和编码时只接收“内容未变”结果，保留编辑器、光标和撤销历史。新查看器取得已保存文本。未保存内容保留在原编辑器，其他查看器继续显示最近的已保存版本，标题栏保留原查看器的未保存标记。
4. 每次切换更新显示代次。结果交付时核对工作台、文件身份、页面和显示代次。最后一个等待者退出时取消未完成的读取。A 的迟到响应不能更新当前显示的 B，保存请求有独立的生命周期。

缓存是否需要校验与编辑器是否有修改分别记录。内容有效时直接返回。有变化提示时标为待校验，多个等待者共用一次校验。缓存已经释放且请求方也没有内容时，必须发起无条件下载。仅持有哈希不能恢复文件。手动 Reload 成功后同样更新共享的已保存版本。

#### 工作台与扩展之间的数据传输

[ExtensionWorkbench](../../src/clients/desktop/renderer/src/runtime/extensions/extension-workbench.ts) 的控制端口设置了 `maxBulkBytes: 0`。继续使用该端口传递文件标识、状态和失效通知。

- 在 [ExtensionHostProcess.attachWorkbench](../../src/clients/desktop/src/main/extensions/extension-host-process.ts) 中为受信工作台顶层和当前 utility process 附加一对专用 `MessagePort`，绑定 `hostInstanceId`。Source 通过此端口读取和保存，复用 [extension-transport](../../src/clients/desktop/src/shared/extension-transport.ts) 的分块、取消和容量限制。端口只允许当前 Project 的文档操作。工作台重建后旧端口立即失效。
- Mixed 和 Preview 使用现有页面 RPC。SDK 对文件查看器增加可选的当前文档读取能力。由宿主登记 `instanceId`、`frameId`、`pageId`、文件 URI 和显示代次。每次请求与交付均校验登记、连接和 `CloudFileSystem` 权限，缓存命中执行相同检查。扩展不能指定宿主身份或获取 Source 端口。
- 内置 Markdown 使用这项能力。既有 `fs.readFile`、`fs.readTextDocument`、手动 Reload、冲突覆盖前的重新读取均保留直接读取语义。其他扩展或 Agent 成功写入时，使关联缓存失效。

#### 复用编辑器

- **Source**。在工作台的文件编辑区域保留一个 Monaco Editor。每个打开文件持有独立的 `ITextModel`，切换时保存旧视图状态，调用 `setModel`，恢复新视图的选区、折叠和滚动位置。随模型重新绑定行评论、格式化、快捷键和焦点。将 [CodeViewerImpl](../../src/clients/packages/code-view/src/monaco/code-viewer-impl.tsx) 的创建与释放生命周期放在稳定的 Desktop 容器中，隐藏单个标签不会释放共享 Editor。Web 和 Diff 沿用现有实例。
- **固定标签**。保留当前 iframe，重新显示仅恢复布局和焦点。内容仍然有效时，`onShow` 直接返回。内容收到变化提示时按下文的规则校验。
- **连续单击预览 Markdown**。同一 Project、同一内置查看器版本、相同视图类型的干净预览标签可沿用其 `tabId` 和 iframe，通过已有的 `setFileViewerFile` 与 `onShow` 交付新文件。替换之前核对标签下所有编辑器的状态，由页面确认当前代次仍可离开。确认与交付之间暂停旧文档输入，结束旧文件的图片请求、菜单和聊天上下文，并清理其他查看器绑定。若输入法正在组字、有修改、正在保存、存在冲突或未能确认，保留原编辑器并固定原标签，另开预览。第三方查看器和跨身份切换沿用原释放流程。
- **回到最近的 Markdown**。在该预览 iframe 内按文件身份、SHA-256、编码和 schema 版本保留最近两份干净的解析结果，估算原文与节点数据合计上限 16 MiB。恢复时使用当前 schema，重建该文件所需的视图。释放 iframe 时一并清理。跨文件不复用撤销历史、选区对象或相对链接的基准路径。

### 本地编辑与渲染

#### 输入与撤销

Source 继续使用 Monaco 的 `getAlternativeVersionId()` 判断撤销后是否回到保存位置。Mixed 继续使用 ProseMirror 不可变节点与保存快照判断是否有修改。沿用 [reduceDocument](../../src/clients/packages/extension-sdk/src/sdk/document-state.ts) 的状态变化通知。输入期间不提取整篇字符串、不计算文件 SHA-256、不发送文件请求。宿主只在保存状态、未保存标记等可见信息变化时更新相应标签。

#### Mixed 的代码高亮

在 [EditCodeBlock](../../src/extensions/markdown/src/markdown/markdown-extensions.ts) 中使用一个维护 `DecorationSet` 的 ProseMirror 插件，沿用 `lowlight` 的语言注册、语法分析和 token 样式。移除当前对父插件 `apply` 的改写，确保同一编辑器只注册一个高亮插件。

1. **加载**。先显示代码原文。在可见范围及其前后各一个视口中调度高亮。已计算的结果以代码节点身份和语言索引。隐藏页面暂停调度，恢复时重新计算可见范围。
2. **普通输入**。没有文档变化时复用原装饰。通过 `editsTextOutside` 确认改动在代码块外时，只用 `tr.mapping` 更新装饰位置。
3. **代码块内输入**。把旧装饰映射到新文档，移除改动块的高亮。通过 [changedBlockRanges](../../src/extensions/markdown/src/editor/changed-ranges.ts) 定位新文档中的受影响区域，复用区域中身份未变的节点。只为修改过的代码块重新调用高亮。一次按键仅改变一个代码块时，无论全文含有多少个代码块，最多计算一次。
4. **结构变化**。删除、粘贴、合并、修改语言、撤销和重做需要同时检查变化前后的范围及相邻边界。删除已消失节点的装饰，取消旧任务。使用 `nodesBetween` 在这些范围内查找嵌套代码块。用相同样本的完整高亮结果验证最终样式和位置。
5. **调度**。输入先提交文本，下一次绘制后按可见顺序处理待高亮块。每帧建议分配 4 ms，超过预算后不再开始下一个块。连续输入只保留同一块的最新任务，组字期间暂停该块的高亮。结果应用前核对文档、节点身份、位置和语言。装饰事务不写入撤销历史，不改变保存状态。

Markdown 使用 Desktop API 2，[受限页面的 CSP](../../src/clients/desktop/src/main/extensions/extension-csp.ts) 规定 `worker-src 'none'`。保留这一限制。单次 `lowlight` 调用不能由帧预算中断，因此超长单个代码块单独测量，记录最长任务和下一次输入延迟。不能用普通短代码块的数据承诺超长块的耗时。

#### Mixed 首次显示与 Preview

- [EditDocument.load](../../src/extensions/markdown/src/editor/edit-document.ts) 保留 front matter、源位置、schema、补充节点和回写校验。将加载事务和清空历史的状态重建合并为一次对可见 `EditorView` 的提交。在内存中完成必要的规范化和插件追加事务，最终文档建立保存基线。高亮和图表在可见视图提交后启动。测试验证打开时撤销栈为空、未修改的原文逐字节保持。
- 首次编辑仍需完整的 ProseMirror 文档。保留连续的 `contenteditable`，保证跨段选区、中文输入、表格操作和撤销的语义。图片按可见性载入，Mermaid 接近视口后再生成图形，重用相同内容与主题的结果。隐藏页面取消已失效的任务。
- [Preview](../../src/extensions/markdown/src/preview/markdown-pipeline.ts) 按已保存内容版本复用解析结果和标题索引。正文和锚点先显示，代码、图片和图表按可见范围增强。搜索和标题跳转定位到未增强区域时优先处理目标。主题和字号变化只让受影响的样式、图形和布局缓存失效。

### 异步保存与冲突处理

沿用 [DocumentSession](../../src/clients/packages/extension-sdk/src/sdk/documents.ts) 的 `baseline`、`pending` 和保存队列。保留 [FileAppService.WriteAsync](../../src/server/Agw.Files/Application/Files/FileAppService.cs) 的授权、文件锁、`expectedSha256` 校验和原子替换。任何 Project 写入都要经过 Server。

```mermaid
sequenceDiagram
    participant E as 当前编辑器
    participant D as ProjectDocumentStore
    participant S as Agw Server
    E->>E: 保存时捕获第 10 版与基线 H9
    E->>D: 提交快照、格式及 H9
    D->>S: PUT /api/files/write，携带 H9
    E->>E: 输入形成第 11 版
    alt 写入成功
        S-->>D: ApiResult 返回 FileItem
        D-->>E: 确认第 10 版及其字节哈希 H10
        E->>E: 保留第 11 版，仍有未保存修改
    else Agent 已改变文件
        S-->>D: FileChanged
        D-->>E: 保留草稿并显示冲突
    end
```

1. **捕获**。轮到保存任务时，同步固定本次内容和格式。Source 在第一次异步等待前取得对应模型的文本，版本号本身无法恢复旧文本。Mixed 取得不可变节点和与之匹配的 Markdown 基线。先更新保存状态，再执行 [writeMarkdown](../../src/extensions/markdown/src/editor/markdown-writer.ts) 及回写校验，编码时保留 BOM、换行和用户选择的编码。记录序列化耗时，避免将同步运算时间计入网络等待。
2. **提交**。相同文件的写入串行执行。每次使用所属编辑器实际读取的基线 SHA-256。另一个查看器即使已经保存，也不能替旧草稿更新写入前提。不同文件可以独立保存。
3. **确认**。现有 `PUT /api/files/write` 返回 `FileItem`。收到成功结果后，取本次实际提交字节由 `encodeText` 计算的 SHA-256 更新已保存版本。按 `matchesPending` 判断当前内容是否仍等于已提交快照。相同则显示 `saved`，已有新修改则显示 `unsaved`。向其他查看器通知已保存版本变化。
4. **冲突**。`4090024` 映射为 `ERR_FILE_CHANGED`。保留现有 Cancel、Reload 和 Overwrite 交互。取消时保留草稿，确认 Reload 后才替换内容。选择 Overwrite 时强制从 Server 重新取得当前哈希，再以新哈希为条件提交。期间再次变化仍返回冲突。文件已删除时只有经明确确认才进行仅创建写入。
5. **结果未知**。连接在提交后中断时保留快照，显示保存未确认。恢复连接后，使用已提交字节的 SHA-256 校验 Server 当前内容。相同则按已确认的那份快照更新基线。仍为原基线时保留未保存状态，由用户再次保存。其他版本进入冲突处理。禁止无条件重发写入。
6. **离开页面**。处于保存中、结果未知或冲突状态的文档继续参加标签、窗口和切换 Server 时的未保存检查。断线期间可以编辑已显示的内容。未确认草稿只存在于当前编辑器内存中，不提供崩溃后恢复保证。

在 `document-state.ts` 中区分明确失败和响应未知。明确失败沿用 `saveFailed`，保留草稿并结束本次提交。请求已发出却没有取得结果时新增内部 `unconfirmed` 标记，保留 `pending`、提交哈希和原基线，暂停该文件后续写入。编辑器仍可输入，对外保持未保存标志。完成校验后再按当前快照判定状态。该标记与后台校验中的提示独立于现有 `DocumentSaveStatus`，保留现有扩展的状态取值。

### 外部修改与文件树刷新

#### 订阅与校验

现有 [RepositoryWatcher](../../src/server/Agw.Files/Infrastructure/Git/RepositoryWatcher.cs) 只发送 Git 变化种类，无法定位具体文件。新增 `Agw.Files` 的文件变化流，沿用项目的 SSE 接入方式。通知用于判断需要检查的范围，文件内容和写入前提仍以 Server 读写结果为准。

- 工作台只为当前文件树目录根和当前可见文件的目录根订阅。相同根共用一条流。切换订阅范围时将离开范围的缓存标为待校验。后台标签只记录失效，不立即下载内容。
- Server 通过 [ProjectScopedFileSystemResolver](../../src/server/Agw.Files/Infrastructure/Storage/ProjectScopedFileSystemResolver.cs) 取得当前用户的 Project 目录，在 Infrastructure 使用 `FileSystemWatcher` 监听。相同授权范围和物理根身份的订阅可以共享监听器，最后一个订阅退出时释放。包含链接的目录仍需经过现有路径校验。
- 先登记监听器，再发送 `ready`。首次读取可与订阅并行。若读取早于 `ready` 开始，连接建立后对该文件补一次后台校验。按 100 ms 窗口合并相同路径的事件。重命名涉及原位置和新位置，目录移动还要使后代路径失效。
- 发送前重新验证 Project、目录根和条目访问权限。删除时仅通知仍可访问的父目录。无法可靠确定范围、监听溢出、根身份变化或积压超过 256 条路径时，丢弃待发送路径并通知 `resync`。失去访问权限时关闭订阅，撤销对应缓存。每次心跳重新校验订阅范围。
- 使用 [eventsource-parser 的现有接入方式](../../src/clients/desktop/renderer/src/runtime/extensions/repository-store.ts) 读取变化流。连接中断、系统唤醒、重新连接或收到 `resync` 时，重新校验当前文件和可见目录，其他条目标为待校验。窗口重新获得焦点时合并重复请求。持续显示的文件每 60 秒后台校验一次，覆盖平台未报告的外部修改。

#### 处理变化

每个文件有独立的失效序号。开始读取时记录序号。写入成功、收到变化或更换目录根时递增。读取完成后若序号改变，丢弃过期结果并合并为一次新的校验。自己的保存也可能触发监听事件，不能按时间窗口忽略同路径的其他写入。

| 当前状态 | Server 内容未变 | Server 内容已变或文件已删除 |
| --- | --- | --- |
| 已显示且 `clean` | 保留原模型和撤销历史 | 仅在读取期间没有编辑时载入新版本。删除时显示文件已不存在 |
| `dirty` 或输入法正在组字 | 保留草稿 | 保留输入和原基线，提示外部变化，禁止自动替换 |
| `saving` 或提交结果未知 | 等待提交结果 | 标记待校验，提交完成后根据确认的版本复核 |
| 隐藏或仅缓存 | 维持缓存 | 标记失效，下次显示时校验 |

已知失效的干净文档可以继续显示上次内容，同时标注正在校验。期间输入会生成基于原版本的草稿。校验的网络错误只更新连接提示，保留原基线和编辑器。首次读取失败仍显示现有文件错误页。权限被撤销时停止向已失效的页面交付任何内容，关闭对应读取任务并清除可复用数据。

#### 文件树

将 [notifyFileWritten](../../src/clients/packages/chat/src/ui-web/pages/chat/chat-project-provider.tsx) 的 Desktop 通知扩展为包含目录、路径和变化类型的事件。保留手动完整刷新入口。[Explorer](../../src/clients/packages/projects/src/ui-web/components/file-explorer/explorer.tsx) 和 [ExplorerFileTree](../../src/clients/packages/projects/src/ui-web/components/file-explorer/explorer-file-tree.tsx) 分别维护根目录与子目录的有效状态。

- 覆盖已有文件时直接使用写入响应中的 `FileItem` 更新行。收到外部内容变化时，只更新已显示条目的元数据。原子替换产生的成组事件按最终条目状态处理。
- 新增、删除和移动只刷新受影响的父目录。折叠的目录延迟到再次展开时读取。保存一个文件不广播全树 `refreshSignal`。
- 显示 Git Diff 时按当前目录合并刷新 Git 状态。保留 `staged`、`unstaged` 和工作区内容的区分，Diff 结果不写入普通文件缓存。
- 大型目录把已展开的条目按显示顺序交给项目已有的 `@tanstack/react-virtual`。以目录和路径定位条目，保留键盘移动、选中、右键菜单和自动展开。先把目标行滚入渲染范围，再设置焦点。

## 接口文档

### 基础信息

沿用当前 Server 的 `/api/files`、认证、用户隔离和 [FilesController](../../src/server/Agw.Files/Api/FilesController.cs) 的错误映射。Standalone 与分开部署时的 Control Plane 提供这些接口。分开部署时，负责执行 Agent 的 Host 和提供文件接口的 Host 需要访问同一份 Project 文件。Desktop 不解析 Server 的物理路径。

- `projectId` 必填，非空 GUID，必须属于当前用户。
- `directoryId` 可选，GUID。省略时使用 Project 主目录，提供时必须属于该 Project。
- `path` 在文件读取和写入时必填，沿用现有相对路径校验和目录访问限制。
- 文件传输上限沿用 100 MiB。JSON 成功结果使用 `ApiResult.Ok`，文件内容和 SSE 使用各自的响应类型。文件内容、事件流均设置 `Cache-Control: no-store`，Desktop 受控内存缓存由应用自行管理。

### 接口列表

#### GET /api/files/download（扩展）

保留当前无条件下载。新增可选查询参数 `knownSha256`，值为本地持有的已保存原始字节的 64 位十六进制 SHA-256。以下 JSONC 展示查询字段，GET 无请求体。

```jsonc
{
  "projectId": "2251cf0d-d4c4-418d-8294-8e00df3fb2a7", // 项目标识 / Project ID
  "path": "docs/guide.md", // 相对路径 / Relative path
  "knownSha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" // 可选的已知版本 / Optional known version
}
```

1. 校验请求参数，按当前用户解析文件系统并打开文件，检查流长度。复用 `FileAppService.OpenReadAsync` 的检查。无条件下载仍只读取一次文件内容。
2. 只有传入 `knownSha256` 才从已打开的流计算 SHA-256。计算前后使用 [GetOpenedFileRevision](../../src/server/Agw.Files/Abstracts/IAgwFileSystem.cs) 检查同一文件句柄。期间版本变化时终止本次校验，返回 `4090024` 并保持待校验状态。此处的读取冲突只重新安排校验，不显示覆盖确认。
3. 哈希相同返回 `204 No Content` 并释放流。哈希不同将同一可定位流重置到起点，返回 `200 application/octet-stream` 和完整字节。空文件的 `200` 与内容未变的 `204` 必须区分。客户端始终以实际接收的字节计算新基线，禁止仅凭文件大小和修改时间判定相同。
4. 在 `@agw/projects-core` 增加条件读取函数，通过 [apiStream](../../src/clients/packages/api/src/client.ts) 区分响应状态，复用认证、错误映射与取消。保持原有 `downloadFile` 返回类型。Server 在一次校验中仍需读取文件并计算哈希，调用只发生在已失效、恢复连接、显式校验及定期复核时。

#### GET /api/files/watch（新增）

查询字段为 `projectId` 和可选的 `directoryId`。Server 先验证订阅权限，成功后以 `text/event-stream` 响应，关闭代理缓冲并及时刷新。每个 SSE 的 `data` 为一条 JSON 对象。

```jsonc
{
  "projectId": "2251cf0d-d4c4-418d-8294-8e00df3fb2a7", // 项目标识 / Project ID
  "directoryId": "95310445-a57f-4261-9c98-3a5a4cb3bd0d" // 可选的附加目录 / Optional additional directory
}
```

```jsonc
{
  "type": "changed", // 事件类型 / Event type
  "path": "docs/guide.md" // 当前目录根内的相对路径 / Path relative to the selected root
}
```

| `type` | `path` | 客户端操作 |
| --- | --- | --- |
| `ready` | 省略 | 确认监听已建立，补验订阅前开始的读取 |
| `changed` | 必填，非空文件路径 | 使该文件失效，按需校验。新条目通知父目录 |
| `directory` | 必填，目录路径，根目录为 `""` | 重读已展开的直接子项，核对该范围内已打开文件的删除、移动和权限变化 |
| `git` | 省略 | 仅使该目录根的 Git 状态失效 |
| `resync` | 省略 | 使该目录根的缓存失效，重新校验可见范围 |
| `heartbeat` | 省略 | 保持连接，不触发读取 |

每 20 秒发送一次心跳。连续 45 秒未收到任何消息时关闭旧连接，按 1、2、4、8 秒至最多 30 秒的间隔重新连接。订阅建立后清空等待计数。订阅与工作台身份绑定，释放订阅时取消定时器和 Server 监听器。连接不提供历史事件重放，重新连接一律按 `resync` 处理。响应开始后发生不可恢复错误时关闭流并记录原因。

#### PUT /api/files/write（沿用）

以下为覆盖已有文件的查询字段。请求体为 `multipart/form-data`，字段 `content` 是按所选编码、BOM 和换行方式生成的文件字节。

```jsonc
{
  "projectId": "2251cf0d-d4c4-418d-8294-8e00df3fb2a7", // 项目标识 / Project ID
  "path": "docs/guide.md", // 相对路径 / Relative path
  "overwrite": true, // 覆盖已有文件 / Replace existing file
  "createParents": false, // 保留现有目录要求 / Require existing parents
  "expectedSha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" // 编辑基线 / Edit baseline
}
```

成功响应示例列出 Desktop 使用的字段。创建新文件时使用 `overwrite=false` 并省略 `expectedSha256`。

```jsonc
{
  "code": 0, // 成功 / Success
  "title": "OK", // 结果标题 / Result title
  "data": { // 已写入的条目 / Written entry
    "name": "guide.md", // 文件名 / File name
    "path": "docs/guide.md", // 相对路径 / Relative path
    "type": "file", // 条目类型 / Entry type
    "size": 1840, // 字节数 / Bytes
    "modifiedTime": "2026-12-16T09:10:00Z" // 修改时间 / Modification time
  }
}
```

#### Desktop 内部文档接口（新增）

以下方法只用于当前文档。工作台通过专用端口调用，页面由 broker 从已验证的连接与宿主登记中取得文件身份。文件字节和编辑文本不进入标签持久化数据或 `view.onShow` 参数。

| 操作 | 输入 | 结果 |
| --- | --- | --- |
| `documents.readCurrent` | 绑定的文件、显示代次、可选编码和查看器已持有的版本 | 返回解码后的文本、格式和 SHA-256，或同版本同编码的 `unchanged` |
| `documents.changed` | 宿主通知当前页面，含显示代次和失效序号 | 仅当前绑定的文档接收提示，按会话状态刷新 |
| `documents.saveCurrent` | 绑定的文件、快照文本、编码、BOM、换行和 `expectedSha256` | 写入成功后返回该快照的 SHA-256，失败沿用文件错误 |

在 SDK 的 `openTextDocument` 和 Desktop 的 `SourceDocument` 中把自动显示、主动 Reload 和冲突复核区分开。自动显示可以跳过相同版本的 `adapter.load`。手动重新读取、重新指定编码和确认覆盖走现有直接读取逻辑。新增能力仅在宿主已登记当前文件时使用，第三方扩展原有调用无需改动。

页面收到的 `documents.changed` 只含当前文件的显示代次与失效序号，不携带其他页面的正文。每个编辑器单独保留打开时的基线。若 Source 和 Mixed 都有草稿，Source 保存成功只能刷新共享的已保存版本。Mixed 仍持有自己的旧基线，下一次保存会触发已有的条件写入检查。

### 错误与兼容性

| 条件 | 结果 | Desktop 处理 |
| --- | --- | --- |
| 项目标识、路径或哈希格式无效 | `4000001 InvalidParam` | 终止操作，不写入缓存 |
| 当前账号无权访问路径或文件不可写 | `4030005 FilePathOutsideRoot`、`4030007 FileNotWritable` | 拒绝对应操作，读取权限失效时撤销内容访问 |
| Project、目录或文件不存在 | `4040007 ResourceNotFound`，文件系统也可返回 `4040001` 或 `4040002` | 清除失效条目，保留已有草稿并提示 |
| 保存前文件已经变化 | `4090024 FileChanged` | 进入冲突交互 |
| 文件超过 100 MiB | `4130001 FileTooLarge` | 终止传输并提示 |
| 登录失效、工作台或页面已更换 | `401`、`ERR_CONNECTION_CHANGED`、`ERR_FRAME_GONE` | 取消旧操作，禁止向新身份交付结果 |

更新 Server 的 OpenAPI 描述并通过 `pnpm gen:api` 生成客户端类型。旧 Desktop 继续使用无条件下载。旧 Server 忽略新查询参数并返回 `200` 时，按实际字节计算哈希。变化流不可用时显示连接状态，当前文件在重新显示和窗口恢复时进行后台校验。只有原文件请求仍通过授权时才能继续使用该范围，订阅失败不能授予任何读取权限。

## 外部依赖风险

- **文件监听与代理**。共享文件系统可能遗漏通知，反向代理也可能中断 SSE。订阅缺失期间，后台校验负责发现变化。保存时仍须在 Server 的文件锁内核对 `expectedSha256`。外部程序不受该锁约束，仍存在最终复核与原子替换之间的时间窗口。
- **编辑器与进程内存**。大型表格的布局、全文解析和单个超长代码块仍可能产生长任务。分别记录解析、插件、布局、绘制和内存峰值。限制已保存缓存与后台任务，禁止为整个项目预建模型或 iframe。
- **Extension Host 重启**。连接代次改变后废弃旧端口和缓存。Source 保留 renderer 内存中的草稿。已终止的 iframe 无法从已保存缓存恢复未提交的编辑，不得将重新取得的 Server 内容标为已恢复草稿。

## 测试计划

### 单元测试

| 验证位置 | 操作与预期 |
| --- | --- |
| `Agw.Files.Tests` | 使用真实临时 Project，验证空文件 `200`、相同哈希 `204`、不同哈希 `200`、错误哈希、同大小同修改时间的内容变化、附加目录、越界路径和文件超限 |
| `ProjectDocumentStore` | 并发打开同一文件只下载一次。取消一个等待者后其他读取继续。旧身份、旧页面和旧代次的结果全部被拒绝 |
| `document-state.test.ts` | 保存中继续输入、撤销至提交快照、重复保存、外部修改、响应丢失后校验，逐项核对基线和未保存状态 |
| Markdown 编辑器 | 对含 100、500、1,000 个代码块的文档执行正文输入、代码输入、语言切换、删除、粘贴和撤销，验证调用次数和最终装饰。保留 Markdown 回写、脚注与源位置测试 |
| 标签与文件树 | 验证单击预览、双击固定、中文组字期间切换、跨 Project 同名文件、目录重命名、菜单焦点和键盘定位 |

### 集成测试

Desktop 自动化与端到端测试仅在本地 UTM 的 macOS 中运行。先完成组件和集成检查，再验证主流程。按照仓库要求，运行 `pnpm --filter @agw/desktop test:extensions` 前每次单独取得确认。

1. **连续浏览**。正式构建连接真实 Standalone Host，单击 `A.md → B.md → A.md`，再切换 Source、Mixed、Preview。有效版本的 A 只下载一次。另测固定标签来回切换、手动 Reload 和显式关闭，分别核对请求数、页面创建次数、撤销、光标与焦点。
2. **并发写入**。连接两个 Desktop，会话一保留草稿，会话二或 Agent 修改同一文件。验证未编辑视图刷新、草稿保留、取消冲突、确认覆盖前再次修改、删除后重新创建，以及保存第 10 版期间输入第 11 版。
3. **网络与身份**。使用真实 Server 和可控网络延迟，在 200 ms RTT 下持续输入、滚动和保存。分别在上传前、Server 写入成功后返回响应前、SSE 通知期间中断连接。重新连接、切换账号和撤销文件授权后核对版本、监听器回收和权限隔离。
4. **目录树**。展开 20 个目录，覆盖已有文件时不重新列出无关目录。另一个程序在已展开目录新增文件时，依靠目录事件及时显示。替换现有“等到保存另一个文件才出现”的测试前提。监听溢出与重连后重新取得可见目录。

### 性能与回归测试

- 在 [performancePhase](../../src/clients/desktop/src/main/extensions.integration.ts) 中保留原始样本和每次测量。稳定运行场景独立预热后各测 50 次，冷启动每组测 20 次，每次启动新进程。按升序第 `ceil(0.95 × N)` 个样本计算 P95。不得用三次最小值代替尾部延迟。
- 统一从点击文件开始，分别记录首个正文帧、可以输入、后台增强完成。输入从 `keydown` 或中文输入法提交算到文字显示且布局完成。保存分别记录首次状态变化、快照生成、请求完成和确认后状态变化。跨页面用 `performance.timeOrigin` 换算时刻。
- 记录读取次数、下载字节数、缓存命中、iframe 和 Monaco 实例创建次数、每次事务高亮块数、目录请求数、超过 50 ms 的主线程任务及进程内存。指标使用文件类型和大小区间，省略路径、内容、凭据和原始哈希。
- 连续切换 100 个文件后关闭所有标签并等待后台任务结束，验证无遗留订阅、编辑器、页面端口和超预算缓存。回归现有编码、换行、BOM、Git Diff、行评论、Markdown 搜索与大纲、Mermaid、Excalidraw、第三方查看器、Web 只读 Source 和扩展权限测试。
