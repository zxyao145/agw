---
title: "用量与执行追踪"
description: "在 Dashboard 查看 Token 用量，在 Trace 中逐步检查模型输入、工具调用和失败原因。"
weight: 78
lastmod: 2026-12-26
translationKey: docs/guides/observability
---

任务结果不符合预期时，仅看最后的回复往往不够。执行追踪记录了一个回合经过的每个步骤：模型收到了什么、回复了什么、调用了哪些工具、参数和返回值是什么、每一步用了多久。用它可以判断问题出在指令、上下文、工具还是外部服务。

AGW 默认把追踪数据保存在自己的数据库中，无需额外部署监控系统。每个用户只能看到自己的用量与追踪。

## 查看 Token 用量

在 Web 导航的 **Overview → Dashboard** 中查看，Desktop 在 **Settings → Overview** 中查看：

| 指标 | 含义 |
| --- | --- |
| Total Input Token | 已记录执行的输入 Token 合计 |
| Total Output Token | 已记录执行的输出 Token 合计 |
| Total Token | 两者合计 |

指标每 10 秒刷新一次。下方的 **Execution traces** 列出最近的执行，点击 **View all** 进入完整列表。

用量来自模型服务或外部 Agent 返回的数据，用于了解消耗趋势；实际费用以服务商账单为准。

## 查找一次执行

1. 打开 **Overview → Trace**。
2. 按需要填写筛选条件，点击 **Search**；点击 **Reset** 清除条件。

| 筛选条件 | 说明 |
| --- | --- |
| Project | 只看某个 Project 的执行 |
| Conversation ID | 会话的 ID，可以在 Chat 的 **Conversation Settings** 中查看 |
| Target type | `Agent` 或 `Agentflow`；选择 `Agentflow` 后还可以填写 Agentflow ID |
| From / To | 开始时间范围，按本机时区填写 |

列表中的每一行对应一个回合，显示 Trace ID、执行目标、状态、开始与结束时间和用时。点击 Trace ID 打开详情。

## 阅读执行详情

详情页左侧的 **Steps** 是执行步骤树，右侧显示所选步骤的内容。Agentflow 的步骤树会列出各个节点，便于定位是哪一个节点失败或耗时过长。

选中一个步骤后，可以看到：

- **Model input**：发送给模型的内容，分为 **System prompt**（包含 **Instructions** 和 **System messages**）和 **User prompt**。显示 “Input forwarded to provider” 时，表示这是转交给外部引擎的输入。
- **Model response**：模型在这一步的回复。
- 工具调用：工具名称、用时、状态、**Arguments**（参数）和 **Response**（返回值），失败时还会显示错误码与错误说明。

内容可以在 **Text** 与 **JSON** 两种格式之间切换。**Copy trace ID** 用于复制 Trace ID，便于在 Server 日志或外部监控系统中查找同一次执行。

## 从现象定位原因

| 现象 | 在追踪中检查 |
| --- | --- |
| 回复忽略了要求 | **System prompt** 中是否包含预期的指令、Skill 说明和记忆 |
| 没有读取资料 | 步骤中是否出现文件工具；没有出现时检查工具绑定 |
| 工具反复失败 | 该工具的 **Arguments** 与错误说明，确认路径、参数和凭据 |
| 执行很慢 | 比较各步骤用时，区分模型响应慢与工具执行慢 |
| 切换 Agent 后缺少背景 | **User prompt** 中是否包含交接的讨论内容 |
| Agentflow 走错分支 | 上游节点的回复内容，对照连线条件 |

## 追踪数据不完整时

详情页顶部会显示提示：

| 提示 | 含义与处理 |
| --- | --- |
| Trace data is partial. | 只取得一部分数据，常见原因是步骤过多或内容超过上限。需要完整内容时，请管理员调整 `Traces:MaxTreeNodes` 或 `Traces:MaxContentBytes` |
| Trace data is not available yet or may have expired. | 执行刚结束时稍后刷新；使用外部后端时，数据可能已超过保留期限 |
| Trace query is not configured for this Server. | Server 选择了外部追踪后端，但没有配置查询地址 |
| Trace data could not be queried. | 追踪后端超时、返回错误或响应过大，检查该后端与网络 |

Token、密码等敏感值如果出现在提示词或工具参数中，也会进入追踪内容。避免把凭据写进对话；数据库中的追踪内容会加密保存，发送到外部监控系统时按该系统的规则保存。

管理员可以改用 Tempo 或 Jaeger 保存追踪，配置方法见[监控与链路追踪]({{< relref "/docs/operations/monitoring" >}})。

## 实现与参考

- [Trace UI](https://github.com/zxyao145/agw/tree/main/src/clients/packages/observability/src/ui-web/pages/traces)
- [Execution trace API](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Projects/Controllers/ExecutionTracesController.cs)
- [Execution tracing](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents.Execution/README.md)
