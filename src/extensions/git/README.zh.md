# Git

在 Desktop 中打开项目，点击左侧工具栏的 **Git**，即可打开 **Repositories** 侧边栏。仓库操作在项目所属的 Server 上执行，需要授予扩展 `project.repositories` 权限。Git 身份验证和提交者信息沿用 Server 上已有的 Git 配置。项目目录必须位于 Server 的本地文件系统中。

创建合并提交、执行 cherry-pick 以及在变基时重放提交，都需要 Server 安装 Git 2.40 或更高版本。

侧边栏、**History** 和 **Compare** 共享当前项目的内存缓存和变更事件流。Server 会监视工作目录和 Git 元数据，包括在 Desktop 外部进行的修改。连接中断时，视图会提示当前数据可能已过期。Desktop 会自动重新连接并获取最新状态。点击 **Refresh** 可以立即重新读取数据。

如果 Server 位于反向代理之后，请关闭 `/api/files/repositories/watch` 的响应缓冲，并允许 `text/event-stream` 响应保持长连接。空闲时，Server 每 20 秒发送一次心跳。

## 侧边栏

选择仓库后，**Branches** 标签页会列出工作树（worktree）、本地分支和远程跟踪分支，并显示上游分支和检出位置。点击分支可以在预览标签页中查看提交历史，双击可以固定标签页。打开分支菜单，可以对比分支、从远程分支更新，或基于当前分支创建新分支。

在侧边栏或引用选择器中点击 **Load more branches**，可以查看下一页远程分支。筛选时会搜索所有远程分支名称，包括尚未加载的页面。引用选择器还支持搜索提交标题。

- **已检出的分支**会显示所在位置，包括主工作树或功能工作树。**Files** 标签页显示该目录中的当前文件。选择文件后，可以在 Desktop 的文件视图中编辑文件，或点击 **Only diff** 查看尚未提交的修改。**Changes** 按 **Staged** 和 **Unstaged** 分组，以树形结构列出文件。选择一项修改即可查看差异。对文件、目录或整个分组选择 **Stage** 或 **Unstage**，可以暂存修改或取消暂存。你可以输入多行提交说明，或点击 **Generate commit message** 根据已暂存的修改生成草稿。在 **Settings → Extensions → Git → Settings** 中为当前 Server 选择生成说明所用的模型。点击 **Commit** 提交已暂存的修改，也可以在 macOS 上按 **⌘Enter**，在其他系统上按 **Ctrl+Enter**。每次操作完成或 Server 报告变更时，**Changes** 都会刷新。
- **其他分支**仅供查看。**Files** 标签页显示已提交的文件树。选择文件后，**Repository File** 视图会以只读方式打开该文件的已提交版本。二进制文件和超过 2 MiB 的文件无法显示。
- **处于分离 HEAD 状态的工作树**会显示所在位置，无法选中。功能工作树菜单中的 **Delete feature** 与管理视图中的同名操作相同。

点击 **Checkout** 可以将仓库主目录切换到所选分支。如果选择远程分支，Git 会使用对应的本地跟踪分支。

确认执行 **Delete** 后，Git 会删除已合并的本地非默认分支及其关联工作树。**Delete Directory** 会删除没有未提交修改的关联工作树并保留分支。**Delete Directory & Branch** 会同时删除分支及其关联工作树。处于分离 HEAD 状态的工作树也可以使用 **Delete Directory**。

在 **Changes** 中打开 **Unstaged** 下的文件。选择 **Show full file** 可以在差异视图两侧展开完整文件，选择 **Show changes only** 可以折叠未修改的行。在 **Staged** 和 **Working Tree** 之间的操作栏点击 **+**，即可暂存一个改动块。也可以在任意一侧选中一行或多行修改，只暂存选中的内容。暂存后，左侧视图会立即更新。点击向右箭头并确认后，会放弃对应的修改。部分暂存支持不超过 2 MiB 的普通 UTF-8 文本文件。如果 Git 索引或工作区文件发生变化，请刷新差异视图。侧边栏中的 **Discard changes** 会根据索引恢复已跟踪的文件，保留已经暂存的修改。对于未跟踪的文件，确认操作后会删除文件。

在 **Staged** 中点击 **−** 可以取消暂存整个改动块，也可以在任意一侧选中修改过的行，再点击 **−**，仅取消暂存这些行。右侧视图会显示更新后的索引，工作区文件保持不变。在两种差异视图中，都可以点击右上角的 **Previous hunk** 和 **Next hunk** 在改动块之间循环跳转。

在 **Files** 中右键点击文件，选择 **File history** 查看文件历史，或选择 **Blame** 查看已提交版本中每一行的作者、日期和提交记录。**Blame** 最多显示 2 MiB 文本。

**Fetch** 会刷新远程跟踪分支。**New** 菜单提供 **New branch**、**New feature** 和 **Clone repository**。**More** 菜单提供 **Manage repositories**、**Proxy settings**、**Remotes** 和 **Tags**。

使用 **Remotes** 可以添加、重命名或移除远程仓库。移除远程仓库时，Git 会清除本地对应的远程跟踪分支。在本地分支菜单中，使用 **Rename branch** 修改分支名称，使用 **Set upstream** 选择要跟踪的远程分支或取消跟踪。确认执行 **Delete remote branch** 后，Git 会删除远程服务器上的分支。如果远程分支的最新提交已经变化，Git 会拒绝删除。

使用 **Tags** 可以在所选分支上创建轻量标签、删除本地标签，或将标签推送到指定的远程仓库。在 **History** 中选择 **Create tag**，可以针对所选提交打开同一个对话框。

配置多个远程仓库后，执行 **Fetch** 和 **Push** 时可以选择目标仓库。推送时，Git 会优先使用所选远程仓库中的上游分支名称。如果没有可用的上游名称，则使用本地分支名称。请在 **Push** 对话框中确认目标。如果当前分支尚未设置上游，Git 会为它设置上游。已有的跟踪设置保持不变。推送使用当前项目的代理设置，并保留已暂存和未暂存的修改。

如果变基后需要替换远程提交，请在 **Push** 对话框中勾选 **Force Push**，阅读警告并确认。每次打开对话框时，此选项都默认关闭。Git 使用 `--force-with-lease`，以打开对话框时已知的远程提交为准。如果远程分支已经变化，请先获取并检查新提交，再决定是否重试。

## 历史记录与分支对比

**History** 显示提交关系图、作者、日期、分支名称和标签。拖动列标题之间的分隔线，或让分隔线获得焦点后使用方向键，可以调整 **Graph**、**Author**、**Date** 和 **Commit** 的列宽。**Description** 使用剩余宽度。双击分隔线可以恢复对应列的默认宽度。视图会在本地保存列宽设置。选择提交后，可以查看完整提交说明和修改过的文件，并以统一或并排方式查看差异。在 **Changes** 中切换 **List** 和 **Tree**，可以按列表或目录树查看本次提交修改的文件。**File tree** 标签页显示该次提交的完整文件快照。选中多条提交记录，可以将这些提交一起 cherry-pick 到本地分支。

在 **Search history** 中，可以组合使用作者、提交说明、变更文本和仓库相对路径等条件搜索所有页面。变更文本搜索使用 Git 的 `-S` 选项，查找指定文本出现次数发生变化的提交。文件历史会追踪文件重命名。差异视图和文件树中也可以使用 **File history** 和 **Blame**。

右键点击一条提交记录，可以从该提交创建分支。查看本地分支时，菜单还提供以下操作。

- **Revert** 创建一个新提交，撤销所选提交的修改。撤销合并提交时，以第一个父提交为基准。
- **Reset to this commit** 要求该分支已在项目中检出。**Soft** 移动分支指针，**Mixed** 还会重置索引，**Hard** 还会重置工作区文件。**Hard** 可能导致未提交的修改丢失。
- **Interactive rebase from here** 从所选提交开始变基，包含该提交，并按界面显示的顺序从最早的提交开始执行。可以上下移动提交，并选择 pick、reword、squash、fixup 或 drop。**Drop commit** 会移除一条提交并重放后续提交。这两项操作都要求所选范围位于最近 200 条提交内，且提交历史呈线性。两项操作都会改写历史。如果涉及已经发布的提交，请在强制推送前仔细检查。

撤销和重放提交需要 Git 2.40 或更高版本。遇到冲突时，操作会在移动分支指针前停止。如果打开对话框后分支发生变化，请刷新 **History** 并检查变更。

**Compare** 显示两个引用的共同祖先和各自独有的提交。等效补丁会标记为 `=`。在一侧选择提交，可以在 **History** 中打开这些提交。如果另一侧是本地分支，还可以将选中的提交 cherry-pick 到该分支。

在 **Update from remote** 对话框中点击 **Update** 后，Git 会从所选远程仓库获取更新，再按指定方式执行快进、合并或变基。如果没有指定远程分支，Git 会使用当前分支的上游分支或名称匹配的远程分支。**New branch** 会在所选引用处创建新分支，当前检出的分支保持不变。

合并、变基和 cherry-pick 会移动本地目标分支的指针。如果目标分支已在项目中检出，Git 会更新对应的工作树，并保留无关修改的暂存状态。如果更新引起冲突，或目标分支已在项目之外检出，Git 会拒绝更新。

## 管理视图

扩展根据项目目录结构和 Git 信息确定要管理的仓库和功能工作树。

- 如果项目根目录本身是 Git 仓库，扩展只管理这一个**主工作树**，名称与项目目录相同。功能工作树位于 `.worktrees/<feature>`。此时项目中无法使用 **Clone**。
- 对于其他项目，根目录下每个包含 `.git` 目录的直接子目录都是一个**主工作树**，包括通过其他工具克隆的仓库。功能工作树位于 `.worktrees/<feature>/<repo-name>`。
- 主工作树的默认分支由远程 HEAD 决定，优先使用 `origin`。没有远程 HEAD 时，使用当前分支。

可以按以下步骤管理仓库和功能工作树。

1. 使用 **Clone** 通过 URL 克隆仓库。支持 HTTPS、`ssh://`、`user@host:path` 和 `git://`。默认目标是 **Project subdirectory**，子目录名取自 URL 的最后一部分，并去除 `.git` 后缀。选择 **Project root** 可以将仓库克隆到空的项目根目录中，仓库名称采用项目目录名。Git 会检出远程默认分支。
2. 选择 **New feature**，输入功能名称并选择仓库。位于项目根目录的仓库会自动选中。系统将本地日期按 `yyMMdd-` 格式加在功能名称前面，并在每个仓库中从本地默认分支创建同名功能分支和工作树。根目录仓库使用 `.worktrees/<yyMMdd>-<feature-name>`，子目录中的仓库使用 `.worktrees/<yyMMdd>-<feature-name>/<repo-name>`。如果存在符合条件且尚未为当前功能创建工作树的仓库，界面会显示 **Add repositories**。首次创建功能时，系统会在根目录的 `.gitignore` 中添加 `/.worktrees/`。
3. 使用常用工具在工作树中开发并提交修改。**Switch** 可以将工作树切换到其他分支，也可以从当前 HEAD 创建新分支。
4. 点击 **Merge** 打开合并对话框。默认源分支是功能分支，目标分支是默认分支，默认合并方式会创建合并提交。请先在 Server 上配置 Git 的 `user.name` 和 `user.email`。
5. **Sync** 从默认远程仓库获取更新，并将默认分支快进到最新提交。默认远程仓库优先使用 `origin`，其次使用配置中的第一个远程仓库。**Sync all** 会对每个主工作树执行相同操作。
6. 确认执行 **Delete feature** 后，系统会移除所选功能的全部工作树、对应的 Git 注册信息和功能目录，保留 Git 分支。如果工作树中存在未提交的修改，确认对话框会列出相应的工作树。选择 **Discard changes and delete** 会放弃这些修改。系统会在删除前检查所有工作树。请先解锁被锁定的工作树，并取消子模块的初始化。

如果主工作树当前使用其他分支，可以点击 **Restore** 切回默认分支。执行 **Checkout**、**Switch** 和 **Restore** 时，只要 Git 能安全切换分支，就会保留本地修改。如果切换会覆盖本地修改，Git 会停止操作并列出受影响的文件。

## 代理设置

在侧边栏的 **More** 菜单中打开 **Proxy settings**，或在管理视图中选择 **Proxy**。填写 **Proxy URL**，例如 `http://127.0.0.1:7890` 或 `socks5h://127.0.0.1:7890`，然后点击 **Save**。每个 Server 下的每个项目分别保存代理设置。**Clone**、**Fetch** 和 **Push** 使用当前项目的代理设置，**Sync** 和 **Update from remote** 获取更新时也会使用该设置。项目所属的 Server 必须能访问代理地址。

HTTPS 仓库支持 HTTP、HTTPS、SOCKS4、SOCKS4a、SOCKS5 和 SOCKS5h 代理地址。扩展通过仅对当前命令生效的 `http.proxy` 和 `remote.<name>.proxy` 配置向 Git 传递代理。留空时使用 Server 已有的 Git 配置。SSH 和 `git://` 仓库沿用 Server 已有的传输配置。参见 [Git 代理配置文档](https://raw.githubusercontent.com/git/git/master/Documentation/config/http.adoc)和 [curl 代理地址格式](https://curl.se/libcurl/c/CURLOPT_PROXY.html)。

在 `src` 工作区执行 `pnpm --filter @agw/extension-bare-repository build` 构建扩展。Desktop 构建内置扩展时会自动发现此包并安装其 `dist/` 目录。

在 `src` 工作区执行 `pnpm test:repository-proxy` 运行代理设置组件测试。测试使用扩展 SDK 和 Desktop 文件系统实现，检查设置的保存、清除与验证，不同 Server 和项目之间的设置隔离，以及上下文切换。在仓库根目录执行 `dotnet test tests/Agw.Files.Tests` 运行 Server 端代理传输测试。

在仓库根目录使用 `dotnet build` 构建 `src/server/Agw.Standalone.Host`，然后在 `src` 工作区执行 `pnpm test:repository-workspace`。Chromium 组件测试会检查对话框，并通过本地 Host 在 Git 仓库中执行分支操作。
