---
title: "实现、审查与提交代码"
description: "用 Agentflow 让一个 Agent 写代码、另一个 Agent 审查，由人决定返工或提交。"
weight: 10
lastmod: 2026-12-26
translationKey: docs/examples/code-review-flow
---

这个流程让 Codex 修改代码，Claude Code 审查改动，最后由你选择返工或提交。写代码和审查代码使用不同的 Agent，审查时不受实现过程中的讨论影响。

```mermaid
flowchart LR
    I[Input] --> C["Coding"]
    C --> K["Checkpoint"]
    K --> M["Clear Messages"]
    M --> R["Code Review"]
    R --> H{"Human Gate"}
    H -->|"继续修改"| C
    H -->|"确认提交"| G["Commit"]
    G --> O[Output]
```

## 准备

1. 在 Server 所在主机安装并登录 Codex 与 Claude Code。Server 使用 InProcess 执行模式（单机部署的默认值）。
2. 创建 Project，主工作目录指向一个 Git 仓库。建议使用单独的功能目录，参见 [Git 仓库与功能 worktree]({{< relref "/docs/guides/git-worktrees" >}})。
3. 在该仓库中确认 `git status` 没有未提交的改动，便于辨认流程产生的修改。

## 创建三个 Agent

在 **Agents → Create** 中选择 **Agent Type** 为 `External`：

| Display Name | External Agent | 用途 |
| --- | --- | --- |
| Coding | Codex | 实现需求 |
| Code Review | Claude Code | 审查改动 |
| Commit | Codex | 创建提交 |

分别在 Chat 中发送一个小任务，确认三者都能运行，并且工作目录正确。

## 搭建流程

1. 打开 **Agentflows**，新建流程。可以从 **More options → Templates → Review loop** 开始修改。
2. 按上图添加节点并连线，为 Agent 节点填写 **Instructions**：

   **Coding**

   ```text
   在当前工作目录实现收到的需求。
   如果收到的是审查意见，只修改意见涉及的内容。
   完成后运行与改动相关的测试，说明改了哪些文件、测试结果如何。
   不要创建 Git 提交。
   ```

   **Code Review**

   ```text
   运行 git status 和 git diff，审查当前工作目录中的未提交改动。
   只报告会导致错误、数据丢失或明显维护困难的问题。
   每个问题写明文件、行号、原因和修改建议；没有问题时直接说明可以提交。
   不要修改任何文件。
   ```

   **Commit**

   ```text
   根据当前未提交的改动创建一个 Git 提交。
   提交说明使用 Conventional Commits 格式，概括改动目的。
   不要推送，也不要修改代码。
   ```

3. 选中 Human Gate，**Prompt** 填写“查看审查结果，选择下一步”，在 **Choices** 中添加“继续修改”和“确认提交”，并打开 **Allow a text reply**。
4. 把“继续修改”连回 Coding，把“确认提交”连到 Commit。
5. 查看底部 **Problems** 面板，处理全部问题后点击 **Save**。

Clear Messages 会清除传给审查节点的上游文字，让它以工作目录中的实际差异为依据。

## 试运行

先在 **Run** 面板用一个小需求测试，例如“在 README 末尾增加一行许可证说明”，依次验证：

- Code Review 的回复引用了实际改动的文件。
- 选择“继续修改”并填写意见后，Coding 收到该意见。
- 选择“确认提交”后，`git log -1` 显示新提交。

**Run** 面板使用默认 Project。验证流程结构后，点击 **Publish** 发布，再到 Chat 中选择你的 Project 和这个 Agentflow，处理真实需求。

## 返工与恢复

- 对审查结果不满意时，可以从 Checkpoint 卡片点击 **Resume** 重新审查，保留已经完成的实现。InProcess 模式下，Server 重启后检查点不可用。
- 需要逐行指出问题时，在 **Files** 的 Diff 视图中查看改动，再把结论写进 Human Gate 的文字回复。
- 选择 Reject 会结束流程，工作目录中的改动会保留。

## 常见调整

| 需要 | 做法 |
| --- | --- |
| 同时从多个角度审查 | 用 Concurrent Block 放置安全、性能等审查 Agent，后接一个汇总 Agent |
| 没有问题时自动提交 | 让审查 Agent 返回结构化结果，用 **Branch** 按 `Result field` 选择路径 |
| 提交后触发其他任务 | 在 Commit 后添加 **Publish Events** 节点，参见 [Agentflow]({{< relref "/docs/guides/agentflows" >}}) |

`Result field` 条件要求来源 Agent 是同时启用 **Generate Turn Summary** 与 **Response Schema** 的自定义 Agent。
