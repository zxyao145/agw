---
title: "TaskPilot：持续跟进事项"
description: "把事件归入事项，由 Agent 分回合处理，必要时询问你；也可以跟进 Pull Request 直到上线。"
weight: 106
lastmod: 2026-12-26
translationKey: docs/guides/taskpilot
---

普通的事件订阅对每个事件单独执行一次任务。TaskPilot 扩展则把相关事件归入同一个**事项**，依次处理，并记住之前的进展。例如，同一个 issue 的创建、评论和关闭属于一个事项，Agent 每次处理时都能接着上一次继续。

| 名称 | 含义 |
| --- | --- |
| 规则（Rule） | 决定哪些事件触发工作、由谁处理、如何分组 |
| 事项（Matter） | 需要持续跟进的一件事，由相关事件组成 |
| 回合（Round） | 对事项的一次处理。同一事项同时只有一个回合在执行 |

## 前提

1. 管理员已安装并启用 TaskPilot Server 扩展，参见 [Server 扩展与 ACP 主机配置]({{< relref "/docs/operations/extensions" >}})。
2. 在 Desktop 的 **Settings → Extensions** 中核对权限并启用 TaskPilot，再从 Ribbon 打开它的主视图。
3. 在 **Events → Sources** 中有可用的事件来源，参见[事件中心与通知]({{< relref "/docs/guides/events" >}})。

## 选择规则类型

| 类型 | 用途 |
| --- | --- |
| **Agent follow-up** | 由 Agent 或 Agentflow 处理事件，例如分诊 issue、跟进告警 |
| **PR delivery** | 跟进带有指定标签的 GitHub Pull Request：审查、等待检查、合并并验证上线结果 |

## 用 Agent 跟进事项

以分诊 GitHub issue 为例，先按[事件驱动的 issue 分诊]({{< relref "/docs/examples/issue-triage" >}})准备 Webhook 来源，再创建规则：

1. **Basics**：填写名称，类型选择 **Agent follow-up**。
2. **Trigger**：选择事件来源，**Event types** 填写 `github.issue.*`。
3. **Matter grouping**：**Matter key** 决定哪些事件属于同一个事项。留空时使用事件的主题（`subject`），本例中就是 issue 地址；也可以填写 JSONLogic 表达式，例如 `{"var":"data.issue.number"}`。
4. **Agent**：选择负责处理的 Agent、Project 和工具权限。
5. **Instructions**：写明要做什么、何时询问你，例如“复现问题并给出标签建议；关闭 issue 前先问我”。
6. **Notifications**：选择何时通知，例如只在需要你处理时通知。

高级设置中可以控制传给 Agent 的事件字段、每个事项是否延续同一个会话、同时处理的事项数量，以及失败后的重试与停止条件。

保存并启用后，在 **Matters** 中查看事项。需要你回答的事项会排在前面，直接在事项详情或[通知中心]({{< relref "/docs/guides/events" >}})中作答，下一回合会带上你的回答继续。你也可以手动运行一次、暂停、恢复，或取消正在执行的回合。

一个回合结束时，Agent 可以提出问题、发出通知、安排稍后再检查的时间，或发布 `taskpilot.*` 事件来触发其他订阅。

## 跟进 Pull Request 直到上线

**PR delivery** 规则需要一个 GitHub Connection（参见[配置 Integrations]({{< relref "/docs/guides/integrations" >}})）和仓库名称 `owner/name`，并在仓库的目标分支中提交配置文件 `.agw/delivery.json`：

```json
{
  "repo": "owner/name",
  "branch": "main",
  "review": { "status": "agw/review" },
  "check": { "workflow": "ci.yml", "job": "test" },
  "ship": { "workflow": "release.yml" },
  "health": { "url": "https://app.example.com/version", "version": "$.commit" },
  "internal": ["docs/**"]
}
```

| 字段 | 用途 |
| --- | --- |
| `repo` / `branch` | 必须与规则中的仓库和 Pull Request 的目标分支一致 |
| `review.status` | 审查结果写入的 GitHub commit status 名称 |
| `check` | 合并前需要通过的工作流与 job |
| `ship` | 合并后负责发布的工作流 |
| `health` | 用于确认线上版本的 HTTPS 地址，`version` 是从 JSON 响应中读取线上提交 SHA 的 JSONPath |
| `internal` | 可选。只影响内部内容的文件路径模式；线上版本缺少的改动全部匹配时，也视为已经上线 |

给 Pull Request 添加标签来开始：

- `deliver`：完整流程，包括合并、等待发布与验证。
- `deliver-review`：只审查，不合并。

```mermaid
flowchart LR
    A["检查 PR 与配置"] --> B["同步目标分支"]
    B --> C["Agent 审查"]
    C -->|"发现问题"| D["写入失败状态并停止"]
    C -->|"通过"| E["等待检查"]
    E --> F["合并"]
    F --> G["等待发布"]
    G --> H["验证线上版本"]
```

有新的提交时，流程会从检查 Pull Request 重新开始，审查结果只对被审查的提交有效。草稿或已关闭的 Pull Request 不会处理。开始处理时，扩展会关闭该 Pull Request 的 GitHub auto-merge，由 TaskPilot 决定合并时间。

这类规则会实际合并代码。先用 `deliver-review` 验证审查质量，再使用完整流程，并在 GitHub 中保留必要的分支保护规则。

## 排查

| 现象 | 检查 |
| --- | --- |
| 有事件但没有事项 | 规则是否启用、事件类型与来源是否匹配，查看 **Events → Deliveries** |
| 不同事情进入同一事项 | 事件的主题或 Matter key 的结果是否过于宽泛 |
| 回合反复失败 | 在事项详情中展开该回合，查看尝试记录与错误 |
| 事项显示 Stopped | 连续失败达到上限，修复原因后选择恢复 |
| PR 一直等待 | `check`、`ship` 中的工作流和 job 名称是否与仓库一致 |

## 实现与参考

- [TaskPilot extension](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/README.md)
- [Delivery configuration](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/server/TaskPilotDeliveryConfig.cs)
