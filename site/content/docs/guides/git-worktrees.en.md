---
title: "Git repositories and feature worktrees"
description: "Manage several repositories, give each feature its own directory, then commit, compare, and merge with the Desktop Git extension."
weight: 55
lastmod: 2026-12-26
translationKey: docs/guides/git-worktrees
---

The **Git** extension bundled with Desktop manages the Git repositories in a Project. It helps when you work on several changes at once and want a directory for each, or when one feature spans several repositories that should share a branch name.

A worktree is a Git feature: one repository can have several checked-out directories, each on its own branch. Giving each agent its own directory keeps them from overwriting each other's uncommitted files.

To only inspect changes, stage files, and send line comments, use [File browsing and Git review]({{< relref "/docs/features/files-git" >}}).

## Prerequisites

- Desktop, with the Git extension enabled in **Settings → Extensions**.
- Repositories on the Server host's local file system. All Git operations run on the Server with the Server account's existing Git credentials and commit identity.
- Git 2.40 or later on the Server for merge commits, cherry-picks, and rebases.
- `user.name` and `user.email` configured in Git on the Server before you commit or merge.

## Choose a layout

The extension derives the layout from the Project's primary directory:

| Primary directory | Main checkouts | Feature worktrees |
| --- | --- | --- |
| A Git repository itself | The primary directory | `.worktrees/<date>-<feature>` |
| A parent of several repositories | Each child with a `.git` directory | `.worktrees/<date>-<feature>/<repository>` |

For example, with `api` and `web` under `/work/shop`, creating a feature named `coupon` produces:

```text
/work/shop/
├── api/                          # main checkout, default branch
├── web/                          # main checkout, default branch
└── .worktrees/
    └── 261226-coupon/
        ├── api/                  # branch 261226-coupon
        └── web/                  # branch 261226-coupon
```

The first feature adds `/.worktrees/` to the root `.gitignore`.

## Complete a feature

1. Click **Git** in the Ribbon to open the **Repositories** sidebar. If there is no repository yet, choose **New → Clone repository** and enter its URL.
2. Choose **New → New feature**, enter a name, and select the repositories involved. The extension prefixes your local date as `yyMMdd-` and creates the branch and directory in each repository from its local default branch.
3. Let an agent work there. Create a Project whose primary directory is the feature directory, or add it as an additional directory and mention the path in your message.
4. Review the files under **Changes**, choose what to commit with **Stage** / **Unstage**, enter a message, and click **Commit** (`⌘Enter` on macOS, `Ctrl+Enter` elsewhere). **Generate commit message** drafts one from the staged diff; pick its model in **Settings → Extensions → Git → Settings**.
5. **Push** to the same branch name on `origin`, or **Merge** into the default branch from the management view.
6. When finished, **Delete feature** removes every directory of the feature and keeps the branches. If there are uncommitted changes, the dialog lists the directories, and only **Discard changes and delete** drops them.

## History and comparison

- **History** shows the commit graph, authors, dates, branches, and tags. Select a commit for its full message and file diffs.
- **Compare** shows the common ancestor of two references and the commits unique to each; equivalent patches are marked `=`. Select commits on one side to cherry-pick them onto a local branch on the other.
- **Update from remote** fetches `origin`, then applies the mode you choose: fast-forward, merge, or rebase.

When a merge, rebase, or cherry-pick conflicts, the operation is rejected and the repository stays unchanged. Resolve the conflict in a terminal, or ask an agent to do it in that directory.

## Branch and directory operations

| Operation | Effect |
| --- | --- |
| Checkout | Switches the main checkout to the selected branch, keeping local changes when Git allows it |
| Switch | Switches one worktree's branch in the management view |
| Restore | Returns the main checkout to the default branch |
| Delete Directory | Removes a clean worktree directory and keeps its branch |
| Delete Directory & Branch | Removes both the worktree directory and the branch |
| Sync / Sync all | Fetches `origin` and fast-forwards the default branch |

## Proxies

If remote repositories need a proxy, enter a **Proxy URL** in **More → Proxy settings**, such as `http://127.0.0.1:7890` or `socks5h://127.0.0.1:7890`. The setting is stored per Server and Project, must be reachable from the Server, and applies to HTTPS repositories.

When the Server is behind a reverse proxy, turn off response buffering for `/api/files/repositories/watch` and allow long-lived `text/event-stream` connections. Otherwise the sidebar may report stale data until you click **Refresh**.

## Implementation and references

- [Git extension](https://github.com/zxyao145/agw/blob/main/src/extensions/git/README.md)
- [Repository API](https://github.com/zxyao145/agw/tree/main/src/server/Agw.Files/Api)
