# Execution traces 页面优化

## 背景

[Turn 链路追踪](./2026-11-28-Turn链路追踪.md)已经定义了一个 Turn 对应一个 OpenTelemetry trace，覆盖同一个 Turn 的多个 Segment。现有 Dashboard 的 `Execution traces` 表格仍读取 `/api/traces`，一行是一次 Agentflow 节点执行，而不是一条 Turn trace；独立的 `/traces` 页面目前是占位页。

本方案面向排查 Agent / Agentflow 执行问题的用户：先找到一次执行，再定位某个 Step，核对模型回复、工具参数和返回。只设计查询与展示，不改变 Turn、Step 的执行逻辑或埋点协议。

## 设计目标

1. **一级页面：一条 trace 一行。** 显示开始时间和结束时间；跨进程恢复不会生成新行。
2. **二级页面：左树右详情。** 左侧按 Step 分组，列出模型输入、模型响应和每次工具调用；右侧展示所选 Step 的 System prompt、User prompt、模型回复，以及每次工具调用与响应。Agentflow 保留 Superstep、节点和节点内 Step 的层级。
3. **区分执行状态与采集状态。** 未结束、span 尚未到达、未采集内容、工具没有返回，都有不同的展示；不从相邻 Step 或对话历史补猜数据。

## 总体设计

| 职责 | 数据源 | 设计决策 |
| --- | --- | --- |
| 列表、详情页摘要 | `project_conversation_turn` + 所属 Conversation | 解析 `TraceParent` 得到 `traceId`，用 Turn 持久化状态和时间做分页和筛选，不依赖 span 的到达顺序。 |
| Step 树、模型和工具内容 | 已接收 OTLP span 的追踪后端 | Agw 服务端按 traceId 查询并投影为语义树，不把追踪后端地址、凭据和原始 OTLP 返回给客户端。 |
| 原 Agentflow 节点记录 | `agentflow_trace` / `GET /api/traces` | 保留原接口和存储；不参与新列表去重，不作为内容兜底。 |

把 `/traces` 作为独立列表入口。Dashboard 原区块改为同一列表组件（含 `View all` 入口），不再用相同标题展示旧节点表。二级页面使用固定路径 `/traces/detail?turnId=<id>[&node=<key>]`。用 `turnId` 定位 DB 记录及项目权限，traceId 由服务端解析；用户仍可在页面查看及复制完整 traceId。固定路径兼容 Desktop Next.js 静态导出，Web 与 Desktop 共用 `@agw/observability` 组件。

## 详细设计

### 1. 一级页面：Trace 列表

```text
Execution traces
[ Project ID ] [ Conversation ID ] [ Target type ▾ ] [ From ] [ To ] [ Search ] [ Reset ]

Trace ID      Target       Status      Start time (local)     End time (local)       Duration
af93…c210 ↗   Agent        Completed   2026-11-28 10:22:03    2026-11-28 10:22:15    12.3 s
c621…d841 ↗   Agentflow    Running     2026-11-28 10:20:08    —                     —
                                                     Showing 1–20 of 64    [ ‹ ] [ › ]
```

- Trace ID 是详情链接；桌面显示首尾缩写，完整值在可键盘访问的提示中可读，并在详情页提供复制操作。目标显示 Agent / Agentflow，若有名称则优先显示名称，并保留 ID 可查；非空的状态和时间不靠颜色表达。
- 开始/结束采用 `StartedAt` / `FinishedAt`，即 **Turn 生命周期** 的起止；包含队列等待、人工等待与恢复间隔。不是根 span 的受理耗时、最后一条到达的 span 时间，也不是多段耗时相加。这个口径保证列表在批量导出延迟、`turn.finish` 丢失或中断后的尾随 span 到达时保持稳定；如果后续需要 OTLP span 覆盖窗口，应在详情中以独立指标注明。未终止时 End time 和 Duration 显示 `—`，不将当前时间伪装成结束时间。失败/中断只要有 `FinishedAt` 就正常呈现。
- 默认按 `StartedAt desc, TurnId desc` 排序，每页 20 条。列表和详情使用客户端本地时间。`From` / `To` 接收本地时间，发送请求时转换为 UTC，按开始时间的闭区间筛选。项目、Conversation UUID、目标类型可组合筛选，Agentflow ID 作为目标类型为 Agentflow 时的可选筛选项。旧表的 Conversation 输入实际是 `ContextId`；新表明确使用 Conversation UUID，不把旧参数静默解释成新 ID。
- 列表仅包含有合法且已采样 `TraceParent` 的 Turn（表示有预期 trace，不代表 span 已入库）。未开启导出时不伪造记录，也不补录旧 Turn。区分首次加载、查询失败（可重试）、无匹配结果（可清除筛选）。
- 已应用筛选和分页放在列表 URL。打开详情时记录当前列表入口和参数（只接受 `/traces` 或 `/dashboard` 的站内返回目标）；返回恢复该页筛选、滚动位置和原链接焦点。直接打开详情没有列表上下文时返回 `/traces`。

### 2. 二级页面：Step 树与详情

```text
Execution traces / af93…c210   [Copy trace ID]   [Refresh]
Completed · Agent · Start 2026-11-28 10:22:03 · End 2026-11-28 10:22:15 · 12.3 s
┌─ Steps ─────────────────────┬─ Step 2 ─────────────────────────────────┐
│ ▸ Step 1                   │ Step 2 · 2026-11-28 10:22:09 · 5.1 s     │
│ ▾ Step 2 (selected)         │ Model input                              │
│   ├─ Model input            │   System prompt  [Expand]                │
│   ├─ Model response         │   User prompt    [Expand]                │
│   ├─ lookup_order            │ Model response                           │
│   └─ format_summary          │   <assistant reply>                      │
│ ▸ Step 3                    │ Tool calls (2)                           │
│                             │   lookup_order           Succeeded      │
│                             │     Arguments { ... }  Response { ... } │
│                             │   format_summary         Failed         │
│                             │     Arguments { ... }                   │
│                             │     Response   No response recorded      │
└────────────────────────────┴──────────────────────────────────────────┘
```

- 首次进入按树的展示顺序选中第一个真实 Step，展开它及祖先；其他分组默认折叠。没有真实 Step 但有恢复工具或节点时，选中第一个可查看详情的分组；什么都没有时显示明确的空态。
- 单击 Step 标题展示整步；展开箭头单独控制折叠，不切换选择。单击左侧 Model input / Model response / 工具项，仍保留整步详情，展开目标内容块并滚动定位；同名工具调用逐条显示，不只按工具名合并。Superstep / 节点标题选中后显示自身摘要，不把后代的模型输入或回复冒充当前层的数据。
- `node` 保存选中的 Step 或具体叶子标识，可复制 URL 深链。找不到指定节点时提示“该节点不可用”，回退到默认选择；主动刷新尽量保留选中和展开状态。用户切换树节点时替换 URL，不给浏览器历史堆积每次点击。
- **模型输入**：每次模型调用的 `Model input` 位于对应 `Model response` 前，分为 `System prompt` 和 `User prompt` 两块，标题始终可见，长内容可展开。System prompt 展示采集到的系统指令及 `system` 角色消息，并区分来源；User prompt 展示本次实际发送的 `user` 角色消息，保留原顺序，不只取最后一条。输入可能含多轮历史；不把 `assistant`、`tool` 或其他角色当作 user，不用当前 Agent 配置、Turn 原始消息或相邻 Step 回填。缺失显示 `Content not recorded`，已知没有对应角色则显示 `No messages`，采集或返回时被截断则明确提示。若一步内有多次模型调用，输入与响应逐次配对，不将某次调用的 prompt 混入另一次。没有模型调用的纯工具分组不显示 prompt 区。
- **模型回复**：逐条展示 assistant 输出和响应模型名（如采集到）。保留多次响应的顺序；只包含工具调用而没有正文时写 `No text response`，不把工具参数混入正文。其他角色的完整输入上下文和 token 明细不在本期范围内。
- **工具调用**：每张卡片展示工具名、状态、耗时、调用 ID（如有）、`Arguments`、`Response`。错误另外显示已记录错误码/描述。`agw.tool.outcome = no_result` 显示 `No response reported`；失败且没有结果显示 `No response recorded`；在没有明确信号时用 `Not recorded`，不推断工具还在运行或结果为空。已采集的 `null`、空字符串和空对象按实际值显示。
- 长输出先预览，再展开；结构化载荷格式化为 JSON，解析失败按纯文本呈现。左侧约 300 px、右侧自适应，宽屏两侧独立滚动；窄屏在同一二级路由通过 `Steps` / `Details` 切换，点选节点后进入详情，返回步骤列表保留选择。
- 沿用现有表格、Badge、按钮和颜色 token，不另起主题。选中态与键盘焦点分别可见；树用嵌套列表、独立展开按钮（`aria-expanded`）和可聚焦的选择控件（`aria-current` 标记当前条目），支持 Tab 和原生 Enter / Space。所有可点击控件使用 `cursor: pointer`，非交互行不使用手型；不把 hover 作为唯一信息入口。

### 3. 从 span 生成 Step 树

先按 `spanId` 对同一 trace 的 span 去重并建立 `parentSpanId` 索引，再识别业务节点。`agw.step.index` 只用来显示序号，和 `Agw.Execution` 的 Step / Superstep span 名称一起用于识别类型，不作为全局主键。默认按执行先后排序：顶层显式 Segment 按 `agw.turn.segment.index`，同一调用作用域内 Step / Superstep 按序号，其他同层条目按开始时间、spanId 稳定排序。单一 Segment 可隐藏外层标题，但不改变节点身份。

| 场景 | 投影规则 |
| --- | --- |
| System Agent | 每个 `chat` span 对应一次模型调用：System prompt 读取 `gen_ai.system_instructions` 及 `gen_ai.input.messages` 中的 `system` 角色消息，User prompt 读取同一 span 输入中 `user` 角色消息；回复取 `gen_ai.output.messages`。模型输入和回复共享调用 span 归属，各有可定位的节点 key。将 `execute_tool` span 投影为工具项，参数和结果取 `gen_ai.tool.call.arguments` / `.result`；`gen_ai.tool.call.id` 用于展示，节点身份仍使用 spanId。 |
| External Agent | 没有 `chat` span 时，用该 Step 的 `gen_ai.output.messages` 展示回复；若该 Step 有输入属性，则按相同角色规则展示，并标明是 `Input forwarded to provider`，不是 provider 的完整模型请求。第一步可能有转发的 user 消息，后续 Step 缺少输入或 provider 没有暴露系统指令时各自标为未记录，不用其他 Step 补齐。已经有 chat 时以 chat 为准，不再重复渲染 Step 输出。工具结果只取有明确归属的工具 span。 |
| InProcess 恢复 | `agw.step.resumed=true` 时，只和同一调用作用域、同一序号且唯一可确认的前置 Step 合并展示；工具只展示一次，保留恢复标记。找不到原 Step 时保留单独的 `Step N · Resumed`。 |
| Distributed 恢复 | 保留各 Segment 的作用域。同序号 Step 跨 Segment 不合并。无 Step 祖先、直接归属 Segment 的前置工具放在 `Resumed tools` 分组，不挂入后续 Step。 |
| Agentflow / 后台 Agent | `Segment → Superstep → Node → Step`；嵌套节点保留归属。后台 Agent 以其调用 span 作为独立作用域，挂在触发它的工具之下，内部 Step 不并入外层 Step。没有可见 span 的 Superstep 不补空行。 |
| span 不全 | 沿父链识别最近的业务归属，不跨 Agent 调用边界。父链断裂且不能归属的业务 span 放入 `Unassigned spans` 并提示采集不全；不按时间邻近猜测，也不把 HTTP / EF / MCP 等基础设施 span 展平成 Step。 |

真实节点使用带类型前缀的 spanId 作为透传 key，虚拟分组使用所属 scope spanId 加后缀。恢复 Step 暂时独立显示时，后续合并应继续解析其旧 key 到合并后的节点。时间字段按现有 span 报告的数据呈现；合并后 Step 的持续时间按各执行片段区间的并集计算，不含片段间等待。

### 4. 采集、授权与性能

- OTLP 是写入协议，`OpenTelemetry:OtlpEndpoint` 不是查询地址。新增服务端 `IExecutionTraceReader`；第一版建议提供 Tempo HTTP 按 ID 读取的适配器，部署时单独配置查询端点和凭据，并验证它与 OTLP 实际写入同一后端及租户。保留适配层以支持其他后端；不把 Tempo 视为已部署，也不为展示另建 span 存储。
- 列表和详情均按 Conversation 所属项目做服务端授权。详情先按 `turnId` 查找并校验权限，再由服务端从 DB 派生 traceId 后查询。不存在或无权均返回 404；对于返回 span 校验 traceId，以及可用的根/终态 Turn 和项目标识；标识冲突时不返回内容。查询端点由部署配置，客户端不可指定。
- `traceDataState` 与 Turn `status` 分离：`available` 有可展示数据；`partial` 已知存在断链、缺少预期根/终态（终态仅对已结束 Turn 检查）或达到响应上限；`notFound` 尚未可查（也可能超出保留期，不能仅凭 404 断定）；`notConfigured` 未设置查询端；`unavailable` 超时或上游失败。后二者仍显示 Turn 摘要。`partial` 保留可用内容。支持手动刷新，不承诺实时流式追踪。没有 Step 也不一定意味着数据丢失，例如执行在首个模型调用前即结束。
- 内容字段缺失时显示 `Content not recorded`，不从当前服务配置推断历史 trace 是否关闭了采集，也不从用户对话历史补齐。Prompt、回复和工具内容可能含敏感数据：按项目权限显示，按纯文本/受控格式渲染，不执行 HTML，不写进日志、URL、浏览器持久存储或分析事件。详情与内容响应使用 `Cache-Control: no-store`；内存查询缓存按登录主体、环境与 Turn 隔离，离开/退出时清理。
- 列表不查追踪后端、不返回 span 内容。详情首请求只返回摘要和轻量树，选中节点才请求其正文（节点切换不发重复并发请求，取消无关请求）。配置后端超时、上游读取字节数和树/内容响应预算；读取被上限拒绝时返回不可用的原因，可投影但裁剪时返回截断标记，不把部分结果显示成完整内容。

## 数据库设计

复用 `project_conversation_turn` 与 Conversation 的所有权关联，首版不为 traceId 新增列或索引；二级页面按 Turn 主键定位。列表在数据库中先应用权限及筛选，再计数、分页。`TraceParent` 由 Agw 受理时生成，按现有固定 W3C 格式在数据库中过滤非空、格式与采样标记，并在 DTO 投影时用标准解析器校验；不在分页后靠丢弃未采样记录实现过滤。实现需验证 SQLite 和 Postgres 对 UTC 时间过滤及稳定排序的行为（尤其是 SQLite 的 `DateTimeOffset` 查询翻译），不沿用旧节点接口的全量读入内存降级。若压测表明需要列表索引，按实际执行计划另立迁移。

## 接口设计

路径和字段均为本方案新增，沿用现有 `ApiResult` 和分页约定；旧 `GET /api/traces` 契约保持不变。

| 接口 | 主要契约 |
| --- | --- |
| `GET /api/execution-traces` | 参数：`projectId`、`conversationId`、`targetType`、`agentflowId`、`fromUtc`、`toUtc`、`pageIndex`、`pageSize`。分页项：`turnId`、`traceId`、`projectId`、`conversationId`、`targetType`、`targetId`、可选 `targetName`、`status`、`startedAtUtc`、`finishedAtUtc?`。 |
| `GET /api/execution-traces/detail?turnId=<id>` | 返回列表项摘要、`traceDataState`、可选原因、树节点（`key`、`parentKey?`、`kind`、`label`、`status?`、`startedAtUtc?`、`durationMs?`）。工具或模型叶子带 `detailKey`，指向右侧可请求的 Step / 分组。 |
| `GET /api/execution-traces/node?turnId=<id>&detailKey=<key>` | 返回对应 Step 或分组的元信息、`modelResponses[]` 和 `toolCalls[]`。每条模型记录使用 `inputKey` 定位 Model input，并带 `input`（`source`、`systemInstructions`、`systemMessages`、`userMessages`）；各内容字段携带是否已记录/截断标识。每个条目的 `key` 对应左侧响应或工具条目。只允许在该 Turn 的服务端语义投影内解析 `detailKey`；节点失效时引导刷新树。 |

同一 Step 的内容接口和树由同一投影规则生成；实现可用短期服务端内存复用不含正文的投影，避免重复解析，但不能跳过授权，也不能在上游失败时把缓存误报为最新结果。

## 测试与验收

| 场景 | 验收结果 |
| --- | --- |
| 单 Turn，多节点与多 Segment，span 乱序到达 | 一条 trace 只占一行；开始和结束为 Turn 时间，刷新不会被最后到达的 span 改写。尚未终止时结束时间为 `—`。 |
| System Agent 的同一步有正文与两次同名工具调用 | 左树显示 Model input、Model response 和两次调用；点击叶子定位到正确内容，右侧分别显示实发 prompt、回复、工具参数及对应结果。 |
| 多次模型调用、多轮 user 消息、External Agent 未暴露 system prompt | System / User 分开展示，同角色消息保持顺序，输入和回复对应同一次调用。缺失、无对应角色和截断分别提示；provider 转发输入不标为完整模型请求。 |
| External Agent、审批后恢复、Agentflow 并行节点 | Step span 输出可显示；InProcess 同一步可合并；Distributed 同序号不合并；恢复工具和并行节点不会串步。 |
| 内容关闭、工具失败或 `no_result`、断链、无查询配置/后端超时 | 状态分别可辨；已有数据仍可查看；不显示伪造回复或结束时间。 |
| 跨项目访问与排序分页 | 不可枚举他人详情或正文；列表不查询追踪后端；相同开始时间下分页排序稳定，覆盖 SQLite 与 Postgres。 |
| Web / Desktop 列表与深链 | 能由 Trace ID 进入真实二级页面；刷新可恢复所选节点；返回保留列表筛选和分页；Desktop 静态构建支持该固定路由。 |
| 键盘与窄屏 | 能展开、选择、定位并返回，焦点可见；窄屏不挤压详情；按钮、链接和可点击树项均使用手型光标。 |

建议实施顺序：先交付 Turn 列表和公共路由，再接入追踪读取与 Step 投影，最后完成内容联动和异常状态。在部署启用前用实际追踪后端验证采样、导出延迟、查询连通性、租户配置与内容访问权限。
