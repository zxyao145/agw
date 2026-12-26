---
title: "每周项目周报"
description: "让自定义 Agent 读取项目记录并生成周报，先手动验证，再设为定时任务。"
weight: 20
lastmod: 2026-12-26
translationKey: docs/examples/weekly-report
---

这个示例每周一上午读取项目目录中的进展记录，生成一份 Markdown 周报。它适合作为第一个定时任务：输入输出都是文件，结果容易检查。

## 准备资料

假设 Project 的主工作目录是 `/work/demo`，团队把每天的进展记录在 `notes/` 中：

```text
/work/demo/
├── notes/
│   ├── 2026-12-21.md
│   └── 2026-12-22.md
└── reports/
```

在 AGW 中创建 Project，**Primary directory** 填写这个目录。使用 Docker 时填写容器内的路径。

## 创建 Agent

1. 在 **Agents → Create** 中新建自定义 Agent，**Display Name** 填写“周报助手”，选择可用的 **Model Provider**。
2. **Instructions** 填写：

   ```text
   你负责整理项目周报。

   1. 列出 notes/ 目录，只读取文件名日期在最近 7 天内的记录。
   2. 汇总为三个部分：已完成、未解决的问题、下周建议。
   3. 每一条都注明来源文件名。
   4. 写入 reports/<当天日期>.md，日期格式为 YYYY-MM-DD；文件已存在时覆盖。
   5. 最近 7 天没有记录时，不创建文件，直接说明没有找到记录。

   只使用记录中的事实，不要推测进度。
   ```

3. 在 **Tools** 中选择 **File Access**，它同时包含读取和写入工具。保存。

## 手动验证

1. 在 Chat 中选择该 Project 与“周报助手”，发送“今天是 2026-12-28，生成本周周报”。
2. 出现写入文件的审批时，核对路径位于 `reports/`。
3. 在 **Files** 中打开生成的文件，抽查几条内容能否在来源文件中找到。
4. 再发送一次相同的要求，确认会覆盖同一个文件，没有生成重复内容。

重复执行必须安全：Job 失败后会自动重试，同一任务可能运行多次。

## 设为定时任务

打开 **Jobs** 新建任务：

| 字段 | 填写 |
| --- | --- |
| Project | 上面的 Project |
| 执行目标 | 周报助手 |
| 指令 | “生成最近 7 天的周报。先用 UTC 时间确认今天的日期。” |
| 计划 | `Cron`，`0 1 * * 1` |

`0 1 * * 1` 表示每周一 UTC 01:00，即北京时间 09:00。保存后在 **Next Run** 核对时间。

Job 触发时，会话标题带有触发时的 UTC 时间，事件内容也随任务一起交给 Agent。定时任务使用 Full access，不会等待审批，因此 Agent 只应拥有完成任务所需的工具。

想立即检查定时执行的效果，可以先建一个几分钟后触发的 `Once` 任务。

## 检查结果

1. 在 **Job Logs** 中查看 **Result**，点击 **Go to Chat** 查看完整过程。
2. 检查 `reports/` 中是否出现新文件。
3. 结果不符合预期时，在 **Overview → Trace** 中查看实际读取了哪些文件。

## 继续扩展

- 完成后发送通知：为 Agent 添加 **Notification** ToolBlock，并在指令中写明发送条件。
- 完成后触发其他任务：为 Agent 添加 `publish_events` 工具，发布 `report.ready` 事件，再创建[订阅]({{< relref "/docs/guides/events" >}})。
- 需要人工确认：把执行目标改为 Agentflow，其中的 Agent 可以用 `ask_user_question` 提问，你在该次会话或已启用的[飞书]({{< relref "/docs/guides/feishu" >}})渠道中回答后继续执行。包含 Human Gate 的流程需要在 Chat 中运行。
