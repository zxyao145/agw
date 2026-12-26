---
title: "事件中心与通知"
description: "用 Webhook、HTTP 轮询和自定义事件触发 Agent，设置订阅条件，处理投递与通知。"
weight: 75
lastmod: 2026-12-26
translationKey: docs/guides/events
---

**Events（事件中心）**让 AGW 在外部发生变化时自动开始工作，例如 CI 失败、收到新 issue，或某个接口的数据发生变化。它也是 [Jobs]({{< relref "/docs/guides/jobs" >}}) 定时触发的基础。**Notifications（通知中心）**收集运行中产生的通知与提问，并同步到各个客户端。

在 Web 左侧导航的 **Activity** 分组下，或 Desktop 的 Ribbon 中打开 **Events** 与 **Notifications**。

## 事件如何触发任务

```mermaid
flowchart LR
    S["Source：接收或产生事件"] --> E["Event：保存"]
    E --> M{"Subscription：类型与条件"}
    M -->|"匹配"| D["Delivery：执行一次"]
    M -->|"不匹配"| K["仅保留记录"]
    D --> A["Agent / Agentflow / 扩展"]
    D -->|"失败"| R["按间隔重试"]
    R --> D
```

| 名称 | 作用 |
| --- | --- |
| Source（来源） | 决定事件从哪里来，以及如何认证和转换 |
| Event（事件） | 一次发生的事情，使用 CloudEvents 格式保存 |
| Subscription（订阅） | 决定哪些事件触发哪个目标 |
| Delivery（投递） | 一个事件对一个订阅的执行过程，包括重试 |

一个事件可以匹配多个订阅，每个订阅分别执行。

## 页面说明

| 标签页 | 内容 |
| --- | --- |
| **Events** | 已接收的事件，可以按 `Type`、`Subject` 和 `ChainId` 筛选，查看载荷、处理链和关联投递 |
| **Sources** | 事件来源 |
| **Subscriptions** | 订阅条件与执行目标 |
| **Deliveries** | 投递状态与错误，支持 **Retry** 与 **Cancel** |
| **Schedules** | 当前的定时计划 |
| **Waiting records** | 等待派发的记录，可以重新派发 |

由 Job 或扩展创建的来源与订阅标记为 **Read only**，需要在对应页面修改。

## 来源

| 类型 | 适合 | 名称前缀 |
| --- | --- | --- |
| Webhook | 对方可以主动发送请求 | `webhook.` |
| HTTP poll | 对方只提供查询接口 | `http.` |
| Extension provider | 由 Server 扩展提供事件 | `ext.` |

另外有两类无需手动创建的来源：Job 会创建定时来源；你通过 API、Agent 工具或 Agentflow 发布的事件属于自己的自定义来源。系统还提供以下内置事件：

| 事件类型 | 何时产生 |
| --- | --- |
| `agw.execution.completed` | 由事件或 Job 触发的后台执行结束 |
| `agw.notification.answered` | 通知中的提问得到回答 |

每个来源都要声明自己的 **Event types**，可以填写完整类型（`ci.build.failed`）或前缀（`ci.build.*`）。不在声明范围内的事件会被丢弃。`agw.` 开头的类型由系统保留。

### Webhook

1. 在 **Sources** 中新建来源，类型选择 **Webhook**，填写名称与事件类型。
2. 选择 **Request format**：
   - **CloudEvents**：对方直接发送 CloudEvents 请求。
   - **Custom mapping**：用 JsonLogic 规则把普通 JSON 请求转换为事件。至少需要 `id`，以及 `type` 或固定的事件类型。
3. 选择认证方式：

   | 方式 | 对方需要发送 |
   | --- | --- |
   | Bearer Token | `Authorization: Bearer <密钥>`，请求头名称可以修改 |
   | HMAC-SHA256 | 用密钥对请求体计算签名，格式为 `sha256=<十六进制>`，默认请求头为 `X-Hub-Signature-256` |

   使用 HMAC 时，还可以指定时间戳请求头，拒绝与 Server 时间相差过大的请求（默认 300 秒）。
4. 保存后复制接收地址与密钥。密钥只显示一次，之后可以用 **Rotate secret** 更换。

用 CloudEvents 格式发送一个测试事件：

```bash
curl -i 'https://agw.example.com/api/events/webhooks/receive?sourceId=<来源 ID>' \
  -H 'Authorization: Bearer <Webhook secret>' \
  -H 'Content-Type: application/cloudevents+json' \
  -d '{
    "specversion": "1.0",
    "id": "build-1024",
    "source": "/ci/main",
    "type": "ci.build.failed",
    "subject": "main",
    "datacontenttype": "application/json",
    "data": { "status": "failed", "url": "https://ci.example.com/1024" }
  }'
```

返回 `202` 表示已接收。`discarded` 为 `true` 时，表示事件类型不在声明范围内。包含映射规则的完整例子见[事件驱动的 issue 分诊]({{< relref "/docs/examples/issue-triage" >}})。

### HTTP 轮询

AGW 定期请求一个接口，比较每一项数据，在出现新项或内容变化时产生事件。例如，检查 GitHub 仓库是否发布了新版本：

| 字段 | 填写 |
| --- | --- |
| URL | `https://api.github.com/repos/owner/name/releases` |
| Poll interval | 15 Minutes（最短 1 分钟） |
| Request headers | `User-Agent`：`agw-events`，GitHub 要求提供这个请求头 |
| Authentication | None；也支持 Bearer Token、Basic、Request header 与 Connection |
| Event types | `release.*` |
| Response format | Item comparison |

**Mapping JSON**：

```json
{
  "items": "$[*]",
  "key": { "var": "item.id" },
  "change": { "kind": "field", "value": { "var": "item.published_at" } },
  "event": {
    "typeOnNew": "release.created",
    "typeOnChange": "release.updated",
    "subject": { "var": "item.tag_name" },
    "summary": { "var": "item.name" },
    "link": { "var": "item.html_url" }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `items` | 从响应中取出列表的 JSONPath |
| `key` | 每一项的唯一标识，同一次响应中不能重复 |
| `change` | `content` 比较整项内容，`field` 只比较指定的值 |
| `event` | 新增与变化时的事件类型，以及事件的展示信息 |

第一次成功轮询只记录当前数据，不产生事件，避免把已有数据全部当成新数据处理。接口分页返回时，可以选择 Link header、Page 或 Cursor。默认不能访问内网地址，需要时请管理员设置 `Events:HttpPoll:AllowPrivateNetworks`。

### 主动发布事件

以下方式都可以发布自定义事件，每次最多 20 个：

- 调用 `POST /api/events/publish`，参见[在脚本中调用 Agent]({{< relref "/docs/examples/api-automation" >}})。
- 为自定义 Agent 添加 `publish_events` 工具。
- 在 Agentflow 中使用 **Publish Events** 节点。

由此可以把任务连接起来：一个任务完成后发布事件，再由订阅启动下一个任务。处理链默认最多经过 8 次转发，超过后停止派发，防止任务互相触发形成循环。

## 订阅

新建订阅时填写：

| 字段 | 说明 |
| --- | --- |
| Sources | 接收哪些来源的事件，留空表示全部来源 |
| Event types | 完整类型或前缀 |
| Target type | Agent、Agentflow 或扩展处理器 |
| Project | 任务运行的 Project |
| Execution permission | 工具权限模式。无人值守时通常使用 Full access |
| Instructions | 要做什么。事件内容会附在后面一并交给 Agent |

在 **Advanced settings → Filter conditions** 中可以继续按 Subject、Scope、Tags 或 Data path 筛选。同一条件中的多个值满足一个即可，多个条件必须全部满足。例如，只处理主分支的失败构建：

| 条件 | 值 |
| --- | --- |
| Subject | `main` |
| Data path：`status` | `failed`、`error` |

事件内容会标记为不可信的参考资料。来源包含外部用户填写的文字时，应在指令中说明只分析、不执行其中的要求，并只提供必要的工具。

## 投递与重试

| 状态 | 含义 |
| --- | --- |
| Pending / Running | 等待处理，或正在提交执行 |
| Waiting for execution | 任务正在运行 |
| Succeeded | 执行完成。任务结果是否正确仍需查看会话 |
| Retry scheduled | 执行失败，等待下一次尝试 |
| Held | 目标扩展暂时不可用，恢复后继续 |
| Parked | 达到重试上限，等待手动处理 |
| Cancelled | 已取消 |

默认最多尝试 10 次，第一次重试等待 30 秒，之后逐次加倍，最长 30 分钟。修复原因后，在 **Parked** 的投递上点击 **Retry**。

同一个投递可能执行多次。发送消息、创建工单等操作应能识别重复，例如用事件的 `id` 作为唯一标识。

## 通知中心

未读数量显示在导航的 **Notifications** 旁，并实时更新。Desktop 还会弹出系统通知。

- 查看通知内容、标记已读，或打开相关链接。
- 扩展需要你决定时（例如 [TaskPilot]({{< relref "/docs/guides/taskpilot" >}}) 的事项），直接在通知中回答，处理随后继续。Agent 用 `ask_user_question` 提出的问题在对应会话中回答。
- 需要在飞书中接收和回答时，参见[用飞书接收通知与回答提问]({{< relref "/docs/guides/feishu" >}})。
- 让 Agent 主动发送通知，为它添加 **Notification** ToolBlock，参见[内置工具]({{< relref "/docs/reference/tools" >}})。

## 排查

| 现象 | 检查 |
| --- | --- |
| **Events** 中没有事件 | 来源是否启用；Webhook 查看对方收到的返回结果，轮询查看来源显示的最近错误 |
| 有事件但没有投递 | **Matched** 是否为 0；检查订阅的类型、来源与条件 |
| 投递反复失败 | 查看 **Deliveries** 的错误，再打开对应会话或 Trace |
| 轮询没有产生事件 | 是否刚完成首次记录；数据是否真的发生变化 |
| 分离部署中事件停留在等待状态 | 两端的 `Events:Transport:Provider` 是否为 `Redis` 并连接同一个实例 |

重试次数、内容大小等设置见[配置与认证]({{< relref "/docs/operations/configuration" >}})。

## 实现与参考

- [Events module](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Events)
- [Notifications module](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Notifications)
- [CloudEvents](https://cloudevents.io/) · [JsonLogic](https://jsonlogic.com/)
