# Desktop 与本机 Server 性能优化计划

## 背景

基准版本为 `origin/main` 的 `e12e5aa7`。主要场景是在同一台 Mac 上运行打包版 Desktop Full 和独立的 `agw-server`。目标是缩短用户打开窗口、切换对话和阅读流式回复时的等待时间。当前证据来自源码，尚无这三个场景的性能基线。

本机 [Server 配置](../../src/clients/desktop/src/main/settings/server-profiles.ts) 默认使用 `127.0.0.1`。Standalone Host 在同一个 .NET 进程中运行 Control Plane 和 Data Plane，默认使用 SQLite 和 InProcess。[执行连接](../../src/clients/packages/chat-runtime/src/execution-session.ts) 已使用 WebSocket 并启用 `skipNegotiation`。保留现有进程边界、HTTP API 和 SignalR。Desktop 重启时，Server 能够继续运行。所有数据访问仍由 Server 认证和授权。

## 设计目标

### 功能目标

1. 启动时可以操作窗口、打开本地设置。连接成功并完成身份校验后，工作区才请求项目和对话数据。
2. 同一次进入工作区时，项目标签栏和聊天区域共享项目列表。切换 Server 或用户时，保持数据隔离。
3. 大项目可以按页读取对话摘要。长对话的历史记录数量不再决定需要传入 .NET 的状态行数。
4. 后台对话继续执行和接收事件。切回标签页时显示最新内容，保留草稿、待处理请求和阅读位置。

### 技术目标

以下为建议验收值。每项均与同一台虚拟机、同一份数据上的基线对照。每个 PR 同时检查用户操作耗时和内部工作量。

| 场景 | 用户操作指标 | 可独立验证的条件 |
| --- | --- | --- |
| 启动 Desktop Full | 冷启动至可操作窗口的 P95 降低 20%，同时报告至聊天框可输入的 P95 | daemon 尚在准备时能打开设置。正常首次进入工作区时，Shell 和 Chat 合计发出 1 次项目列表 GET |
| 本机 Server 延迟就绪 | 重试等待期间，从 `server.json` 更新到发出下次探测的 P95 ≤ 100 ms | 每次连接最多同时发出 1 个探测请求。复用已有实例时无需等待文件变化 |
| 大项目与长对话 | 侧栏首批 20 条摘要可见的 P95 降低 20% | 对话分页在数据库完成。每页最新状态返回行数 ≤ 该页对话数，SQL 次数不随页内对话数增加 |
| 1 个前台、3 个后台对话持续输出 | 相同事件序列下 renderer 的 CPU 时间降低 20% | 隐藏期间由流式增量触发的消息列表构建、Markdown 渲染、布局测量和滚动次数均为 0 |

每次对照都检查热启动至可输入、选中对话至正文首帧、前台事件至绘制的 P95。任一指标连续两组退化超过 5%，需定位原因再合入。若基线显示某个环节的全部耗时都不足以达到建议目标，在修改前记录耗时占比并调整该项优先级和目标。

## 总体设计

计划分为四个可以独立验收的 PR。PR 1 建立基线并处理启动和重复查询，PR 2 缩短 Server 就绪后的等待时间。PR 3 和 PR 4 分别处理数据库与渲染，根据测量结果安排顺序。每个 PR 保留独立的前后对照结果。

```mermaid
sequenceDiagram
    participant M as Electron main
    participant R as Desktop renderer
    participant S as 本机 Server
    par 加载窗口
        M->>R: 准备 renderer session 并加载页面
        R->>R: 显示连接状态和设置入口
    and 准备服务
        M->>S: 检查复用条件或启动 daemon
    end
    M-->>R: 本机 daemon 准备任务结束
    R->>M: 读取最新运行状态
    R->>S: GET /api/server-info
    opt 连接暂不可用
        S-->>M: 写入 runtime/server.json
        M-->>R: 通知重新读取运行状态
        R->>S: 按最新地址重新探测
    end
    R->>S: 按现有流程完成 Setup 或校验登录会话
    R->>S: Shell 与 Chat 共享 GET /api/projects
```

## 详细设计

### 1. PR 1　窗口启动和项目列表

**1.1 建立基线。** 在功能调整前，用同一套计时记录基准版和候选版。启动以 Electron main 入口为起点，分别记录 `app.whenReady`、daemon 准备起止、`loadRenderer`、窗口显示、连接界面首次可操作、探测、登录会话校验、项目列表完成和聊天框首次可输入。用同一启动编号关联记录。跨进程耗时由同一计时端接收里程碑后计算，各进程内部使用单调时钟。只记录阶段、耗时、次数和结果，不记录凭据、消息正文或文件内容。

**1.2 让窗口和 daemon 同时准备。** [主进程入口](../../src/clients/desktop/src/main/index.ts) 当前在 `loadRenderer` 前等待安装或卸载。在协议、IPC 和窗口初始化完成后，启动一次 [DaemonManager](../../src/clients/desktop/src/main/daemon/daemon-manager.ts) 准备任务，与 `prepareRendererSession` 及页面加载并行。保留 Full 的安装和复用检查、Client 的卸载、错误提示、OAuth 回调和窗口恢复逻辑。窗口重建时复用同一任务。

- [DesktopConnectionGate](../../src/clients/desktop/renderer/src/runtime/desktop-connection-gate.tsx) 在连接期间提供本地设置入口。保持现有工作区访问条件，允许立即调整 Server 配置。
- 仅本机连接在首次探测前等待本次 daemon 操作结束，并重新读取运行状态，防止连接到正在被替换的实例。远程连接直接按现有流程执行。准备失败时报告错误，继续按现有连接规则判断服务是否可用。
- [DesktopRuntimeProvider](../../src/clients/desktop/renderer/src/runtime/runtime-provider.tsx) 保留连接代次检查和取消机制。切换 profile 后，旧任务不得启动新的探测、打开 Setup 或更新当前用户。分别测量窗口可操作和实际输入成功的时间。

**1.3 共享项目列表。** [ChatShell](../../src/clients/desktop/renderer/src/runtime/components/app-shell.tsx) 使用 `["projects", serverId]`，[ChatProjectProvider](../../src/clients/packages/chat/src/ui-web/pages/chat/chat-project-provider.tsx) 使用 `["projects"]`。两者请求相同的 `GET /api/projects`。

- 在 [@agw/projects](../../src/clients/packages/projects/src/index.ts) 导出共用查询定义，使用 `["projects"]`、完整项目响应类型和相同的查询函数，传递取消信号。为两个调用点设置 5 秒的新鲜期，覆盖先后挂载的情况。保留显式刷新。
- 继续由 [ServerQueryClientRegistry](../../src/clients/desktop/renderer/src/runtime/query-client-registry.ts) 按 profile、地址和凭据隔离缓存。项目标签偏好仍按 `serverId` 保存。创建项目时写入共用列表，检查创建、编辑、删除后的失效和详情刷新。仅刷新列表时使用精确匹配。
- 分别验证两个组件同时挂载、第二个组件在首次响应后挂载、项目变更、退出登录、地址变更和 A → B → A 切换。请求计数限定在无失败、无主动刷新、无项目变更的一次启动中。

### 2. PR 2　本机 Server 就绪通知

[connectServer](../../src/clients/desktop/renderer/src/runtime/server-connection.ts) 在本机探测失败后等待 1 秒才重新读取地址。[Standalone Host](../../src/server/Agw.Host/Program.cs) 在 `StartAsync` 后通过 [ServerRuntimeDescriptorStore](../../src/server/Agw.Host/Runtime/ServerRuntimeDescriptorStore.cs) 原子替换 `runtime/server.json`。记录 Server 已经可用到下一次探测之间的时间，作为这项改动的收益依据。

1. 只在本机连接期间，由 main 监听运行目录中的目标文件变化。先订阅再读取，覆盖文件已经存在、目录尚未创建和文件原子替换。复用 [readLocalServerRuntime](../../src/clients/desktop/src/main/runtime/local-server-runtime.ts) 对回环地址、端口、进程和版本的检查。
2. 通过受信任的 preload bridge 发送状态变化通知。renderer 收到通知后结束重试等待，重新读取状态并请求 `/api/server-info`。探测进行中合并重复通知，保留最新一次地址变化，拒绝旧实例的迟到结果。
3. 保留 1 秒定时重试、单次 3 秒和总计 30 秒的探测期限。只有现有可重试错误进入等待。成功、取消、超时、切换配置和关闭窗口时清理订阅与计时器。主进程的 [DesktopNotificationStream](../../src/clients/desktop/src/main/notification-stream.ts) 与执行连接使用相同的有效地址，验证端口变化后通知仍可送达。
4. 验证已有实例、首次启动、升级重启、旧 PID、端口变化、通知缺失、重复通知、切换远程及超时。文件变化只用于唤醒探测。保留 API 版本检查、首次 Setup、Bearer 校验、本机凭据签发和 OIDC 流程。

### 3. PR 3　侧栏分页与最新状态

[侧栏](../../src/clients/desktop/renderer/src/runtime/components/workspace/use-conversation-sidebar-query.ts) 每页读取 20 条。[ListResponsesAsync](../../src/server/Agw.Projects/Application/ProjectConversationAppService.cs) 分别读取总数、分页结果、计数和状态。分别记录每条 SQL 的耗时、返回行数、执行计划及 .NET 分配量。另计选中对话的详情和消息请求，保持列表显示与正文首帧两项独立指标。

1. **按项目会话数量验证分页。** 固定每个对话的历史长度，扩大项目会话数量。`GetConversationPageAsync` 遇到 SQLite 不支持的 `DateTimeOffset` 排序时，会把全部候选行传入内存再分页。用实际 SQL 确认是否命中该分支。SQLite 在 Infrastructure 中复用 [SqliteUtcTicks](../../src/server/Agw.Infrastructure/Data/SqliteUtcTicks.cs)，按 `UpdateTime ?? CreateTime`、`Id` 降序执行数据库分页。PostgreSQL 保留原生时间排序。验证相同时刻、时区偏移和跨页顺序。
2. **按历史长度验证状态查询。** 固定页内会话数量，扩大每个对话的历史长度。当前 `statusRecords` 读取当页全部历史状态，随后按任务分组。改为在数据库中按当页 ID 批量选出每个会话的最新任务及其最新记录。保留现有计数聚合，禁止逐个会话发送查询。
3. **保持原有语义。** 依据 [TaskExecutionMapper.ToTask](../../src/server/Agw.Projects/Application/TaskExecutionMapper.cs) 和 `GetLatestTask` 验证两级排序。任务按最大有效更新时间、最早创建时间、`TaskId` 依次降序。任务内按有效更新时间、创建时间、记录 `Id` 依次降序。有效更新时间为 `UpdateTime ?? CreateTime`。错误信息取 `TaskErrorMessage ?? Error`。执行数按不同 `TaskId` 计数，消息数只统计内容和序号均存在的记录。
4. **验证边界。** 保留项目所有权、用户过滤、`ContextId`、空会话、原生会话可见条件、扩展访问状态和取消操作。对同一组数据逐字段核对基准版与候选版，覆盖并发任务、时间相同、失败、取消及无历史数据。分别验证 SQLite 和 PostgreSQL。

### 4. PR 4　隐藏聊天标签页的渲染

[MainWorkspace](../../src/clients/desktop/renderer/src/runtime/components/workspace/main-workspace.tsx) 保留已经打开的标签页。[ChatTabPanel](../../src/clients/desktop/renderer/src/runtime/components/workspace/chat-tab-panel.tsx) 已把可见性传入 `ChatSessionProvider` 和 `DesktopChatPane`。[ChatConversationPane](../../src/clients/packages/chat/src/ui-web/pages/chat/chat-workspace.tsx) 尚未把它传入 [Chat](../../src/clients/packages/chat/src/ui-web/components/message/chat.tsx) 的消息渲染逻辑。

1. 将现有可见性传至消息区域，Web 和浮动聊天保持默认可见。保留 [50 ms 消息批处理](../../src/clients/packages/execution-core/src/batcher.ts)、历史渲染复用以及列表虚拟化。
2. 隐藏时继续合并消息、处理重连、待审批请求、队列和完成事件，维护最新会话状态。暂停消息展示模型构建、Markdown 更新、列表测量、自动滚动和由界面触发的历史加载。保持执行组件挂载，保留原有草稿和附件。
3. 恢复可见时使用最新状态更新一次消息区域。此前位于末尾则继续跟随输出，阅读历史时恢复消息锚点和偏移。验证后台完成、报错、等待审批、断线重连和快速连续切换，检查消息顺序、重复订阅、输入焦点和未读状态。

## 数据库设计

本计划使用现有表和索引。复杂查询接口归属 `Agw.Projects/Application/Persistence`，数据库实现归属 `Agw.Infrastructure/Projects`。检查 SQLite 与 PostgreSQL 的实际查询计划和扫描行数。需要新增索引时另列写入成本和两种数据库的迁移需求，迁移由用户明确授权后生成。

## 接口文档

现有 HTTP、SignalR 和 OpenAPI 响应保持不变。Desktop 内部 bridge 增加本机 daemon 准备结果和运行状态变化通知，仅供受信任的工作台使用。通知不携带凭据，运行状态仍由既有接口读取。

## 测试计划

### 基准环境与样本

所有 Desktop 自动化、组件测试和端到端测试都在本地 UTM 的 macOS 中执行。性能测试使用打包版 Desktop Full 和同机 Standalone Host。记录版本、虚拟机 CPU 与内存、数据规模、请求数和失败次数。基准版和候选版交替运行，每个场景每版建议采集 50 次，分别报告 P50、P95 和样本数。首次 Setup 单独验证。失败和超时独立报告。

| 场景 | 固定条件与操作 | 记录内容 |
| --- | --- | --- |
| 热启动、冷启动 | 每次重新启动 Desktop。分别保持 daemon 已运行、daemon 未运行。沿用同一份已初始化数据和有效凭据 | 启动至可操作、启动至输入可见、各阶段耗时、探测次数、Projects 请求数 |
| 项目规模 | 每个对话固定 10 条历史，分别准备 100 和 5,000 个对话。读取第一页和后续页 | 侧栏首帧、SQL 时间及返回行数、.NET 分配量、响应字节数 |
| 历史长度 | 同一页 20 个对话，每个对话分别包含 10 和 5,000 条历史。另测切换到尚未加载的对话 | 列表耗时、选中至正文首帧、详情与消息请求、JSON 解析、渲染时间 |
| 并行输出 | 同一前台对话，分别增加 0、1、3 个后台对话。固定事件内容、频率和持续时间 | 前台收到事件至对应内容绘制、切回至最新内容、CPU 时间、内存峰值、超过 50 ms 的主线程任务数 |

流式测试通过真实 Server 和 SignalR 连接运行。基于仓库的 [A2A 测试服务](../../tests/Agw.A2A.TestServer/Program.cs) 增加固定节奏的多段输出用例，校验接收的事件数和最终内容。以 renderer 收到事件为计时起点，用 Chromium trace 核对对应绘制帧。聊天框可输入用实际输入后字符可见来确认。

### 正确性与回归

- **PR 1、PR 2**　扩展 [连接界面测试](../../src/clients/desktop/renderer/src/runtime/desktop-connection-gate.test.ts)、[缓存隔离测试](../../src/clients/desktop/renderer/src/runtime/query-client-registry.test.ts) 和 [延迟启动集成测试](../../src/clients/desktop/renderer/src/runtime/server-connection.integration.ts)。在仓库根目录执行 `dotnet build src/server/Agw.Standalone.Host`，在 `src` 中单独执行 `pnpm --filter @agw/desktop exec tsx --test renderer/src/runtime/server-connection.integration.ts`。另测 Client、Full 选择远程 Server、无效凭据、首次 Setup 和版本不兼容。
- **PR 3**　扩展 [ProjectConversationAppServiceTests](../../tests/Agw.Projects.Tests/ProjectConversationAppServiceTests.cs)，运行 `Agw.Projects.Tests`、PostgreSQL 对应用例和 `Agw.Architecture.Tests`。持久化访问发生变化时同步核对访问清单。
- **PR 4**　运行 `@agw/chat`、`@agw/chat-runtime` 和 `@agw/desktop` 对应的单元及浏览器组件测试。检查 Web、Desktop 工作区和浮动聊天。相关集成和组件测试通过后执行打包版主流程。

### 后续优化的判断条件

- **登录请求合并**　仅在已初始化且凭据有效的热启动中，若探测和会话校验之间的连续往返占到可输入耗时的 10% 以上，再评估一次请求返回 Server 身份和当前用户。兼容现有 Server、Setup 和登录流程。
- **空闲页面释放**　仅在多次打开和关闭标签后的内存记录显示空闲页面长期占用明显时，评估按最近使用顺序限制可恢复页面数量。排除正在执行、等待审批、含草稿或未保存编辑的页面。
- **同机传输**　按单次请求关联客户端与 Server 的时间记录，区分传输、Server 处理、SQL、Git、序列化、解析和绘制。若最慢的 5% 样本中传输耗时占比的中位数超过 15%，选取一条高频请求进行 A/B 测试。以现有回环 HTTP 为基准，分别评估 Unix 域套接字、Windows 命名管道或更紧凑的编码。每次只改变一个因素，计入 Electron main 转发成本。保持相同的认证、授权、取消和远程连接行为。
