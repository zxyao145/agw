# Bare Repository 重构：分支历史、不检出分支的操作与界面

## 名词解释

- **Project 根目录**：Project 在 Server 本机文件系统上的主目录。扩展读写的所有文件都在这个目录内。
- **主工作副本（main checkout）**：Project 根目录本身，或 Project 根目录下带 `.git` 目录的子目录，定义与现有代码相同。
- **feature worktree**：扩展在 `.worktrees/<feature>` 或 `.worktrees/<feature>/<repo>` 创建的 Git worktree。
- **检出位置（checkout）**：检出某个本地分支的 worktree 目录。Git 通过 `for-each-ref` 的 `%(worktreepath)` 报告它。
- **引用（ref）**：接口中指定提交的值，可以是本地分支名（`A`）、远程跟踪分支名（`origin/A`）或完整的提交对象名（40 或 64 位十六进制）。
- **目标分支（target）**：分支操作要移动的本地分支。
- **来源（source）、上游（upstream）**：merge 的来源和 rebase 的新基准，取值为任意引用。
- **内存计算**：用 `git merge-tree --write-tree` 与 `git commit-tree` 生成新的 tree 和 commit 对象。这一步只向对象库写入对象，不读写工作目录和暂存区。
- **应用（apply）**：把目标分支从操作开始时的提交移动到内存计算得到的提交。
- **等价提交**：两个分支上 patch-id 相同的提交，也就是同一份改动分别提交到了两侧，例如 cherry-pick 的结果。Git 的 `--cherry-mark` 用 `=` 标出它们。

文中的【新增】、【修改】、【删除】标明每一项相对当前代码的变化。

## 背景

扩展现在的结构：

- **侧边栏 Repositories**：选择仓库和分支（本地或远程跟踪）。Files 页显示该分支的文件树，已检出的分支读取磁盘，其他分支读取分支最新提交；Changes 页显示检出位置的未提交改动。标题栏按检出位置提供一个操作：feature worktree 为 Merge，主工作副本为 Sync 或 Restore。
- **管理视图 Bare Repository**：Main checkouts、Proxy、Features 三个页面，提供 Clone、New feature、Switch、Merge、Sync、Sync all、Restore、Delete feature。
- **只读文件视图 Repository File**：显示未检出分支中的一个文件。
- **Server**：`src/server/Agw.Files/Infrastructure/Git/RepositoryWorkspace.cs`（836 行）在一个类中完成目录规则、Git 进程调用、状态读取和全部写操作。

用户提出的问题：

1. 看不到分支的提交历史，看不到某个提交的改动内容，也看不到某个提交的文件树。现有界面只能浏览分支最新提交的文件树。
2. 分支操作依赖检出。Merge 只能把 feature worktree 的 HEAD 合并进主工作副本的默认分支，并要求主工作副本处于默认分支、没有未提交改动；Sync 只能快进默认分支。任意两个本地分支之间的 merge、cherry-pick、rebase 都没有入口；Switch 的创建分支会同时检出新分支。
3. 不能对比两个分支的提交历史。
4. 界面观感差：样式为手写 CSS，Select 按 `data-slot` 复刻宿主样式，弹窗使用原生 `<dialog>`，列表只有文字和徽标，缺少层级、状态提示和键盘操作；Select 选项等可点击元素的鼠标样式为 `default`。

目标场景：仓库有 main、A、B 三个分支，主工作副本检出 main。用户要能够：

- 合并 A 与 B（任一方向），或者把 B 的提交 cherry-pick 到 A；
- 让本地 A 与 origin/A 保持一致；
- 让本地 A 与 origin/B 保持一致（merge 或 rebase）；
- 从 A 新建分支 C。

这些操作都不改变主工作副本检出的分支。

本方案没有兼容性要求。接口、SDK 方法和界面按最终状态设计，被取代的接口、字段和方法直接删除。

## 设计目标

### 功能目标

1. 【新增】分支列表：本地分支与远程跟踪分支，显示检出位置、相对上游的 ahead/behind、最新提交的时间与标题。
2. 【新增】提交历史：任意引用的提交列表，带分支图、分支与 tag 标记、作者、时间、提交号，分页加载。
3. 【新增】提交详情：完整提交信息、改动文件列表、单个文件的 diff（unified 或 split，带语法高亮）、该提交的文件树和文件内容。
4. 【新增】分支对比：两个引用各自独有的提交（时间、作者、message），标出等价提交，显示共同祖先。
5. 【新增】不检出目标分支的分支操作：fetch、新建分支、merge、cherry-pick、rebase。“从远程更新”由 fetch 加 fast-forward、merge 或 rebase 组成。
6. 【修改】现有操作：feature 的 Merge 与主工作副本的 Sync、Sync all 改用第 5 项的操作；Clone、New feature、Switch、Restore、Delete feature、Proxy 的行为不变。
7. 【修改】界面：重新设计侧边栏、管理视图和只读文件视图，新增 History 与 Compare 两个主视图，统一使用扩展内的组件层。

### 技术目标

- **工作目录安全**：目标分支未检出时只移动分支引用，不改动任何文件。目标分支在 Project 根目录内检出时只更新这个 worktree，并保留与本次更新无关的本地改动及其暂存状态；本地改动与更新冲突时拒绝，worktree 保持原样。检出位置在 Project 根目录之外时拒绝。
- **原子性**：一次操作的全部新提交先在内存计算完成，再一次性移动目标分支。冲突、取消和错误都让目标分支与所有工作目录保持操作前的状态，不留下 `MERGE_HEAD`、`CHERRY_PICK_HEAD`、`rebase-merge` 等中间状态。
- **并发**：写操作沿用现有的 Project 级锁（`FilePathLocks.AcquireEntryAsync(<root>/.worktrees)`）。移动分支前核对它仍指向计算开始时读取的提交，不一致时拒绝。读操作不加锁。
- **读取上限**：单页历史最多 500 个提交（默认 200）；对比每侧最多 1000 个提交；一个提交最多列出 5000 个文件；单个文件的 patch 最多 2 MiB，blob 沿用现有的 2 MiB；一次 cherry-pick 最多 200 个提交。
- **安全**：沿用 `project.repositories` 权限和 Server 的 Project 所有权校验。分支名用 `git check-ref-format --branch` 校验并拒绝以 `-` 开头的值；提交只接受完整对象名；路径参数使用 `--literal-pathspecs` 与 `--`；提交信息经标准输入传给 `git commit-tree -F -`；继续禁止 `file`、`ext` 协议并关闭终端提示。Git 调用全部使用参数数组，不经过 shell。
- **可观测**：每次移动分支写一条 Information 级别的结构化日志；失败以 `AgwException` 经现有中间件返回。
- **运行要求**：Server 上的 Git 不低于 2.40（`git merge-tree --merge-base` 从 2.40 开始提供）。版本不满足时，需要内存计算的操作返回 `GitVersionUnsupported`，其他功能照常使用。

## 总体设计

```mermaid
flowchart LR
  subgraph EXT["Bare Repository extension"]
    SB["Sidebar: Repositories"]
    HV["Main view: History"]
    CV["Main view: Compare"]
    MV["Main view: Bare Repository"]
    FV["Main view: Repository File"]
  end
  SDK["@agw/extension-sdk api.repositories"]
  BR["Desktop extension-bridge-broker"]
  subgraph FILES["Server Agw.Files"]
    C1["RepositoryWorkspaceController"]
    C2["RepositoryHistoryController"]
    C3["RepositoryBranchOperationsController"]
    S1["RepositoryWorkspaceAppService"]
    S2["RepositoryHistoryAppService"]
    S3["RepositoryBranchOperationsAppService"]
    RR["RepositoryRootResolver"]
    I1["RepositoryWorkspace"]
    I2["RepositoryHistory"]
    I3["RepositoryBranchOperations"]
    GC["GitCli / RepositoryLayout / GitRefs"]
  end
  GIT[("git 2.40+")]
  SB & HV & CV & MV & FV --> SDK --> BR -->|"HTTP /api/files/repositories/*"| C1 & C2 & C3
  C1 --> S1
  C2 --> S2
  C3 --> S3
  S1 & S2 & S3 --> RR
  S1 --> I1
  S2 --> I2
  S3 --> I3
  I1 & I2 & I3 --> GC --> GIT
```

设计决定：

1. **两步执行：内存计算，然后应用。** merge、cherry-pick、rebase 先用 `git merge-tree --write-tree` 得到 tree，用 `git commit-tree` 得到提交，全部成功后再移动目标分支。计算阶段不接触任何工作目录，因此“目标分支未检出”和“目标分支已检出”使用同一套计算逻辑，区别只在应用阶段。
2. **应用方式由检出位置决定**（第 7.2 节）。未检出时用 `git branch -f` 移动分支：Git 自己会拒绝移动任何 worktree 正在使用的分支，包括 rebase、bisect 进行中、`%(worktreepath)` 为空的情况（已用 Git 2.50.1 验证）。在 Project 内检出时，在该 worktree 中运行 `git switch -C <target> <new>`：只更新新旧提交之间不同的文件，其他文件的暂存与未暂存改动都保留，冲突时整体拒绝，merge、rebase、cherry-pick 等操作进行中时 Git 自己拒绝（均已验证）。检出位置在 Project 外时拒绝。
3. **与 Git 命令的行为对应。** merge 对应 `git merge` 的 `--ff`、`--no-ff`、`--ff-only`；cherry-pick 对应不带 `-x` 的 `git cherry-pick`，改动已存在时报错；rebase 对应默认参数的 `git rebase`：丢弃 merge 提交，跳过上游已有的等价提交，丢弃应用后为空的提交。内存计算不运行 Git hooks。`git commit-tree` 不读取 `commit.gpgSign`（已用 Git 2.50.1 验证），仓库配置为 true 时显式传 `-S`。
4. **提交 diff 在扩展内渲染。** `src/clients/.dependency-cruiser.cjs` 规定只有 `@agw/code-view` 加载 Monaco，并且只有 Web、Desktop 与 `@agw/projects` 能使用 `@agw/code-view`。History 视图用 catalog 中的 `diff`（jsdiff）的 `parsePatch` 解析 Git 输出的 patch，用 `lowlight` 对完整的新旧文件做语法高亮；Markdown 扩展已在使用 `diff`。
5. **扩展内的组件层。** 扩展 iframe 用不了宿主的 Tailwind class（现有 `sidebar.css` 的注释说明了这一点），`@agw/components` 的入口带有 `next-themes`、`sonner` 和 React Query 的 provider。组件层基于扩展已有的 `radix-ui` 依赖，样式只使用 `api.theme.apply()` 写入的主题变量，外观与宿主的 shadcn 组件一致。
6. **视图之间的刷新。** 扩展的各个视图同源，写操作成功后用 `BroadcastChannel` 通知其他视图重新读取（第 10.8 节）。

### 变更清单

**HTTP 接口**（路径前缀 `/api/files/repositories`）

| 变更 | 接口 | 说明 |
| --- | --- | --- |
| 【修改】 | `GET /api/files/repositories` | `WorkspaceRepository` 删除 `branches`、`remoteBranches` |
| 【新增】 | `GET /api/files/repositories/branches` | 分支列表 |
| 【新增】 | `GET /api/files/repositories/log` | 提交历史分页 |
| 【新增】 | `GET /api/files/repositories/commit` | 提交详情与改动文件 |
| 【新增】 | `GET /api/files/repositories/commit-diff` | 单个文件的 patch |
| 【新增】 | `GET /api/files/repositories/compare` | 分支对比 |
| 【修改】 | `GET /api/files/repositories/tree` | 参数 `branch` 改为 `ref`，支持提交 |
| 【修改】 | `GET /api/files/repositories/blob` | 参数 `branch` 改为 `ref`，支持提交 |
| 【新增】 | `POST /api/files/repositories/fetch` | fetch origin |
| 【新增】 | `POST /api/files/repositories/create-branch` | 新建分支，不检出 |
| 【修改】 | `POST /api/files/repositories/merge` | 任意来源合并到任意本地分支 |
| 【新增】 | `POST /api/files/repositories/rebase` | rebase 本地分支 |
| 【新增】 | `POST /api/files/repositories/cherry-pick` | cherry-pick 提交到本地分支 |
| 【删除】 | `POST /api/files/repositories/sync` | 由 fetch 与 `fastForward = only` 的 merge 组成 |

`GET changes`，`POST clone`、`feature`、`delete-feature`、`switch`、`restore` 不变。

**Server 代码**

| 变更 | 位置 | 内容 |
| --- | --- | --- |
| 【新增】 | `Agw.Files/Infrastructure/Git/GitCli.cs` | Git 进程调用、代理参数、标准输入、版本检查 |
| 【新增】 | `Agw.Files/Infrastructure/Git/RepositoryLayout.cs` | 从 `RepositoryWorkspace` 移出的目录与名称规则 |
| 【新增】 | `Agw.Files/Infrastructure/Git/GitRefs.cs` | 引用解析、检出位置、提交字段与引用标记的读取 |
| 【修改】 | `Agw.Files/Infrastructure/Git/RepositoryWorkspace.cs` | 改用上面三个类；删除 `MergeAsync`、`SyncAsync`；tree、blob 支持提交 |
| 【新增】 | `Agw.Files/Infrastructure/Git/RepositoryHistory.cs` | 分支列表、历史、提交详情、文件 patch、对比 |
| 【新增】 | `Agw.Files/Infrastructure/Git/RepositoryBranchOperations.cs` | fetch、新建分支、merge、cherry-pick、rebase |
| 【修改】 | `Agw.Files/Abstracts/IRepositoryWorkspace.cs` | 删除 `MergeAsync`、`SyncAsync`；`ListTreeAsync`、`ReadBlobAsync` 的 `branch` 改为 `reference`；`WorkspaceRepository` 删除 `Branches`、`RemoteBranches` |
| 【新增】 | `Agw.Files/Abstracts/IRepositoryHistory.cs` | 读取接口与结果记录 |
| 【新增】 | `Agw.Files/Abstracts/IRepositoryBranchOperations.cs` | 写入接口、`RepositoryFastForward`、`RepositoryBranchUpdate` |
| 【新增】 | `Agw.Files/Application/Files/RepositoryRootResolver.cs` | 从 `RepositoryWorkspaceAppService.ResolveRootAsync` 移出 |
| 【修改】 | `Agw.Files/Application/Files/RepositoryWorkspaceAppService.cs` | 删除 Merge、Sync；使用 `RepositoryRootResolver` |
| 【新增】 | `Agw.Files/Application/Files/RepositoryHistoryAppService.cs` | 解析 Project 根目录后调用 `IRepositoryHistory` |
| 【新增】 | `Agw.Files/Application/Files/RepositoryBranchOperationsAppService.cs` | 解析 Project 根目录后调用 `IRepositoryBranchOperations` |
| 【修改】 | `Agw.Files/Api/RepositoryWorkspaceController.cs` | 删除 `merge`、`sync`；tree、blob 使用 `ref` |
| 【新增】 | `Agw.Files/Api/RepositoryHistoryController.cs` | `branches`、`log`、`commit`、`commit-diff`、`compare` |
| 【新增】 | `Agw.Files/Api/RepositoryBranchOperationsController.cs` | `fetch`、`create-branch`、`merge`、`rebase`、`cherry-pick` |
| 【修改】 | `Agw.Files/Api/Dtos/RepositoryWorkspaceRequests.cs` | 删除 `WorktreeRequest`、`SyncRepositoryRequest`；新增 `FetchRepositoryRequest`、`CreateBranchRequest`、`MergeBranchRequest`、`RebaseBranchRequest`、`CherryPickRequest` |
| 【修改】 | `Agw.Files/DependencyInjection.cs` | 注册新增的类，均为 singleton |
| 【修改】 | `Agw.Shared/Exceptions/ErrorCodes.cs` | `RepositoryMergeConflict` 的消息改为通用描述；新增 `GitVersionUnsupported` |

**SDK 与 Desktop**（路径相对 `src/clients`）

| 变更 | 位置 | 内容 |
| --- | --- | --- |
| 【修改】 | `packages/extension-sdk/src/repositories.ts` | 新增类型与方法，删除 `sync`，`merge`、`tree`、`blob` 改参数 |
| 【修改】 | `packages/extension-sdk/src/sdk/api.ts` | 新方法对应的桥接调用名 |
| 【修改】 | `desktop/renderer/src/runtime/extensions/extension-bridge-broker.ts` | POST 与 GET 操作清单 |
| 【修改】 | `desktop/src/shared/extension-permission-descriptions.ts` | `project.repositories` 的说明 |
| 【修改】 | `desktop/renderer/src/runtime/extensions/extension-bridge.test.ts` | 权限检查覆盖新方法 |
| 【修改】 | `packages/api/openapi.json`、`packages/api/src/openapi.d.ts` | `pnpm gen:api` 重新生成 |

**扩展 `src/extensions/bare-repository`**

| 变更 | 位置 | 内容 |
| --- | --- | --- |
| 【修改】 | `manifest.json` | 新增主视图 `history`、`compare` |
| 【新增】 | `history.html`、`compare.html` | 两个主视图的入口 |
| 【修改】 | `vite.config.ts` | 新增两个入口 |
| 【修改】 | `package.json` | 新增依赖 `diff`、`lowlight`、`hast-util-to-jsx-runtime`、`@tanstack/react-virtual`、`react-resizable-panels` |
| 【新增】 | `src/ui/` | 组件层与样式（第 10.1 节） |
| 【新增】 | `src/git/graph.ts`、`diff-rows.ts`、`highlight.ts`、`time.ts` | 分支图、diff 行、高亮、时间格式（第 10.9 节） |
| 【新增】 | `src/history-view.tsx`、`src/compare-view.tsx` | History、Compare 主视图 |
| 【新增】 | `src/operation-dialogs.tsx` | Merge、Rebase、Cherry-pick、Update from remote、New branch 对话框 |
| 【修改】 | `src/sidebar.tsx`、`src/project-workspace.tsx`、`src/file-view.tsx`、`src/dialogs.tsx` | 按第 10 节重做 |
| 【删除】 | `src/base.css`、`src/sidebar.css`、`src/styles.css`、`src/file-view.css`、`src/select.tsx` | 由 `src/ui/` 取代 |
| 【修改】 | `README.md` | 新的界面与操作说明，Git 版本要求 |

**依赖与文档**

| 变更 | 位置 | 内容 |
| --- | --- | --- |
| 【修改】 | `src/pnpm-workspace.yaml` | catalog 增加 `react-resizable-panels: 4.13.1` |
| 【修改】 | `src/clients/packages/components/package.json` | `react-resizable-panels` 改为 `catalog:` |
| 【修改】 | `src/clients/desktop/README.md` | Bare Repository 一节的能力与方法清单 |
| 【修改】 | `src/clients/packages/extension-sdk/README.md` | 只读文件视图参数中的 `branch` 改为 `ref` |

### 留给实现的内容

- 具体像素、颜色取值、分支图曲线形状，以第 10.1 节的规范为基础调整。
- `src/ui/` 内的文件划分与内部组件命名。
- 私有辅助方法的命名，以及第“测试计划”列出用例之外的补充用例。

## 数据库设计

本方案不涉及数据库。

## 详细设计

### 【新增】1. Git 执行层

#### 1.1 类的划分

- 【新增】`GitCli`（singleton）：Git 进程调用。`RunAsync(directory, arguments, options, ct)` 返回 `BufferedCommandResult`；`RunCheckedAsync(...)` 在退出码非 0 时抛出 `AgwException`，默认错误码为 `RepositoryStateConflict`，消息为 `git <command> failed: <stderr> <stdout>`。`GitRunOptions` 包含 `ProxyUrl`、`StandardInput`、附加环境变量和失败时使用的错误码。固定参数沿用现有实现：`-c protocol.file.allow=never -c protocol.ext.allow=never`、`GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`；代理参数与校验沿用现有的 `ProxyArguments`。
- 【新增】`GitCli.RequireVersionAsync(Version minimum, ct)`：第一次调用时运行 `git version`，用正则 `^git version (\d+)\.(\d+)` 取主版本与次版本并在进程内缓存；低于要求时抛出 `GitVersionUnsupported`。merge 的非快进合并、cherry-pick、rebase 在内存计算前调用它，参数为 2.40。
- 【新增】`RepositoryLayout`（static）：从 `RepositoryWorkspace` 移出的目录规则，包括 `SafePath`、`HasRootRepository`、`RootRepositoryName`、`MainRelativePath`、`WorktreeRelativePath`、`ValidateName`、`MainPathAsync`、`WorktreePathAsync`、`RequireWorktreeRootAsync`、`HasGitPathAsync`、`ListDirectories`。`ProjectRelative(root, absolutePath)` 解析 Project 根目录的上级路径后计算相对路径（`""` 表示根目录）。检出位置在 Project 之外，或者从 Project 根目录开始经过符号链接时返回 null。
- 【新增】`GitRefs`：引用解析、检出位置、提交字段和引用标记的读取，由 `RepositoryWorkspace`、`RepositoryHistory`、`RepositoryBranchOperations` 共用。
- 【修改】`RepositoryWorkspace`：改用以上三个类；删除 `MergeAsync`、`SyncAsync`、`ResolveBranchAsync`、`FindCheckoutAsync`、`GitAsync`、`RunGitAsync`、`ProxyArguments`；`ReadRepositoryAsync` 不再读取分支列表。
- 【新增】`RepositoryHistory`、`RepositoryBranchOperations`：见第 2 至 7 节。`RepositoryBranchOperations` 注入 `ILogger<RepositoryBranchOperations>`。

#### 1.2 引用解析

`GitRefs.ResolveAsync(main, reference, ct)` 返回 `GitReference(Name, FullName, Kind, Commit)`，`Kind` 为 `LocalBranch`、`RemoteBranch` 或 `Commit`：

1. 值为空或以 `-` 开头：`InvalidParam`。
2. 值为 40 或 64 位小写十六进制：运行 `git rev-parse --verify --quiet <value>^{commit}`，失败时 `ResourceNotFound`；`Kind` 为 `Commit`，`FullName` 与 `Commit` 都是这个对象名。
3. 其他值依次检查 `refs/heads/<value>`、`refs/remotes/<value>`（`git show-ref --verify --quiet`，与现有 `ResolveBranchAsync` 相同），找到后用 `git rev-parse --verify <fullName>^{commit}` 读取提交；都不存在时 `ResourceNotFound`。

`GitRefs.ResolveLocalBranchAsync(main, name, ct)` 只接受第 3 步的 `refs/heads/`，用于目标分支。

#### 1.3 检出位置

`GitRefs.ReadCheckoutAsync(root, main, branch, ct)` 运行 `git for-each-ref --format=%(worktreepath) refs/heads/<branch>`：

- 输出为空：未检出。
- 输出路径经 `RepositoryLayout.ProjectRelative` 得到相对路径：在 Project 内检出。
- `ProjectRelative` 返回 null：在 Project 外检出。
- worktree 目录缺失时保留 Git 登记的检出位置，更新分支时返回 `RepositoryStateConflict`，并提示目录缺失。

【修改】`ListTreeAsync`、`ListChangesAsync` 改用这个方法确定检出位置，取代遍历 `.worktrees` 的 `FindCheckoutAsync`。Project 内用其他工具创建的 worktree 因此也按磁盘内容显示。

#### 1.4 提交字段与引用标记

`GitRefs.ReadCommitsAsync(main, arguments, ct)` 在 `git log -z` 的参数后加上 `--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s`，按 NUL 分隔后每 9 个字段组成一个 `RepositoryCommit`。对比需要的 `%m` 作为可选的前置字段。时间用 `DateTimeOffset.Parse(value, CultureInfo.InvariantCulture)` 读取，保留提交自身的时区偏移，客户端转换为本地时间。

`GitRefs.ReadDecorationsAsync(main, ct)` 运行 `git for-each-ref --format=%(objectname)%00%(*objectname)%00%(refname) refs/heads refs/remotes refs/tags`。annotated tag 取 `%(*objectname)`（解引用后的提交），其他取 `%(objectname)`；跳过 `refs/remotes/<remote>/HEAD`。结果为“提交对象名 → `RepositoryRef[]`”，`RepositoryRef.Kind` 为 `local`、`remote` 或 `tag`。

### 【新增】2. 分支列表

`IRepositoryHistory.ListBranchesAsync(root, repository, ct)` 返回 `RepositoryBranchList(DefaultBranch, Local, Remote)`，一次 Git 调用：

```text
git for-each-ref --format=%(refname)%00%(objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(worktreepath)%00%(committerdate:iso-strict)%00%(subject) refs/heads refs/remotes
```

- 跳过 `refs/remotes/<remote>/HEAD`。
- `upstream:track,nobracket` 的取值为空（与上游一致）、`ahead N`、`behind M`、`ahead N, behind M` 或 `gone`。有上游时 `Ahead`、`Behind` 为对应数字，缺省为 0；`gone` 时 `UpstreamGone = true`，`Ahead`、`Behind` 为 null；没有上游时三者分别为 null、null、false。
- `Checkout` 为 Project 内的相对路径，`CheckedOutOutsideProject` 标记 Project 外的检出位置。
- `DefaultBranch` 沿用现有的 `DefaultBranchAsync`。
- 排序：本地分支依次为默认分支、已检出的分支、其他分支，同组按名称（忽略大小写）；远程跟踪分支按名称。

### 【新增】3. 提交历史

`ReadLogAsync(root, repository, reference, skip, limit, ct)` 返回 `RepositoryLog(Head, Commits, HasMore)`：

1. 解析 `reference` 得到 `Head`。
2. 运行 `git log -z --date-order --skip=<skip> --max-count=<limit + 1> <Head> --`，字段同第 1.4 节。
3. 多读的一条决定 `HasMore`，返回前移除。
4. 用 `ReadDecorationsAsync` 为每个提交加上 `Refs`。

规则：

- `skip ≥ 0`，`1 ≤ limit ≤ 500`，`limit` 缺省为 200，超出范围返回 `InvalidParam`。
- 第一页传分支名，后续页传第一页返回的 `Head`，因此分支在翻页期间移动时，已加载的列表仍属于同一段历史。界面在分支移动后提示刷新（第 10.3 节）。
- `--date-order` 保证子提交排在父提交之前，分支图依赖这个顺序；同时按提交时间排列。

### 【新增】4. 提交详情与文件 patch

#### 4.1 提交详情

`ReadCommitAsync(root, repository, commit, ct)` 返回 `RepositoryCommitDetail(Commit, Message, Base, Files, FilesTruncated)`：

- `commit` 接受第 1.2 节中的完整对象名；`commit-diff` 使用同一规则。
- `Message` 通过 `git log -1 --pretty=format:%B <commit> --` 读取，展示时去掉末尾换行。
- `Base`：第一个父提交，root 提交为 null。merge 提交只与第一个父提交对比，界面写明 “Compared with first parent `<short>`”。
- `Files`：`git diff-tree -r -z -M --name-status <Base> <commit> --` 与 `git diff-tree -r -z -M --numstat <Base> <commit> --`；root 提交使用 `--root <commit> --`。状态 `A`、`M`、`D`、`R<score>`、`C<score>`、`T` 分别对应 `added`、`modified`、`deleted`、`renamed`、`copied`、`typeChanged`，后两种带 `OldPath`。numstat 为 `-` 时是二进制文件，`Additions`、`Deletions` 为 null。
- 按路径（ordinal）排序，超过 5000 个文件时截断并设置 `FilesTruncated`。

#### 4.2 单个文件的 patch

`ReadCommitDiffAsync(root, repository, commit, path, oldPath, ct)` 返回 `RepositoryFileDiff(Base, IsBinary, TooLarge, Patch)`：

- pathspec 为 `-- <oldPath> <path>`（没有 `oldPath` 时只有 `path`），全部命令带 `--literal-pathspecs`。
- `git diff-tree -r -z -M --numstat` 取这个文件的统计；没有输出时返回 `ResourceNotFound`；值为 `-` 时 `IsBinary = true`，不读取 patch。
- `git diff-tree -r -M -p --no-color --no-ext-diff --no-textconv --unified=3 <Base> <commit> -- ...` 读取 patch；root 提交改为 `--root <commit>`。输出超过 2 MiB 时 `TooLarge = true`，`Patch` 为 null。

### 【修改】5. 提交的文件树与文件内容

- `ListTreeAsync(root, repository, reference, path, ct)`、`ReadBlobAsync(root, repository, reference, path, ct)` 按第 1.2 节解析 `reference`。
- `Kind = LocalBranch` 且在 Project 内检出时，tree 读取磁盘（现有行为）；其他情况读取提交的 tree：`git ls-tree -z <commit>`。
- blob 始终读取提交中的内容（`git cat-file` 作用于 `<commit>:<path>`），二进制与 2 MiB 上限的处理不变。
- `RepositoryTree.Checkout` 的含义不变。

### 【新增】6. 分支对比

`CompareAsync(root, repository, left, right, ct)` 返回 `RepositoryCompare(Left, Right, MergeBase)`，`Left`、`Right` 为 `RepositoryCompareSide(Ref, Head, Count, Commits, Truncated)`：

1. 解析 `left`、`right`，得到 `l`、`r`。
2. `git merge-base l r`：退出码 1 且没有输出时两侧没有共同祖先，`MergeBase` 为 null；否则用 `ReadCommitsAsync` 读取这个提交。
3. `git rev-list --left-right --count l...r` 得到两侧的 `Count`。
4. `git log -z --left-only --cherry-mark --date-order --max-count=1001 l...r` 与 `--right-only` 的同样命令分别读取两侧，前置字段 `%m` 为 `=` 时 `Equivalent = true`（已验证：`--left-only`、`--right-only` 与 `--cherry-mark` 同时使用时，等价提交仍在各自一侧，标记为 `=`）。
5. 超过 1000 个提交时截断并设置 `Truncated`。

### 【新增】7. 不检出目标分支的分支操作

#### 7.1 执行流程

```mermaid
flowchart TD
  L["Acquire the Project lock"] --> T["Resolve target as a local branch and read its commit (old)"]
  T --> S["Resolve source, upstream or commits"]
  S --> C["Compute new commits in memory with merge-tree and commit-tree"]
  C -->|"conflict"| X["RepositoryMergeConflict, nothing changed"]
  C -->|"nothing to apply"| U["Return before = after"]
  C -->|"new commit"| W{"Where is target checked out?"}
  W -->|"nowhere"| F["Verify target still at old, then git branch -f target new"]
  W -->|"inside the Project at W"| G["Verify HEAD of W = old, then git switch -C target new in W"]
  W -->|"outside the Project"| Y["RepositoryStateConflict"]
  F -->|"used by a worktree, e.g. rebase in progress"| Y
  G -->|"local changes conflict or operation in progress"| Y
  F --> OK["Log and return RepositoryBranchUpdate"]
  G --> OK
```

- 返回值 `RepositoryBranchUpdate(Branch, Before, After, Created)`：`Before`、`After` 为移动前后的提交，相同时表示已经是最新；`Created` 为新建的提交（merge 提交、cherry-pick 或 rebase 生成的提交），快进时为空。
- 计算阶段传入请求的 `CancellationToken`；应用阶段使用 `CancellationToken.None`，避免取消请求打断 `git switch -C`。
- 冲突或错误时已写入对象库的对象不被引用，由 Git 的 gc 清理。
- 应用成功后写日志：`Updated branch {Branch} of {Repository} by {Operation} from {Before} to {After}`。

#### 7.2 应用规则

- **未检出**：先用 `git rev-parse --verify refs/heads/<target>` 核对分支仍为 `old`，不一致时返回 `RepositoryStateConflict`（“Branch {target} changed while the operation was running. Reload and try again.”）。然后运行 `git branch -f <target> <new>`。Git 拒绝时（分支被某个 worktree 使用，包括 rebase、bisect 进行中）返回 `RepositoryStateConflict` 并附上 Git 的消息。`<new>` 是提交对象名，不改变分支的上游配置。reflog 为 Git 的 `branch: Reset to <new>`。
- **在 Project 内的 worktree `W` 中检出**：
  1. 确认 `W` 属于同一仓库，`HEAD` 指向目标分支，提交仍为 `old`。
  2. 在 `W` 中执行 `git switch --no-guess --no-recurse-submodules --no-overwrite-ignore -C <target> <new>`，并禁用 post-checkout hook。Git 通过 two-way merge 更新暂存区与工作目录，保留无关文件的本地改动、分支上游配置和原有的 reflog 行为。
  3. Git 判断暂存区与工作目录能否更新。已有暂存内容与新提交一致时可以更新。有本地改动会丢失、未跟踪文件（含忽略文件）会被覆盖，或正在进行其他 Git 操作时，返回 `RepositoryStateConflict` 并附上 Git 的消息，前缀为 “Cannot update {target} in {W}.”。
- **在 Project 外检出**：返回 `RepositoryStateConflict`：“Branch {target} is checked out outside the Project.”

#### 7.3 merge

请求：`target`（本地分支）、`source`（任意引用）、`fastForward`（`allow`、`never`、`only`，必填）、`message`（可选）。

1. `old` 为目标分支的提交，`src` 为来源的提交。
2. `git merge-base --is-ancestor src old` 成立：已经是最新，返回 `Before = After`。
3. `git merge-base --is-ancestor old src` 成立（可以快进）：`allow`、`only` 时 `new = src`；`never` 时生成 merge 提交，tree 为 `src^{tree}`，父提交为 `old`、`src`。
4. 其他情况（两侧分叉）：`only` 返回 `RepositoryStateConflict`：“{target} and {source} have diverged. Merge or rebase instead.”；`allow`、`never` 运行 `git merge-tree --write-tree --name-only -z --no-messages old src`。退出码 0 时第一个字段是 tree；退出码 1 时后续字段是冲突文件，返回 `RepositoryMergeConflict`：“Merging {source} into {target} conflicts in: {files}. Nothing was changed.”；其他退出码按失败处理。
5. 默认 message 与 Git 相同：本地分支为 `Merge branch '{source}' into {target}`，远程跟踪分支为 `Merge remote-tracking branch '{source}' into {target}`，提交为 `Merge commit '{前 12 位}' into {target}`。
6. `git commit-tree <tree> -p <old> -p <src> [-S] -F -`，message 从标准输入传入。`git config --type=bool --default false --get commit.gpgSign` 为 true 时加 `-S`。author 与 committer 使用 Server 的 Git 配置，没有配置时 Git 的错误原样返回。
7. 按第 7.2 节应用。

#### 7.4 cherry-pick

请求：`target`、`commits`（1 至 200 个完整对象名，按应用顺序排列）。

1. 读取每个提交；有多个父提交时返回 `InvalidParam`：“Merge commits cannot be cherry-picked: {short}.”
2. `tip = old`，按顺序处理每个提交 `c`：
   - `base` 为 `c` 的父提交。root 提交没有父提交，`base` 为一个只含空 tree 的无父提交：先用 `git hash-object -w -t tree --stdin`（标准输入为空，SHA-1 与 SHA-256 仓库都适用）得到空 tree，再用 `git commit-tree <空 tree> -m "empty base"` 生成提交。Git 2.45 之前的 `--merge-base` 只接受提交，这个提交不被任何引用指向，由 gc 清理；同一次请求中复用。
   - `git merge-tree --write-tree --name-only -z --no-messages --merge-base <base> <tip> <c>`；冲突时返回 `RepositoryMergeConflict`：“Cherry-picking {short} {subject} onto {target} conflicts in: {files}. Nothing was changed.”
   - 得到的 tree 等于 `tip^{tree}` 时返回 `RepositoryStateConflict`：“{short} {subject} is already applied to {target}. Nothing was changed.”，与 `git cherry-pick` 遇到空提交时停止一致。
   - 用 `git log -1 --format=%an%x00%ae%x00%ad --date=raw <c> --` 读取作者信息，设置 `GIT_AUTHOR_NAME`、`GIT_AUTHOR_EMAIL`、`GIT_AUTHOR_DATE`。用 `git log -1 --pretty=format:%B <c> --` 读取原提交信息，将完整输出交给 `git commit-tree <tree> -p <tip> [-S] -F -`，得到新的 `tip`。
3. 按第 7.2 节应用 `tip`。

#### 7.5 rebase

请求：`target`、`upstream`（任意引用）。

1. `old` 为目标分支的提交，`u` 为上游的提交。
2. `old` 是 `u` 的祖先：快进，`new = u`。
3. `u` 是 `old` 的祖先并且 `git rev-list --merges u..old` 没有输出：已经是最新。`u..old` 中有 merge 提交时继续第 4 步，结果为线性历史，与 `git rebase` 的判断（`is_linear_history`）一致。
4. 用 `git rev-list --topo-order --reverse --right-only --cherry-pick --no-merges u...old --` 列出需要重放的提交。按父提交先于子提交的顺序重放，跳过 merge 提交和上游已有的等价提交。
5. `tip = u`，逐个按第 7.4 节第 2 步计算，区别有两点：tree 等于 `tip^{tree}` 的提交被丢弃，与 `git rebase` 默认的 `--empty=drop` 一致；冲突消息为 “Rebasing {target} onto {upstream} stopped at {short} {subject}: conflicts in {files}. Nothing was changed.”
6. 按第 7.2 节应用。新提交不是 `old` 的后代，`git branch -f` 与 `git switch -C` 都能处理。

#### 7.6 新建分支

请求：`name`、`startPoint`（任意引用）。

1. 获取锁；`git check-ref-format --branch <name>` 失败返回 `InvalidParam`；`refs/heads/<name>` 已存在返回 `RepositoryStateConflict`。
2. 解析 `startPoint` 并传入其 `FullName`。远程跟踪分支使用 `git branch --track` 设置上游，本地分支和提交使用 `git branch --no-track`。
3. 不检出新分支，不改动任何 worktree，返回 `RepositoryBranchList`。

#### 7.7 fetch

请求：`repository`、`proxyUrl`。获取锁，在主工作副本中运行 `git fetch --prune origin`，代理参数沿用现有实现；失败返回 `GitRemoteOperationFailed`；请求取消时结束 Git 进程。返回 `RepositoryBranchList`。

#### 7.8 从远程更新

“从远程更新”由客户端组合 fetch、compare 与 merge 或 rebase：

```mermaid
sequenceDiagram
  actor U as User
  participant D as Update dialog
  participant S as Server
  U->>D: Update A from remote
  D->>S: POST fetch (proxyUrl)
  S-->>D: RepositoryBranchList
  D->>S: GET compare (left = A, right = origin/A)
  S-->>D: counts and commits of both sides
  U->>D: Fast-forward only, Merge or Rebase
  alt Fast-forward only or Merge
    D->>S: POST merge (target = A, source = origin/A, fastForward = only or allow)
  else Rebase
    D->>S: POST rebase (target = A, upstream = origin/A)
  end
  S-->>D: RepositoryBranchUpdate
  D->>D: notify and broadcast refs-changed
```

- 远程分支的默认值依次为 A 的上游、`origin/A`；都不存在时由用户选择。用户也可以选择任意远程跟踪分支，例如 `origin/B`。
- A 没有本地独有的提交时默认选 Fast-forward only；两侧分叉时 Fast-forward only 不可用并显示原因，用户在 Merge 与 Rebase 中选择一项后才能提交。

### 【修改】8. 现有工作区操作的调整

- **feature 的 Merge**：客户端调用 `merge(target = 默认分支, source = feature 分支, fastForward = never)`，默认 message 为 `Merge branch '<feature>' into <default>`。默认分支未检出时只移动分支；在主工作副本中检出时按第 7.2 节更新主工作副本，主工作副本中与合并无关的本地改动保留。worktree 处于分离 HEAD 或相对默认分支没有新提交（`ahead = 0`）时按钮不可用；worktree 有未提交改动时，对话框提示这些改动不会被合并，不阻止操作。
- **Sync**：客户端依次调用 `fetch` 与 `merge(target = 默认分支, source = origin/<默认分支>, fastForward = only)`。`origin/<默认分支>` 不存在时按钮不可用。**Sync all** 逐个仓库执行，遇到第一个失败时停止（现有行为）。
- Merge 与 Sync 不再要求主工作副本处于默认分支。Restore 仍用于把主工作副本切回默认分支，行为不变。
- 【删除】`RepositoryWorkspaceState` 中 `WorkspaceRepository.Branches`、`RemoteBranches`；Switch 对话框改为读取 `branches` 接口。
- 【修改】`ErrorCodes.RepositoryMergeConflict`（`409_0026`）的消息改为 “The changes conflict. Nothing was changed.”，用于 merge、cherry-pick、rebase 的冲突。
- 【新增】`ErrorCodes.GitVersionUnsupported`（`501_0008`，`HttpStatusCode.NotImplemented`）：“Git 2.40 or later is required on the Server for this operation.”

### 【修改】9. SDK 与 Desktop 桥接

`RepositoryWorkspaceApi`（`packages/extension-sdk/src/repositories.ts`）：

| 变更 | 方法 | 桥接调用名 | HTTP |
| --- | --- | --- | --- |
| 【新增】 | `branches({ projectId, repository })` | `repositories.branches` | GET `branches` |
| 【新增】 | `log({ projectId, repository, ref, skip?, limit? })` | `repositories.log` | GET `log` |
| 【新增】 | `commit({ projectId, repository, commit })` | `repositories.commit` | GET `commit` |
| 【新增】 | `commitDiff({ projectId, repository, commit, path, oldPath? })` | `repositories.commit-diff` | GET `commit-diff` |
| 【新增】 | `compare({ projectId, repository, left, right })` | `repositories.compare` | GET `compare` |
| 【修改】 | `tree({ projectId, repository, ref, path? })` | `repositories.tree` | GET `tree` |
| 【修改】 | `blob({ projectId, repository, ref, path })` | `repositories.blob` | GET `blob` |
| 【新增】 | `fetch({ projectId, repository, proxyUrl? }, { signal? })` | `repositories.fetch` | POST `fetch` |
| 【新增】 | `createBranch({ projectId, repository, name, startPoint })` | `repositories.create-branch` | POST `create-branch` |
| 【修改】 | `merge({ projectId, repository, target, source, fastForward, message? })` | `repositories.merge` | POST `merge` |
| 【新增】 | `rebase({ projectId, repository, target, upstream })` | `repositories.rebase` | POST `rebase` |
| 【新增】 | `cherryPick({ projectId, repository, target, commits })` | `repositories.cherry-pick` | POST `cherry-pick` |
| 【删除】 | `sync(...)` | `repositories.sync` | POST `sync` |

- `extension-bridge-broker.ts` 的 POST 清单为 `clone`、`feature`、`delete-feature`、`switch`、`restore`、`fetch`、`create-branch`、`merge`、`rebase`、`cherry-pick`；GET 清单为 `tree`、`changes`、`blob`、`branches`、`log`、`commit`、`commit-diff`、`compare`。`fetch` 与 `clone` 一样把 `signal` 传给请求。
- `project.repositories` 的说明改为：“Clone repositories, create worktrees and branches, browse history, and merge, rebase or cherry-pick between branches in your Projects.”
- 扩展声明 `clipboard.write` 权限，用于复制分支名、提交号和提交信息。
- 新类型与 Server 记录一一对应，字段名使用 camelCase，时间为 RFC 3339 字符串。

### 【修改】10. 扩展界面

#### 10.1 组件层与视觉规范

【新增】`src/ui/` 提供以下组件，基于 `radix-ui`、`react-resizable-panels`、`@tanstack/react-virtual` 与 `lucide-react`：

- `Button`（default、primary、ghost、destructive；高度 28 px 与 32 px）、`IconButton`（必须带 `aria-label`，配 Tooltip）。
- `Badge`（neutral、primary、success、warning、danger、outline）与用于分支和 tag 的 `RefChip`。
- `Tabs`：侧边栏使用分段按钮样式，详情区使用下划线样式。
- `Menu`：radix `DropdownMenu` 与 `ContextMenu` 共用菜单项样式，支持分隔线、子菜单和禁用原因。
- `Dialog`（radix Dialog，宽度 420 px 与 560 px）、`Popover`、`Tooltip`（延迟 400 ms）。
- `RefPicker`：Popover 加过滤输入框，分组列出 Local 与 Remote，支持上下键、Enter、Esc；已检出的分支带位置说明。
- `Select`（替换现有 `select.tsx`）、`TextField`、`TextArea`、`RadioGroup`、`Checkbox`。
- `SplitPane`：基于 `react-resizable-panels`，尺寸按视图保存在 `localStorage`。
- `VirtualList`：基于 `@tanstack/react-virtual`，用于提交列表、文件列表、diff 行和代码行。
- `Skeleton`、`EmptyState`（图标、标题、说明、操作按钮）、`InlineAlert`（error、warning、info，可带重试）、`Spinner`、`Avatar`（作者姓名首字母，颜色由邮箱的散列值从分支图色板中选取）。

视觉规范：

- 颜色只使用主题变量（`--background`、`--foreground`、`--muted`、`--muted-foreground`、`--accent`、`--primary`、`--border`、`--ring`、`--destructive`、`--popover`、`--card`、`--radius`）与下面的扩展变量；深色主题由 `api.theme.apply()` 设置的 `dark` class 切换。
- 扩展变量：
  - 状态色 `--repo-added`（亮 `#16a34a` / 暗 `#4ade80`）、`--repo-deleted`（`var(--destructive)`）、`--repo-modified`（`#d97706` / `#fbbf24`）、`--repo-renamed`（`#2563eb` / `#60a5fa`）、`--repo-conflicted`（`var(--destructive)`）。
  - diff 背景：新增行 `color-mix(in srgb, var(--repo-added) 12%, transparent)`，删除行同样使用 `--repo-deleted`；行号栏使用 18%。
  - 分支图色板 `--graph-1` 至 `--graph-8`：亮色为 `#3b82f6`、`#10b981`、`#f59e0b`、`#f43f5e`、`#8b5cf6`、`#06b6d4`、`#f97316`、`#84cc16`，暗色使用对应的 400 色阶。
  - 语法高亮的 `.hljs-*` 颜色分亮暗两套。
- 字号：说明文字 12 px，列表与代码 13 px，正文 14 px，提交详情标题 16 px；行高：侧边栏行 26 px，提交行 30 px，diff 与代码行 20 px。
- 交互：所有可点击元素（按钮、图标按钮、菜单项、Select 选项、Tab、树节点、分支行、提交行、文件行、复选框、单选框及其文字、链接、可点击的 chip）使用 `cursor: pointer`；禁用元素使用 `cursor: not-allowed`，并在 Tooltip 中说明原因。悬停使用 `--accent` 背景；选中使用 `color-mix(in srgb, var(--primary) 12%, transparent)` 背景加左侧 2 px 的 `--primary` 指示条；键盘焦点使用 `--ring` 的 `:focus-visible` 外框。
- 状态：首次加载显示 Skeleton；刷新时保留已有数据；操作中的按钮显示 Spinner；错误用 `InlineAlert` 显示 Server 返回的消息；成功用 `api.ui.notify({ type: "success" })`。
- 界面文字使用英文，与 Desktop 一致。

#### 10.2 侧边栏 Repositories

```mermaid
block-beta
  columns 1
  head["Repository picker | Fetch | New menu | More menu"]
  tabs["Branches | Files | Changes 3"]
  filter["Filter branches"]
  wt["WORKTREES: main, main checkout, behind 2 | 251129-login, .worktrees/251129-login, ahead 3, dirty"]
  local["LOCAL: A ahead 1 | B | release-1.2 gone"]
  remote["REMOTE origin: A | B | main"]
```

- **标题栏**：仓库选择（仓库名、当前分支、未提交改动的圆点）；Fetch 图标按钮（fetch origin，进行中显示 Spinner）；New 菜单（New branch…、New feature…、Clone repository…，Project 根目录本身是仓库时 Clone 不可用）；More 菜单（Manage repositories、Proxy settings、Refresh）。
- **Branches 页**：过滤输入框，下面三个可折叠的分组，标题带数量：
  - Worktrees：主工作副本与本仓库的 feature worktree。行内为位置图标（主工作副本 `Home`，feature `FolderGit2`）、分支名（分离 HEAD 显示 `detached HEAD`）、灰色的位置文字，右侧为相对上游的 ahead/behind（只显示非 0 的值，`↑n`、`↓m`）与未提交改动圆点。feature 名称来自 `RepositoryWorkspaceState.Features`，按路径与分支列表的 `Checkout` 对应。
  - Local：未检出的本地分支，右侧为 ahead/behind，上游已删除时显示 `gone`；默认分支带 `default` 标记。Tooltip 显示最新提交的标题与时间。
  - Remote：按远程名分组，只显示去掉远程前缀的名称。
- **分支行的操作**：单击选中分支（Files、Changes 页随之切换），并以预览标签打开 History；双击以固定标签打开 History。悬停时出现 `⋯` 按钮，右键打开同一个菜单：
  - 本地分支 X：Show history、Compare with…、Update from remote…、Merge into X…、Rebase X onto…、New branch from X…、Copy branch name。feature worktree 的分支增加 Merge into {默认分支}…、Switch branch…；离开默认分支的主工作副本增加 Restore {默认分支}。
  - 远程跟踪分支 origin/Y：Show history、Compare with…、Merge origin/Y into…、New branch from origin/Y…、Copy branch name。
  - Compare with… 打开 Compare 视图，左侧为该分支，右侧默认为其上游，没有上游时为默认分支。
- **Files 页**：顶部一行说明当前位置：“On disk · {Checkout}” 或 “Committed tree · read-only”。文件树沿用现有的读取方式与打开方式，使用新的行样式与状态颜色。
- **Changes 页**：未提交改动的列表，行内为状态字母、文件名与灰色目录，点击在 Desktop 的 File 视图中打开（现有行为）。
- **刷新**：侧边栏可见时每 5 秒读取一次 state、所选仓库的 `branches` 与所选分支的 `changes`（现有间隔）。

#### 10.3 History 主视图

```mermaid
block-beta
  columns 3
  toolbar["Ref picker | 200 commits loaded | Compare | Fetch | Refresh"]:3
  banner["Banner when the branch moved: A has new commits, Reload"]:3
  list["Commit list: Graph | Description with ref chips | Author | Date | Commit"]:3
  header["Commit header: subject, message, author, committer, hash, parents"]:3
  dtabs["Changes 12 | File tree"]:3
  files["Changed files: status, path, additions and deletions"] diff["Diff: unified or split, line numbers, highlighting"]:2
```

- **标签**：主视图 `history`，`retainContextWhenHidden: true`。每个仓库一个标签，key 由 `history` 与仓库名散列得到，标题为 `{repository} · History`。参数 `{ repository, ref, commit? }`；已打开时 `onShow` 切换到新的 `ref`，有 `commit` 时选中这个提交。
- **工具栏**：`RefPicker`（引用为提交时显示前 7 位）；已加载的提交数；Compare 按钮（左侧为当前引用）；Fetch；Refresh。
- **提交列表**（`VirtualList`，行高 30 px，表头固定）：
  - Graph：宽度为分支数乘以 14 px，最小 28 px，最大 168 px，超出部分渐隐；绘制方式见第 10.9 节。
  - Description：引用标记在前，提交标题在后。本地分支用 primary 色调加 `GitBranch` 图标，已检出的分支在图标后加一个填充色圆点；远程跟踪分支用 outline 加 `Cloud` 图标；tag 用 warning 色调加 `Tag` 图标。最多显示 3 个标记，其余显示 `+n`，Tooltip 中列出全部。
  - Author：`Avatar` 加作者名。
  - Date：7 天内显示相对时间（`Intl.RelativeTimeFormat`），否则显示本地日期 `yyyy-MM-dd`；Tooltip 显示带时区偏移的完整本地时间。
  - Commit：前 7 位，等宽字体，悬停出现复制按钮。
  - 滚动到距离末尾 30 行以内且 `hasMore` 时读取下一页（`ref = head`，`skip = 已加载数量`）；末尾一行显示 Loading… 或 End of history。
- **选择**：单击选中；Cmd/Ctrl + 单击切换选中；Shift + 单击选中范围；上下键移动；Esc 清除。右键菜单：Cherry-pick to…（选中的提交都不是 merge 提交时可用）、New branch from this commit…、Copy commit hash、Copy message。
- **详情区**（`SplitPane`，与列表上下分布）：
  - 未选中：EmptyState “Select a commit to see its changes”。
  - 多选：显示选中数量与 Cherry-pick to…、Copy hashes。
  - 单选：标题（16 px）、引用标记、完整 message（超过 6 行时折叠并提供 Show more）、作者与作者时间、committer 与提交时间（与作者不同时显示）、完整提交号与复制按钮、父提交链接（列表中已加载时选中它，否则在当前标签以该提交为 `ref` 打开）。
  - Changes 页：左侧文件列表（过滤框；行内为状态字母、文件名、灰色目录、`+a −d`）；右侧 diff 面板：标题行显示路径（重命名时为 `old → new`）、状态、增删行数、Unified/Split 切换（保存在 `localStorage`）、Open file（以该提交打开 Repository File 视图，删除的文件不可用）、上一个与下一个文件。diff 内容按第 10.9 节生成；二进制、过大、没有文字改动分别显示说明；merge 提交在顶部写明 “Compared with first parent {short}”。
  - File tree 页：左侧为 `tree(ref = 提交)` 的懒加载文件树，右侧为所选文件带行号与语法高亮的内容，提供 Open in tab。
- **分支移动提示**：视图可见时每 5 秒读取一次 `branches`。当前引用是分支且提交与已加载的 `head` 不同时显示横幅 “{ref} has moved. Reload”；本视图自己发起的操作完成后直接刷新。

#### 10.4 Compare 主视图

```mermaid
block-beta
  columns 2
  toolbar["Left picker | Swap | Right picker | Hide equivalent | Fetch | Refresh"]:2
  summary["Common ancestor with date and subject | left count | right count | equivalent count"]:2
  left["Only in A: date, author, message, hash"] right["Only in origin/B: date, author, message, hash"]
  bar["Selection bar: Cherry-pick 2 commits to A | Show in history"]:2
```

- **标签**：主视图 `compare`，`retainContextWhenHidden: true`。key 由 `compare`、仓库名、左右引用散列得到，标题为 `{left} ↔ {right}`（超出 100 字符时截短）。参数 `{ repository, left, right }`。
- History 与 Compare 的每次显式打开都附带新的 `openRequestId`。同一标签重新显示时沿用这个编号，视图保留当前引用、选择和分页。
- **工具栏**：左右两个 `RefPicker`、交换按钮、Hide equivalent 复选框（保存在 `localStorage`）、Fetch、Refresh。
- **摘要**：共同祖先的提交号、标题与本地时间，点击在 History 中打开；没有共同祖先时显示 “No common ancestor”。三个数字：`{left}` 独有的提交数、`{right}` 独有的提交数、等价提交数。
- **两列**：标题 “Only in {left} · N”、“Only in {right} · M”。行内为本地时间 `yyyy-MM-dd HH:mm`、`Avatar` 与作者、提交标题、前 7 位提交号。等价提交显示 `=` 标记并降低文字对比度，Tooltip 为 “The same change is also on {other}”。超过 1000 个提交时列尾显示 “Showing the newest 1000 of N commits”。
- **选择与操作**：在一列中单选或多选（同 History 的规则）；双击在 History 中打开该提交。选中后出现操作栏：Cherry-pick N to {other}（另一侧是本地分支时可用；按从旧到新的顺序提交，等价提交不计入）和 Show in history。

#### 10.5 操作对话框

全部对话框使用 `Dialog` 组件，包括现有的 Clone、New feature、Switch。分支操作的对话框都包含一个 “What will happen” 区域，内容来自 `branches` 与 `compare`：

- 目标分支未检出：“{target} is not checked out. Only the branch moves; no files change.”
- 在 Project 内检出：“{target} is checked out at {Checkout}. Files there are updated; local changes to other files are kept.”
- 在 Project 外检出：显示错误，提交按钮不可用。

各对话框：

- **Merge**：Into（只列本地分支）、From（任意引用）、模式单选：Create a merge commit（`never`）、Fast-forward when possible（`allow`）、Fast-forward only（`only`）。From 为本地分支时默认 `never`，其他情况默认 `allow`。Message 输入框预填第 7.3 节的默认值，结果为快进时隐藏。预览：`compare(left = target, right = source)` 的右侧数量与前 5 个提交标题；右侧为 0 时显示 “Already up to date”，提交按钮不可用；两侧分叉且选择 `only` 时提交按钮不可用并说明原因。
- **Rebase**：Branch（本地分支）、Onto（任意引用）。预览：`compare(left = upstream, right = target)` 右侧中非等价、非 merge 的提交数为将要重放的数量，同时列出跳过的等价提交数与丢弃的 merge 提交数；提示 “Rebasing rewrites the commits of {target}. If it was pushed, pushing it again needs a force push.”
- **Cherry-pick**：按应用顺序（从旧到新）列出提交；Target 为本地分支，默认值为本仓库上次使用的目标（`localStorage`），没有时为默认分支。
- **Update from remote**：第 7.8 节的流程。打开时立即 fetch（可取消），完成后显示两侧数量与模式选择。
- **New branch**：Name 与 Start point（`RefPicker`，或从提交菜单打开时固定显示该提交）；说明 “The new branch is not checked out.”。创建后在侧边栏选中它。

提交按钮在请求期间显示 Spinner；Server 返回的错误显示在对话框内；成功后关闭对话框，通知结果（例如 “Merged origin/B into A (1 new commit)”、“A is already up to date with origin/A”），并广播刷新。

#### 10.6 管理视图 Bare Repository

- 页面结构不变：左侧导航为 Main checkouts、Features（每个 feature 一项）、Proxy；右侧为卡片列表。全部改用组件层。
- Main checkouts 的仓库行：默认分支、相对上游的 ahead/behind、未提交改动；操作为 Sync（第 8 节）、History，离开默认分支时增加 Restore。Sync all 在卡片标题栏。
- Feature 的仓库行：分支、相对默认分支的 ahead/behind、未提交改动；操作为 Switch、Merge（打开预填的 Merge 对话框）、History。
- Clone、New feature、Delete feature、Proxy 的流程不变。

#### 10.7 只读文件视图 Repository File

- 参数改为 `{ repository, ref, path }`，`ref` 可以是分支或提交；标签 key 由 `[repository, ref, path]` 散列得到（修改 `repositoryFileTabOptions` 的字段名）。
- 标题栏：文件名、灰色路径、引用标记（分支名或提交前 7 位）、Read-only 标记、文件大小。
- 内容：`VirtualList` 渲染带行号与语法高亮的代码；二进制与过大文件显示说明（现有规则）。

#### 10.8 视图之间的刷新

- 频道名 `bare-repository:{serverId}:{projectId}`，消息 `{ type: "refs-changed", repository: string, selectBranch?: string }`。创建分支时保存侧边栏选择，并用 `selectBranch` 更新已打开的侧边栏。
- 以下操作成功后发送：clone、feature 的创建与删除、switch、restore、fetch、create-branch、merge、rebase、cherry-pick。
- 侧边栏与管理视图收到后重新读取 state 与 `branches`；History 收到后重新读取 `branches`，当前分支移动时显示第 10.3 节的横幅；Compare 收到后重新读取对比结果。

#### 10.9 客户端算法

**分支图（`src/git/graph.ts`）**：输入为按显示顺序排列的提交 `{ id, parents }`，状态为数组 `lanes`（每一列等待出现的提交，空列为 null）和每列的颜色编号。处理第 i 个提交 `c`：

1. `lane = lanes.indexOf(c.id)`；为 -1 时（分支顶端）使用第一个空列，没有空列时追加一列，并分配下一个颜色编号。
2. 其他同样等待 `c.id` 的列在本行汇入 `lane`，随后置空。
3. 上半行的线段：进入本行的每一列画到本行中点，汇入的列画到 `lane`。
4. `lanes[lane] = c.parents[0] ?? null`；其余每个父提交如果已有列在等待它，从 `lane` 画线到那一列，否则占用第一个空列（没有则追加）并分配新颜色。
5. 下半行的线段：每个非空列从中点画到行底，分叉线从 `lane` 画到目标列；移除末尾的空列。

每行输出 `{ lane, color, isMerge, segments[] }`。新的一页从上一页结束时的状态继续计算，结果与一次读取全部提交相同。时间复杂度为 O(n·k)，n 为提交数，k 为同时存在的列数。每行用一个 SVG 绘制：竖线为直线，换列的线为三次贝塞尔曲线，提交点半径 4 px，merge 提交为空心圆；颜色为 `var(--graph-{color % 8 + 1})`。

**diff 行（`src/git/diff-rows.ts`）**：`parsePatch(patch)[0].hunks` 转换为行数组：每个 hunk 先输出一行 hunk 标题（`@@ -a,b +c,d @@` 与函数上下文），再按行首字符输出 context、deletion、addition 行，并记录旧行号与新行号；`\ No newline at end of file` 作为前一行的标记。split 模式在一段连续的删除加新增中按位置把第 i 条删除与第 i 条新增配成一行，剩余的行只占一侧。

**语法高亮（`src/git/highlight.ts`）**：

- 使用 `lowlight` 的 `common` 语言集，并从 `highlight.js` 注册 `dockerfile`。通过扩展名、特殊文件名（`Dockerfile`、`Makefile`）和 `lowlight.registered` 判定语言。
- 对 512 KiB 以内的完整文件内容高亮一次，把 hast 树按换行切分成每行的节点数组：遍历 text 节点，在 `\n` 处断开，每一行重建所经过的 element 祖先（保留 `className`），因此跨行的注释、字符串仍有正确的颜色。每行用 `hast-util-to-jsx-runtime` 渲染。
- diff 的旧行号取 `blob(ref = Base, path = oldPath ?? path)` 的内容，新行号取 `blob(ref = commit, path)` 的内容。只对成功读取的文本内容高亮，成功结果按 Project、仓库、提交和文件路径缓存在视图内。

**时间（`src/git/time.ts`）**：相对时间使用 `Intl.RelativeTimeFormat`，绝对时间使用 `Intl.DateTimeFormat` 的本地时区。

## 接口文档

### 基础信息

- 路径前缀 `/api/files/repositories`，由 Control Plane 与 Standalone Host 提供（现有 Files 控制器的位置）。
- 认证与授权沿用现有机制：Server 校验当前用户对 `projectId` 的访问；Desktop 桥接要求扩展拥有 `project.repositories` 权限。
- 返回 Bens.Results 的 `ApiResult` 包装，失败时为 `AgwException` 对应的错误码。标识放在 query 或 body 中，不使用路径参数。
- 时间为带时区偏移的 RFC 3339 字符串。枚举使用 `JsonStringEnumConverter<T>` 与 `JsonStringEnumMemberName` 输出 camelCase 字符串。

### 接口列表

以下示例只列出 `data` 部分。

**【新增】`GET /api/files/repositories/branches`**

请求：`?projectId=<guid>&repository=agw`

```json
{
  "defaultBranch": "main",
  "local": [
    {
      "name": "main",
      "head": "69f711b0a77f942ca036230a2167bdf1cabeec25",
      "subject": "Initial commit",
      "committedAt": "2026-11-29T06:36:49-08:00",
      "upstream": "origin/main",
      "ahead": 0,
      "behind": 2,
      "upstreamGone": false,
      "checkout": "",
      "checkedOutOutsideProject": false
    },
    {
      "name": "A",
      "head": "4a4f17f...",
      "subject": "A: add c.txt",
      "committedAt": "2026-11-29T06:40:02-08:00",
      "upstream": null,
      "ahead": null,
      "behind": null,
      "upstreamGone": false,
      "checkout": null,
      "checkedOutOutsideProject": false
    }
  ],
  "remote": [
    { "name": "origin/main", "head": "21cd15f...", "subject": "Fix build", "committedAt": "2026-11-29T07:01:10+08:00", "upstream": null, "ahead": null, "behind": null, "upstreamGone": false, "checkout": null, "checkedOutOutsideProject": false }
  ]
}
```

**【新增】`GET /api/files/repositories/log`**

请求：`?projectId=<guid>&repository=agw&ref=A&skip=0&limit=200`；后续页 `ref` 为响应中的 `head`。

```json
{
  "head": "d9bcd85...",
  "hasMore": true,
  "commits": [
    {
      "id": "d9bcd85...",
      "parents": ["4a4f17f...", "21cd15f..."],
      "authorName": "Dev User",
      "authorEmail": "dev@example.com",
      "authoredAt": "2026-11-29T14:03:12+08:00",
      "committerName": "Dev User",
      "committerEmail": "dev@example.com",
      "committedAt": "2026-11-29T14:03:12+08:00",
      "subject": "Merge branch 'B' into A",
      "refs": [{ "name": "A", "kind": "local" }]
    }
  ]
}
```

**【新增】`GET /api/files/repositories/commit`**

请求：`?projectId=<guid>&repository=agw&commit=d9bcd85...`

```json
{
  "commit": { "id": "d9bcd85...", "parents": ["4a4f17f...", "21cd15f..."], "subject": "Merge branch 'B' into A", "refs": [] },
  "message": "Merge branch 'B' into A",
  "base": "4a4f17f...",
  "files": [
    { "path": "a.txt", "oldPath": null, "status": "modified", "additions": 1, "deletions": 1 },
    { "path": "docs/new.md", "oldPath": "docs/old.md", "status": "renamed", "additions": 3, "deletions": 0 },
    { "path": "logo.png", "oldPath": null, "status": "added", "additions": null, "deletions": null }
  ],
  "filesTruncated": false
}
```

`commit` 字段的结构与 `log` 中的提交相同，示例省略了部分字段。

**【新增】`GET /api/files/repositories/commit-diff`**

请求：`?projectId=<guid>&repository=agw&commit=d9bcd85...&path=docs/new.md&oldPath=docs/old.md`

```json
{
  "base": "4a4f17f...",
  "isBinary": false,
  "tooLarge": false,
  "patch": "diff --git a/docs/old.md b/docs/new.md\nsimilarity index 80%\nrename from docs/old.md\nrename to docs/new.md\n@@ -1,2 +1,5 @@\n # Title\n-Old\n+New\n+More\n+Lines\n"
}
```

**【新增】`GET /api/files/repositories/compare`**

请求：`?projectId=<guid>&repository=agw&left=A&right=origin/B`

```json
{
  "left": {
    "ref": "A",
    "head": "bb4764a...",
    "count": 2,
    "truncated": false,
    "commits": [
      { "id": "4f1f56d...", "subject": "B: add b.txt", "authorName": "Dev User", "committedAt": "2026-11-29T14:10:00+08:00", "equivalent": true },
      { "id": "bb4764a...", "subject": "C: change line2", "authorName": "Dev User", "committedAt": "2026-11-29T14:05:00+08:00", "equivalent": false }
    ]
  },
  "right": {
    "ref": "origin/B",
    "head": "21cd15f...",
    "count": 2,
    "truncated": false,
    "commits": [
      { "id": "21cd15f...", "subject": "B: change line2", "authorName": "Dev User", "committedAt": "2026-11-29T13:58:00+08:00", "equivalent": false },
      { "id": "969611a...", "subject": "B: add b.txt", "authorName": "Dev User", "committedAt": "2026-11-29T13:50:00+08:00", "equivalent": true }
    ]
  },
  "mergeBase": { "id": "69f711b...", "subject": "init", "committedAt": "2026-11-29T13:40:00+08:00" }
}
```

`commits` 中每一项是 `log` 的提交结构加 `equivalent`，示例省略了部分字段。

**【修改】`GET /api/files/repositories/tree`**

请求：`?projectId=<guid>&repository=agw&ref=d9bcd85...&path=src`。参数 `branch` 改为 `ref`，可以是分支或提交。响应结构不变：`{ "checkout": null, "entries": [{ "name": "index.ts", "path": "src/index.ts", "isDirectory": false }] }`。

**【修改】`GET /api/files/repositories/blob`**

请求：`?projectId=<guid>&repository=agw&ref=d9bcd85...&path=src/index.ts`。参数 `branch` 改为 `ref`。响应结构不变：`{ "content": "...", "size": 1024, "isBinary": false, "tooLarge": false }`。

**【修改】`GET /api/files/repositories`**

响应中 `repositories[]` 删除 `branches`、`remoteBranches`，其余字段不变。

**【新增】`POST /api/files/repositories/fetch`**

```json
{ "projectId": "<guid>", "repository": "agw", "proxyUrl": "socks5h://127.0.0.1:7890" }
```

响应为 `branches` 的结构。失败为 `GitRemoteOperationFailed`。

**【新增】`POST /api/files/repositories/create-branch`**

```json
{ "projectId": "<guid>", "repository": "agw", "name": "C", "startPoint": "A" }
```

响应为 `branches` 的结构。名称无效为 `InvalidParam`，已存在为 `RepositoryStateConflict`，起点不存在为 `ResourceNotFound`。

**【修改】`POST /api/files/repositories/merge`**

```json
{
  "projectId": "<guid>",
  "repository": "agw",
  "target": "A",
  "source": "origin/B",
  "fastForward": "allow",
  "message": "Merge remote-tracking branch 'origin/B' into A"
}
```

```json
{ "branch": "A", "before": "4a4f17f...", "after": "d9bcd85...", "created": ["d9bcd85..."] }
```

请求体由 `{ projectId, feature, repository }` 改为上面的结构，响应由 `RepositoryWorkspaceState` 改为 `RepositoryBranchUpdate`。冲突为 `RepositoryMergeConflict`；分叉且 `only`、分支在操作中移动、检出位置的本地改动冲突、检出位置在 Project 外、分支被 rebase 或 bisect 使用时为 `RepositoryStateConflict`；Git 版本过低为 `GitVersionUnsupported`。

**【新增】`POST /api/files/repositories/rebase`**

```json
{ "projectId": "<guid>", "repository": "agw", "target": "A", "upstream": "origin/B" }
```

响应为 `RepositoryBranchUpdate`，错误同 merge。

**【新增】`POST /api/files/repositories/cherry-pick`**

```json
{ "projectId": "<guid>", "repository": "agw", "target": "A", "commits": ["969611a...", "21cd15f..."] }
```

`commits` 按应用顺序排列，1 至 200 个完整对象名。响应为 `RepositoryBranchUpdate`。含 merge 提交为 `InvalidParam`；改动已存在为 `RepositoryStateConflict`；其他错误同 merge。

**【删除】`POST /api/files/repositories/sync`**

由 `fetch` 与 `merge(fastForward = only)` 组成，见第 8 节。

## 测试计划

### 单元测试

Server（`tests/Agw.Files.Tests`，使用 `TempGitRepository` 与本地 bare remote，运行实际的 Git 进程）：

| 用例 | 目的 |
| --- | --- |
| 【新增】`ListBranchesAsync_TrackingBranches_ReportsUpstreamCountsGoneAndCheckouts` | ahead/behind、`gone`、无上游，主工作副本、feature worktree 与 Project 外 worktree 的检出位置 |
| 【新增】`ReadLogAsync_PagedByHead_ReturnsStablePagesWithParentsAndRefs` | 分页使用 `head`，分支移动后已加载页不变；merge 提交的两个父提交；本地、远程与 annotated tag 标记 |
| 【新增】`ReadLogAsync_LimitOutOfRange_RejectsInvalidParam` | `limit` 与 `skip` 校验 |
| 【新增】`ReadCommitAsync_RenameBinaryAndRoot_ReportsFilesAgainstFirstParent` | 重命名、二进制、root 提交、merge 提交只与第一个父提交对比 |
| 【新增】`ReadCommitDiffAsync_RenamedAndLargeFiles_ReturnsPatchOrTooLarge` | 重命名的 patch、超过 2 MiB、二进制、路径不在提交中 |
| 【新增】`CompareAsync_DivergedWithCherryPick_MarksEquivalentOnBothSides` | 两侧独有提交、`=` 标记、共同祖先、计数 |
| 【新增】`CompareAsync_UnrelatedHistories_ReturnsNullMergeBase` | 没有共同祖先 |
| 【修改】`ListTreeAsync_CommitReference_ReadsCommittedTree` | `ref` 为提交时读取提交；检出的分支仍读取磁盘 |
| 【新增】`MergeAsync_TargetNotCheckedOut_CreatesMergeCommitWithoutTouchingWorktrees` | 两个父提交、默认 message，所有 worktree 的文件与 HEAD 不变 |
| 【新增】`MergeAsync_TargetCheckedOutInWorktree_UpdatesFilesAndKeepsUnrelatedChanges` | `git switch -C` 路径：更新的文件写入磁盘；无关文件的暂存改动仍为暂存，未暂存改动仍为未暂存 |
| 【新增】`MergeAsync_LocalChangesOverlap_RejectsWithoutChanges` | 检出位置的本地改动或未跟踪文件与更新冲突，分支、暂存区与文件保持原样 |
| 【新增】`MergeAsync_TargetWorktreeOperationInProgress_Rejects` | 检出位置有进行中的 cherry-pick 时拒绝，进行中的状态保留 |
| 【新增】`MergeAsync_Conflict_LeavesBranchAndWorktreesUnchanged` | 两种应用路径下冲突都返回 `RepositoryMergeConflict` 和冲突文件 |
| 【新增】`MergeAsync_FastForwardModes_FollowGitMergeOptions` | `allow` 快进、`never` 生成 merge 提交、`only` 在分叉时拒绝、已是最新时 `before = after` |
| 【新增】`MergeAsync_TargetCheckedOutOutsideProject_Rejects` | Project 外的 worktree |
| 【新增】`MergeAsync_TargetBeingRebased_Rejects` | worktree 中 rebase 进行中，`git branch -f` 拒绝，分支不变 |
| 【新增】`MergeAsync_GpgSignConfigured_PassesSignFlag` | 仓库配置 `commit.gpgSign=true` 与一个必定失败的 `gpg.program` 时返回错误，证明传了 `-S`（Unix） |
| 【新增】`CherryPickAsync_TwoCommits_AppliesInOrderAndPreservesAuthor` | 顺序、作者姓名、邮箱、时间，committer 为 Server 配置 |
| 【新增】`CherryPickAsync_MergeCommit_RejectsInvalidParam` | merge 提交 |
| 【新增】`CherryPickAsync_AlreadyApplied_RejectsWithoutChanges` | 空结果 |
| 【新增】`CherryPickAsync_SecondCommitConflicts_LeavesBranchUnchanged` | 第一个提交成功、第二个冲突时整体不变 |
| 【新增】`CherryPickAsync_RootCommit_AppliesAgainstEmptyBase` | root 提交以空 tree 的无父提交为 merge base |
| 【新增】`RebaseAsync_OntoRemoteBranch_ReplaysSkipsEquivalentAndDropsMerges` | 重放顺序、跳过等价提交、丢弃 merge 提交、丢弃空提交 |
| 【新增】`RebaseAsync_BehindOnly_FastForwards` | 目标分支是上游的祖先时快进 |
| 【新增】`RebaseAsync_UpstreamIsBase_UpToDateOnlyWhenLinear` | 上游是目标的祖先时：线性历史返回 `before = after`；其间有 merge 提交时重放为线性历史 |
| 【新增】`RebaseAsync_Conflict_LeavesBranchUnchanged` | 冲突消息包含停止的提交 |
| 【新增】`CreateBranchAsync_FromRemoteBranch_TracksUpstreamAndKeepsCheckouts` | 远程起点设置上游；本地与提交起点不设置；主工作副本仍在原分支 |
| 【新增】`CreateBranchAsync_ExistingOrInvalidName_Rejects` | 已存在、非法名称、以 `-` 开头 |
| 【新增】`FetchAsync_RemoteAdvanced_UpdatesRemoteTrackingBranches` | 远程跟踪分支更新，`--prune` 删除远程已删除的分支 |
| 【新增】`GitCli_VersionText_ParsesMajorAndMinor` | `git version 2.50.1 (Apple Git-155)`、`git version 2.47.1.windows.2` |
| 【删除】`SyncAsync_ProjectRootRepository_FastForwardsAndRestoresDefaultBranch`、`SyncAsync_RemoteAdvanced_FastForwardsDefaultBranch`、`MergeAsync_Conflict_AbortsAndKeepsRootCheckoutClean` | 由上面的分支操作用例覆盖 |
| 【修改】`CreateFeatureAsync_*` 中调用 `MergeAsync` 的用例 | 改为调用 `RepositoryBranchOperations.MergeAsync(target = 默认分支, source = feature, never)` |

Server 接口：

| 用例 | 目的 |
| --- | --- |
| 【新增】`RepositoryEndpoints_MissingQueryOrInvalidBody_ReturnsApiResultError` | 新接口缺少参数、`fastForward` 非法时返回 `ApiResult` 错误包装 |
| 【新增】`RepositoryEndpoints_ForeignProject_ReturnsNotFound` | 其他用户的 Project 与不存在的 Project 返回相同结果 |

客户端（`src/extensions/bare-repository`，`tsx --test`）：

| 用例 | 目的 |
| --- | --- |
| 【新增】`graph.test.ts` | 线性历史、分叉与合并、octopus merge、空列复用、分页追加与一次计算结果相同 |
| 【新增】`diff-rows.test.ts` | hunk 标题与行号、`\ No newline at end of file`、split 配对、没有 hunk 的 patch |
| 【新增】`highlight.test.ts` | 跨行注释与字符串按行切分后保留 class；未知语言不高亮；超过 512 KiB 不高亮 |
| 【新增】`time.test.ts` | 7 天内相对时间、超过 7 天的本地日期 |
| 【修改】`file-tab-options.test.ts` | `branch` 改为 `ref` |

SDK 与 Desktop：

| 用例 | 目的 |
| --- | --- |
| 【修改】`extension-bridge.test.ts` 的权限用例 | 新方法缺少 `project.repositories` 时被拒绝 |

### 集成测试

- 【修改】`src/clients/tools/tests/bare-repository-workspace`（Chromium 组件测试，`pnpm test:repository-workspace`）：使用 Standalone Host 和 Git 仓库验证 Merge、Update from remote、Cherry-pick、New branch 和 Sync，包含 Project 外检出分支和经代理 Fetch 的场景。Clone 与 New feature 用例检查对话框内容和提交参数。
- 【修改】Desktop 扩展集成测试（`pnpm --filter @agw/desktop test:extensions`，运行前需要用户确认）：在实际的 Git 仓库上从侧边栏打开 History，选择提交查看 diff 与文件树；在 main 检出时把 B 合并进 A，确认主工作副本的分支与文件不变。
- 【修改】Proxy 组件测试（`pnpm test:repository-proxy`）：Sync 改为 fetch 加 merge 后，代理地址仍随 fetch 传递。

### 回归测试

- `dotnet test tests/Agw.Files.Tests`、`dotnet test tests/Agw.Shared.Tests`（`ErrorCodes` 变更）、`dotnet test tests/Agw.Architecture.Tests`（新增控制器与类）。
- `pnpm gen:api` 后 `pnpm typecheck`、`pnpm test`（含 `test:boundaries`，确认扩展没有引入 Monaco 或 `@agw/code-view`）。
- `pnpm --filter @agw/extension-bare-repository build`，Desktop 打包时能发现并安装新的入口文件。
