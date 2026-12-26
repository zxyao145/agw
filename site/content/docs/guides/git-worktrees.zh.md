---
title: "Git 仓库与功能 worktree"
description: "用 Desktop 的 Git 扩展管理多个仓库、为每项功能创建独立目录，并完成提交、比较与合并。"
weight: 55
lastmod: 2026-12-26
translationKey: docs/guides/git-worktrees
---

Desktop 内置的 **Git** 扩展用于管理一个 Project 中的 Git 仓库。它适合两类情况：需要同时进行多项开发，每项使用独立目录；或者一项功能涉及多个仓库，希望它们使用同名分支。

worktree 是 Git 自带的能力：同一个仓库可以检出多个目录，每个目录对应一个分支。让不同 Agent 在各自的目录中工作，可以避免互相覆盖未提交的文件。

只需要查看改动、暂存文件和发送行评论时，使用[文件浏览与 Git 变更审查]({{< relref "/docs/features/files-git" >}})即可。

## 前提

- 使用 Desktop，并在 **Settings → Extensions** 中启用 Git 扩展。
- 仓库位于 Server 所在主机的本地文件系统中。所有 Git 操作都在 Server 上执行，使用 Server 账号已有的 Git 登录信息与提交身份。
- 创建合并提交、cherry-pick 和 rebase 需要 Server 安装 Git 2.40 或更高版本。
- 提交与合并前，在 Server 上设置 Git 的 `user.name` 和 `user.email`。

## 选择目录布局

扩展根据 Project 的主工作目录判断布局：

| 主工作目录 | 主检出目录 | 功能 worktree 的位置 |
| --- | --- | --- |
| 本身是一个 Git 仓库 | 主工作目录 | `.worktrees/<日期>-<功能名>` |
| 包含多个仓库的上级目录 | 其下每个带 `.git` 目录的子目录 | `.worktrees/<日期>-<功能名>/<仓库名>` |

例如，主工作目录为 `/work/shop`，其中有 `api` 和 `web` 两个仓库。创建名为 `coupon` 的功能后，目录如下：

```text
/work/shop/
├── api/                          # 主检出目录，默认分支
├── web/                          # 主检出目录，默认分支
└── .worktrees/
    └── 261226-coupon/
        ├── api/                  # 分支 261226-coupon
        └── web/                  # 分支 261226-coupon
```

首次创建功能时，扩展会把 `/.worktrees/` 写入根目录的 `.gitignore`。

## 完成一项功能

1. 在左侧 Ribbon 点击 **Git**，打开 **Repositories** 侧栏。还没有仓库时，在 **New** 菜单选择 **Clone repository** 并填写仓库地址。
2. 在 **New** 菜单选择 **New feature**，填写功能名并勾选涉及的仓库。扩展以本机日期 `yyMMdd-` 作为前缀，从各仓库的本地默认分支创建同名分支与目录。
3. 让 Agent 在这个目录中工作。可以新建一个 Project，把主工作目录设为该功能目录；也可以把它添加为附加目录，并在消息中写明路径。
4. 在 **Changes** 中查看改动，用 **Stage** / **Unstage** 选择要提交的内容，填写提交信息后点击 **Commit**（macOS 为 `⌘Enter`，其他系统为 `Ctrl+Enter`）。**Generate commit message** 可以根据已暂存的差异起草提交信息，所用模型在 **Settings → Extensions → Git → Settings** 中选择。
5. 用 **Push** 推送到 `origin` 的同名分支，或在管理视图中用 **Merge** 合并到默认分支。
6. 完成后选择 **Delete feature** 删除该功能的全部目录。分支会保留。存在未提交改动时，确认窗口会列出对应目录，选择 **Discard changes and delete** 才会放弃这些改动。

## 查看历史与比较分支

- **History**：查看提交图、作者、日期、分支与标签；选中一个提交可以查看完整说明与文件差异。
- **Compare**：比较两个引用，列出共同祖先和各自独有的提交，内容相同的补丁以 `=` 标记。可以选中一侧的提交，cherry-pick 到另一侧的本地分支。
- **Update from remote**：先获取 `origin`，再按所选方式（fast-forward、merge 或 rebase）更新分支。

合并、rebase 或 cherry-pick 遇到冲突时，操作会被拒绝，仓库保持原样。此时在终端中处理冲突，或让 Agent 在该目录中解决。

## 分支与目录操作的区别

| 操作 | 影响 |
| --- | --- |
| Checkout | 把主检出目录切换到所选分支，本地改动在 Git 允许时保留 |
| Switch | 在管理视图中切换某个 worktree 的分支 |
| Restore | 把主检出目录切换回默认分支 |
| Delete Directory | 删除没有改动的 worktree 目录，保留分支 |
| Delete Directory & Branch | 同时删除 worktree 目录与分支 |
| Sync / Sync all | 获取 `origin`，并以 fast-forward 更新默认分支 |

## 代理与反向代理

访问远程仓库需要代理时，在 **More → Proxy settings** 填写 **Proxy URL**，例如 `http://127.0.0.1:7890` 或 `socks5h://127.0.0.1:7890`。设置按 Server 与 Project 分别保存，地址必须能从 Server 访问，只对 HTTPS 仓库生效。

通过反向代理访问 Server 时，应对 `/api/files/repositories/watch` 关闭响应缓冲，并允许长时间保持的 `text/event-stream` 连接；否则侧栏可能提示数据已过期，需要点击 **Refresh** 更新。

## 实现与参考

- [Git extension](https://github.com/zxyao145/agw/blob/main/src/extensions/git/README.md)
- [Repository API](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Files/Api)
