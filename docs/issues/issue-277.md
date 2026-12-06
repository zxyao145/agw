# #277：调整 History 的提交详情布局

- Issue：[zxyao145/agw#277](https://github.com/zxyao145/agw/issues/277)
- 设计基线：`main`，`9d6652189263febc4056c5cddf5b374bd098eb13`。

## 修改范围

调整 **History → 选择一个提交** 后的详情标题区域：作者和完整提交 hash 位于顶部，提交消息位于下方。保留头像、日期、复制 hash、分支和标签引用、父提交跳转及长消息展开。上方历史列表的列、多选操作、Git 数据和权限保持不变。

## 实现方案

1. 在 `src/extensions/bare-repository/src/history-view.tsx` 重排 `.history-detail-header`。第一组为作者信息和完整 hash，正常宽度并排，窄宽度按作者、hash 的顺序换行。作者区域保留 `Avatar`、`authorName` 和 `authoredAt`；沿用现有判断，在提交人或提交时间与作者信息不同时显示原有提交人信息，并提供作者与提交人的可读标签。hash 使用 `<code>`，复制按钮继续调用 `copyText` 写入完整 `commit.id`。为详情区域保留 `Commit details` 的无障碍名称。
2. 第二组显示 `RepositoryCommitDetail.message`。服务端已经返回完整消息，通常包含主题，因此删除详情中单独重复渲染的主题行；历史列表仍显示 `commit.subject`。消息保留换行和空行，默认显示前六行，超过六行继续提供 `Show more` / `Show less`，并设置 `aria-expanded` 和 `aria-controls`；切换提交时重置展开状态。空消息可显示 `No commit message.`。完整消息仍可以通过原有 `Copy message` 操作取得。
3. 在消息下方保留 `CommitRefs` 和 `Parents` 操作。父提交已载入时沿用 `selectOnlyCommit`，否则沿用 `openHistory`。详情请求尚未完成时，从 `activeCommit` 展示新选择的作者、hash 和主题预览，继续显示原有加载或错误提示；只在详情的 `commit.id` 与当前选中提交一致时展示完整消息和父提交操作，避免快速切换时短暂显示上一次选择的内容。保留 Changes、File tree 和多选区域的显示条件。
4. 在 `src/extensions/bare-repository/src/history.css` 更新 `.history-detail-header` 及所属样式。复用现有主题变量及间距，消息使用 `white-space: pre-wrap` 和 `overflow-wrap: anywhere`，hash 的长字符串可以换行，复制控件保持可见和可聚焦。保留标题区域的最大高度与独立滚动，展开消息后下方标签和 diff 区仍可使用。

## 测试与验收

- 在 `src/clients/tools/tests/bare-repository-workspace.test.mts` 中扩充真实 Git 仓库场景。选择带主题、空行、正文及超过六行文字的提交，断言作者和 hash 在视觉与 DOM 顺序上都位于消息之前，详情中主题只出现一次，展开和收起显示对应文本。复制按钮应复制完整 hash。
- 验证作者与提交人不同的记录显示两者；验证有引用、无父提交及多父提交场景。切换提交时确认消息展开状态重置，旧内容不残留；检查父提交跳转、多选、Changes 和 File tree 仍按原流程工作。
- 覆盖窄面板下的长作者名称、完整 hash 和多行消息，确认没有横向溢出，复制和展开按钮可用键盘操作。在浅色、深色主题检查文本和焦点可见性。
- 从 `src` 运行 `pnpm --filter @agw/extension-bare-repository typecheck` 和 `pnpm --filter @agw/extension-bare-repository test`。从仓库根目录构建 `src/server/Agw.Standalone.Host`，再从 `src` 运行 `pnpm test:repository-workspace`。
