# #276：在 Git 扩展的两处 Changes 中提供文件树

- Issue：[zxyao145/agw#276](https://github.com/zxyao145/agw/issues/276)
- 设计基线：`main`，`9d6652189263febc4056c5cddf5b374bd098eb13`。

## 修改范围

在 **Repositories 侧栏 → Changes** 和 **History → 选择提交 → Changes** 的文件列表上方提供 `List` / `Tree` 切换。默认保留 `List`；每处在当前视图会话内分别记住模式。`Tree` 采用 File Explorer 的目录缩进、展开箭头、连续单子目录合并和文件状态标记。History 的 **File tree** 标签仍用于浏览该提交的完整快照；Changes 仅显示这次变更涉及的路径。

侧栏的数据来自 `api.repositories.changes`（`RepositoryChange` 只有 `path`、`status`）；History 的数据来自 `RepositoryCommitDetail.files`，包含 `oldPath`、状态和行数。沿用现有数据和权限，保留侧栏已签出分支限制、空列表和错误提示，以及 History 的服务器截断警告。File Explorer 的 `Staged` / `Unstaged` 分组及暂存操作不在本次范围内。

## 实现方案

1. 在 `src/extensions/bare-repository/src/git/changes-tree.ts` 增加纯函数 `buildChangesTree<T extends { path: string }>()`，以现有 Git 相对路径的 `/` 为分隔符，逐段使用目录索引建立节点。文件叶节点保存原始 `T` 和完整 `path`；目录节点保存首段完整路径、展示名称、子节点和文件计数。根目录文件直接显示；同层目录优先，名称采用 File Explorer 的自然排序，并在排序值相同时按原始名称确定顺序。合并唯一子项仍为目录的连续目录链，合并节点继续使用链起点作为标识。目录和文件使用不同的键空间，区分同名文件、大小写和路径前缀，保留合法文件名中的反斜线。按照 `git-change-tree.ts` 的视觉规则实现，扩展与 File Explorer 仍各自使用自己的数据类型。
2. 在扩展内新增共享 `ChangesTree` 组件。树模式一次建立节点，按当前折叠状态展平可见行；使用现有的 `@tanstack/react-virtual` 按需渲染。目录行显示箭头、文件夹图标和后代文件计数；文件行显示文件图标、名称和状态文字标记，History 额外显示增删行数。目录点击只切换展开状态。树容器提供 `role="tree"`，树行通过 `aria-level`、`aria-expanded`、`aria-selected`（适用时）和完整路径名称表达层级及状态。实现 Up / Down、Left / Right、Home / End 和 Enter，目录折叠后将其子项中的焦点移到目录本身。虚拟化时让活动行保持挂载，键盘移动时滚动到目标行；切换模式后保留选择，焦点留在模式控制上。状态字母同时提供可读状态名称；缩窄面板时允许显示省略号，保留完整路径的提示和无障碍名称。
3. 在 `sidebar.tsx` 的 Changes 分支接入组件，`List` 继续采用现有行顺序。树模式的展开状态独立于侧栏 `Files`。当前仓库或分支改变时重置目录状态；同一分支的轮询更新按路径保留仍存在的节点状态，消失的节点随新数据移除。红色 `D` 等状态继续显示；删除文件行标记为不可打开。其余文件继续调用现有 `openFile(path, pinned)`：单击预览，双击固定。展开变更树目录使用已有变更清单，无需请求 `repositories.tree`。
4. 在 `history-view.tsx` 的 `history-file-list` 接入组件。先按当前的路径过滤规则取得 `filteredFiles`，再建树，避免显示没有匹配文件的目录。目录默认展开；切换过滤文本时显示所有匹配文件，并在清除过滤后恢复原折叠状态。切换提交时重置该提交的树目录状态。选择继续记录 `selectedFilePath`，沿用 `commitDiff`、`oldPath`、二进制和超限提示，以及 `Open file` 的现有限制。树模式下 `Previous file` / `Next file` 根据过滤后树顺序遍历文件，跳过目录行并展开目标路径的上级目录；没有匹配选择时禁用这两个按钮。列表模式的翻页行为保持不变。保留 History `history-file` 的 `data-testid` 和 `data-path`。
5. 在 `src/extensions/bare-repository/src/ui/styles.css` 和 `history.css` 复用扩展的图标、间距、焦点及主题颜色；每个文件区继续只有一个纵向滚动区。更新扩展 `README.md` 的 Sidebar 和 History 说明，写明切换入口与快照标签的用途。

## 测试与验收

- `git/changes-tree.test.ts`：覆盖根路径、重复文件名、目录排序、连续目录合并、目录计数、大小写或特殊字符、空输入及原始 `oldPath` 和状态保留。对过滤后的输入验证树中只保留有匹配文件的目录。
- 在 `src/clients/tools/tests/bare-repository-workspace.test.mts` 使用现有 `openLiveRepository`，构造根文件、多个目录和同名文件。侧栏场景验证两种模式、目录键盘导航、删除行不发打开请求、预览与固定请求仍带完整路径，以及刷新后展开状态和计数正确。History 场景验证过滤、重命名或删除的 diff、树顺序前后切换、文件数和现有快照标签。检查树展开没有引入目录读取请求，并在大量变更中检查滚动、焦点和选择。
- 从 `src` 运行 `pnpm --filter @agw/extension-bare-repository typecheck` 和 `pnpm --filter @agw/extension-bare-repository test`。从仓库根目录构建 `src/server/Agw.Standalone.Host`，再从 `src` 运行 `pnpm test:repository-workspace`。在浅色和深色主题检查缩进、状态、焦点及窄侧栏下的名称显示。
