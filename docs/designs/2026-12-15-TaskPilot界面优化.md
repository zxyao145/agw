# TaskPilot 界面优化

## 名词解释

| 名词 | 含义 |
| --- | --- |
| Rule（规则） | 监听哪些事件、交给哪个 Agent、在哪个 Project 执行、给什么指令 |
| Matter（事项） | 规则按事项键归类得到的一件持续跟进的事，例如一个 GitHub issue |
| Round（轮次） | 事项的一次执行 |
| Card（卡片） | 一轮结束时 Agent 提出的问题或通知 |
| Scheduled check（定时复查） | Agent 通过回执 `later` 预约的复查，代码中为 `Review` |
| PR delivery（PR 交付） | `kind=Delivery` 的规则，对打了交付标签的 PR 执行审查、检查、合并和上线核实 |

变更标签：【新增】当前代码没有；【修改】当前代码已有，本方案改变其行为或结构；【删除】当前代码已有，本方案移除。

## 背景

TaskPilot Desktop 界面（`src/extensions/taskpilot/desktop`）有以下问题，用户反馈“有点丑，看不懂怎么用”：

- 顶部 5 个标签页（Rules、Matters、Rounds、Reviews、PR delivery）并列，“Rounds”“Reviews”“PR delivery”实际上只显示“Matters”页中当前选中事项的数据，界面上看不出这层关系。
- 规则表单一次显示 23 项配置，其中条件、事项键、资料范围、重试策略、交付配置 5 项要手写 JSON；Agent 规则与 PR 交付规则共用同一张表单，不区分哪些字段对哪种规则有效。
- Server 校验失败只返回 `InvalidParam`，界面不说明哪个字段错了。
- 打开界面后看不出有哪些事项需要用户处理，界面上也没有说明 TaskPilot 的使用流程。
- 样式为 873 行自定义 CSS，没有使用 SDK 提供的共享组件与主题变量。
- 回执提问后，事项状态仍为 `Active`：`TaskPilotRoundTransitions.CompleteAsync` 查询数据库判断是否有未回答的问题，而同一回执新建的卡片还没有保存。
- 事项有卡片时 `matters/get` 返回 503：`TaskPilotJsonContext` 没有登记 `NotificationOption[]`，读取卡片选项时抛出 `NotSupportedException`。

后两项使界面无法显示“等待回答”，也无法加载和回答问题卡片。本方案改变 Desktop 界面与 SDK 的 `ui` 导出，并修复这两处 Server 代码；HTTP 接口与数据库不变，没有兼容性要求。

## 设计目标

### 功能目标

1. 两个一级页面：Matters 与 Rules；轮次、定时复查、PR 交付放进事项详情。
2. Matters 列表按“需要处理 / 进行中 / 已暂停 / 空闲”分组，用一句话说明每个事项的状态和下一步操作。
3. 事项详情：标题栏操作、状态说明、Questions / Rounds / Scheduled checks / PR delivery 标签页；轮次在列表中展开查看详情。
4. 规则编辑器：按步骤分节并说明每节作用；按规则类型只显示有效字段；结构化输入代替重试策略、交付配置、资料范围的 JSON；保存前在字段旁显示校验错误。
5. “How it works” 使用说明：没有规则时作为空状态显示，其他时候从标题栏打开。
6. 使用 `@agw/extension-sdk/ui` 的共享组件、Tailwind 与语义色变量，遵守仓库 UI 规则（紧凑密度、中性色、`lucide-react` 图标、`tabular-nums`）。
7. 回执提问后事项进入 `WaitingHuman`；有卡片的事项可以通过 `matters/get` 读取。

### 技术目标

- 表单状态与请求之间的转换、表单校验、事项状态判断为纯函数，有单元测试。
- 用真实 Standalone Host（安装并启用 TaskPilot Server extension）加真实构建的 Desktop 视图在 Chromium 中验收。

## 总体设计

```mermaid
flowchart LR
    App["TaskPilotApp（标题栏 + 数据加载）"] --> Matters["MattersView"]
    App --> Rules["RulesView"]
    App --> Guide["HowItWorks"]
    Matters --> List["事项分组列表"]
    Matters --> Detail["MatterDetail"]
    Detail --> Questions["Questions"]
    Detail --> Rounds["Rounds（展开 RoundDetails）"]
    Detail --> Checks["Scheduled checks"]
    Detail --> Delivery["PR delivery"]
    Rules --> RuleList["规则列表"]
    Rules --> Editor["RuleEditor"]
    Editor --> Model["rule-form-model.ts（转换与校验）"]
    List --> Status["matter-status.ts（状态判断）"]
```

### 变更清单

| 层 | 文件 | 变更 |
| --- | --- | --- |
| SDK | `src/clients/packages/extension-sdk/src/ui.tsx` | 【修改】增加导出 `Badge`、`Switch`、`Tabs`、`TabsList`、`TabsTrigger`、`TabsContent`、`RadioGroup`、`RadioGroupItem` |
| SDK | `src/clients/packages/extension-sdk/src/ui.css` | 【修改】`@source` 增加 badge、radio-group、switch、tabs、textarea |
| TaskPilot | `package.json` | 【修改】增加 `tailwindcss`、`@tailwindcss/postcss`、`lucide-react`；增加 `test` 脚本 |
| TaskPilot | `desktop/postcss.config.mjs` | 【新增】 |
| TaskPilot | `desktop/styles.css` | 【新增】Tailwind 入口与少量组件样式 |
| TaskPilot | `desktop/taskpilot.css` | 【删除】 |
| TaskPilot | `desktop/main.tsx` | 【修改】引入 `styles.css` |
| TaskPilot | `desktop/taskpilot-app.tsx` | 【修改】只保留标题栏、页面切换、数据加载与操作 |
| TaskPilot | `desktop/matters-view.tsx` | 【新增】事项分组列表 |
| TaskPilot | `desktop/matter-detail.tsx` | 【新增】事项详情与四个标签页 |
| TaskPilot | `desktop/rules-view.tsx` | 【新增】规则列表 |
| TaskPilot | `desktop/rule-editor.tsx` | 【新增】规则编辑器 |
| TaskPilot | `desktop/components.tsx` | 【新增】状态点、空状态、字段、JSON 折叠、使用说明 |
| TaskPilot | `desktop/labels.ts` | 【新增】枚举文字与说明 |
| TaskPilot | `desktop/matter-status.ts` + 测试 | 【新增】事项状态判断与分组 |
| TaskPilot | `desktop/rule-form-model.ts` + 测试 | 【新增】表单状态、默认值、转换与校验 |
| TaskPilot | `desktop/server-api.ts`、`desktop/types.ts` | 不变 |
| TaskPilot Server | `server/TaskPilotRoundTransitions.cs` | 【修改】`CompleteAsync` 判断未回答问题时包含尚未保存的卡片 |
| TaskPilot Server | `server/TaskPilotReceipt.cs` | 【修改】`TaskPilotJsonContext` 登记 `NotificationOption[]` |
| 测试 | `tests/Agw.Extensions.TaskPilot.Tests/TaskPilotRuntimeBehaviorTests.cs` | 【修改】增加提问回执的回归测试 |
| 数据库、HTTP 接口 | — | 不变 |

## 详细设计

### 【修改】1. 页面结构

标题栏（`h-11`，`border-b`）：TaskPilot 名称、当前 Server 名称、`Tabs`（Matters、Rules）、How it works 按钮、刷新按钮。

- Matters 标签显示“需要处理”的事项数量，Rules 标签显示未删除的规则数量。
- 打开界面时进入 Matters。没有规则时，Matters 与 Rules 的空状态都显示使用说明和“Create a rule”按钮。
- 操作成功只通过 `extension.ui.notify` 提示；失败同时在标题栏下方显示可关闭的错误条。
- 列表与详情使用 `md:grid-cols-[18rem_minmax(0,1fr)]`，窄视图上下排列。

【删除】顶层的 Rounds、Reviews、PR delivery 标签页。

### 【新增】2. 使用说明（How it works）

四个步骤：

1. Event source：在 Desktop 左侧 Events 视图添加事件来源（Webhook、HTTP 轮询等），复制来源 ID。
2. Rule：在这里新建规则，说明监听哪些事件、交给哪个 Agent、在哪个 Project 执行、给什么指令。
3. Matter：每个事件按事项键归到一个事项，同一事项的事件一轮一轮依次处理。
4. Round：每轮运行一次 Agent；Agent 需要决定时会在这里提问，回答后自动开始下一轮。

另有一行说明 PR 交付规则：审查、等待检查、合并并核实打了 `deliver` 标签的 PR。

### 【新增】3. 事项状态判断（`matter-status.ts`）

`matterStatus(matter)` 返回分组、色调、短标签和一句说明，按顺序判断：

| 条件 | 分组 | 标签 | 说明 |
| --- | --- | --- | --- |
| `state = Stopped` | attention | Stopped | 连续 N 轮失败后停止，点 Resume 重新尝试 |
| `state = WaitingHuman` | attention | Waiting for you | Agent 提出了问题，回答后开始下一轮 |
| `state = Paused` | paused | Paused | 新事件进入队列，恢复后执行 |
| `consecutiveFailures > 0` | attention | Failing | 已连续失败 N 轮，TaskPilot 自动重试 |
| `activeRoundId != null` | working | Running | 正在运行一轮 |
| `queuedRounds > 0` | working | Queued | N 轮等待运行 |
| 其他 | idle | Idle | 当前没有工作，新事件会开始新的一轮 |

`groupMatters(matters)` 按 attention、working、paused、idle 的顺序分组，组内保持 Server 返回的顺序（更新时间倒序）。

### 【修改】4. 事项列表与详情（`matters-view.tsx`）

列表：顶部按规则筛选（`Select`）；每组一个小标题和数量；每行显示状态点、标题、状态标签与规则名称。

详情标题栏：

- 标题、状态 `Badge`、规则名称、事项键（等宽字体）。
- 操作：Run now、Pause / Resume、Cancel round（有运行中的轮次时显示，需确认）、Open link（`matter.link` 存在时用 `ui.openExternal` 打开）。
- 状态说明：`matterStatus` 的说明文字，放在 `bg-muted/50` 的一行提示中。

标签页（默认：有未回答问题时为 Questions；PR 交付规则的事项为 PR delivery；其他为 Rounds）：

- **Questions**：未结束的卡片在前。问题卡片显示选项（`RadioGroup`，推荐项带 Recommended 标记）、可选的文字回答（`Textarea`）与 Submit answer 按钮；通知卡片只显示内容。已结束的卡片放在 Earlier 小节，显示状态、回答内容（`answer` 中的 `text` 与 `option`，其他内容放在 JSON 折叠中）与结束原因。
- **Rounds**：每行显示状态、触发原因、结论或错误摘要、开始时间、用量（`tabular-nums`）。点击一行展开详情（同一时间只展开一行）：结论与结果类型、错误、输入事件（事件与 payload 的 JSON 放在折叠中）、执行尝试表格、回执 JSON。
- **Scheduled checks**：表格列出说明、到期时间、状态，未取消的可以 Cancel（需确认）。空状态说明这些复查由 Agent 在回执中预约。
- **PR delivery**：只对 PR 交付规则的事项或已有交付记录的事项显示。每条记录显示仓库与 PR 编号、模式、阶段进度条、提交 SHA 与最近错误。

阶段进度按主流程 Preflight → ReadConfig → Sync → Snapshot → Review → CheckWait → PreMergeVerify → Merge → ShipWait → HealthVerify → Finalize → Done 显示；`ReviewOnlyDone` 与 `FindingsReported` 显示到 Review 为止，`Failed` 不标进度并显示错误。

### 【修改】5. 规则列表与编辑器（`rules-view.tsx`）

列表：New rule 按钮；每行显示类型图标（Agent：`Bot`，PR 交付：`GitPullRequest`）、名称、状态（Active、Paused、Off、Deleted）和订阅问题（同步中、错误）。已删除的规则放在最后，颜色变淡。

编辑器顶部固定一行：规则名称、状态、Pause / Resume、Delete、Save；订阅错误显示在这一行下方。新规则显示 Cancel。已删除的规则只读。

分节（每节一个标题和一句说明）：

1. **Basics**：名称、启用开关（`Switch`）、规则类型（`RadioGroup`：Agent follow-up / PR delivery，各带一句说明）。
2. **Trigger**：事件来源 ID（逗号分隔，留空表示接受任何来源的匹配事件）、事件类型（每行一个，支持 `github.issue.*` 这类前缀通配；Agent 规则必填）。
3. **Matter grouping**：事项键 JSONLogic（留空使用事件 subject），给出示例。
4. **Agent**（PR 交付规则为 **Reviewer**）：目标类型、目标、Project；Agent 规则另有权限模式与 Ask first（每行一个工具名）。目标必须支持无工具运行，字段说明中写明。
5. **Instructions**：指令（`Textarea`）与 Skill。
6. **Repository**（只有 PR 交付规则）：GitHub Connection ID、仓库 `owner/name`、检查间隔秒数（10–86400，默认 60），说明 TaskPilot 从目标分支读取 `.agw/delivery.json`。
7. **Notifications**：通知时机（Never / Only when something needs you / After every round）、渠道（逗号分隔，`desktop` 为 Desktop 通知）。
8. **Advanced**（默认折叠）：条件 JSONLogic；资料范围（Agent 规则：大小上限，以及每个不含通配的事件类型一个 JSONPath 列表，说明没有路径时 Agent 收不到该类事件的 data 字段）；会话策略；并发分组与上限；允许发布的事件类型（Agent 规则）；失败重试（间隔分钟列表、最大间隔、通知阈值、停止阈值）。

PR 交付规则不使用 Ask first、权限模式、资料范围、允许发布的事件类型，界面隐藏这些字段；请求中 `askFirst`、`emitTypes` 为空，`dataScope` 为默认值（没有路径，上限 16000 字节），`permissionMode` 保持表单值。PR 交付规则的审查 Agent 必填：审查阶段用规则的执行目标提交执行。

### 【新增】6. 表单模型（`rule-form-model.ts`）

- `EMPTY_RULE_FORM`、`formFromRule(details)`、`requestFromRuleForm(form, details)`：`retry`、`delivery`（`connectionId`、`repository`、`checkIntervalSeconds`）、`dataScope` 由结构化字段生成。
- `validateRuleForm(form)` 返回字段到错误文字的映射，规则与 Server `ValidateRule`、`TaskPilotDeliveryRuleConfig.Parse` 一致：名称、Project、执行目标必填；Agent 规则必须有事件类型；事件类型的通配只能是结尾的 `.*`；来源 ID 与 Connection ID 为 GUID；条件与事项键是合法 JSON；并发 1–64；资料大小 1–1000000；JSONPath 以 `$` 开头；允许发布的事件类型以 `taskpilot.` 开头、不含 `*`、不是 `taskpilot.review.due`、`taskpilot.round.retry`、`taskpilot.delivery.tick`；重试间隔为正整数列表，最大间隔 1–60，通知阈值 ≥ 1，停止阈值 ≥ 通知阈值；仓库为 `owner/name`；检查间隔 10–86400。
- 保存时有错误则不提交，字段下方显示错误，顶部显示错误数量。

### 【修改】7. Server：提问后的事项状态与卡片读取

`TaskPilotRoundTransitions.CompleteAsync`：本轮回执新建或结束的卡片还在 `DbContext` 中没有保存。判断是否有未回答的问题时，先用 `Cards.Local` 中本事项的卡片按内存状态判断，再查询数据库中其余（未被跟踪的）卡片。同一回执新建的问题使事项进入 `WaitingHuman`；同一回执 `resolve` 的问题按内存中的 `Resolved` 状态判断。

`TaskPilotJsonContext` 增加 `[JsonSerializable(typeof(NotificationOption[]), TypeInfoPropertyName = "NotificationChannelOptionArray")]`，`matters/get` 读取卡片选项时使用。

### 【修改】8. 样式

- 使用 `@agw/extension-sdk/ui` 的 `Button`、`Input`、`Label`、`Select`、`Textarea`、`Badge`、`Switch`、`Tabs`、`RadioGroup`。
- 只用语义色变量；状态色只用于状态点与错误文字（`destructive`、`amber`、`emerald`）；主色只用于 Save、Create rule、Submit answer。
- 间距：页面 `px-4 py-3`，分节 `gap-4`，字段 `gap-2`；表格行 `px-3 py-1.5`；数字与时间使用 `tabular-nums`。

## 测试计划

- 单元测试（`tsx --test`）：`rule-form-model.test.ts`（默认值往返、结构化字段生成请求、PR 交付配置读写、各项校验错误）；`matter-status.test.ts`（每种状态的分组与说明、分组顺序）。
- Server 回归测试 `ExecutionCompletion_ReceiptAsksQuestion_MatterWaitsAndMatterEndpointReturnsTheCard`：带 `ask` 的完成事件使事项进入 `WaitingHuman`，`matters-get` 返回 200 并带卡片选项。
- `typecheck`、`lint`、`format:check`、`test:boundaries`、`pnpm --filter @agw/extension-taskpilot build`、Desktop 内置扩展打包校验。
- Chromium 验收：Standalone Host（SQLite、隔离数据目录，`Extensions:Directory` 指向构建产物）启用 TaskPilot，页面加载真实的 `TaskPilotApp`，SDK 宿主端按 Desktop broker 的规则把 `server.request` 与 `context` 请求转发到 Host，Agent 使用本机 Ollama 的 `qwen3:1.7b`。验证：空状态说明、创建 Agent 规则与 PR 交付规则、字段校验提示、订阅连接状态、通过 Webhook 来源发布事件后事项出现在列表、轮次展开、Agent 提问后事项显示 Waiting for you 并在 Questions 中回答、事项与规则的暂停和恢复、删除规则前确认、700px、900px 与 1400px 宽度下没有横向溢出和被截断的按钮。
