# #278：在 History 的 Date 列显示具体提交时间

- Issue：[zxyao145/agw#278](https://github.com/zxyao145/agw/issues/278)
- 设计基线：`main`，`9d6652189263febc4056c5cddf5b374bd098eb13`。

## 显示规则

**History → Commit history → Date** 统一显示本地时间，格式为 `YYYY-MM-DD HH:mm:ss`（24 小时制），例如 `2026-12-05 16:11:36`。近期和较早的提交都显示完整日期及时间。数据沿用 `RepositoryCommit.committedAt`，按照 Desktop 当前时区换算；`<time dateTime>` 保留接口返回的原字符串。沿用现有 Tooltip，提供本地时间和 UTC 偏移。Compare 列表、History 详情中的作者及提交人日期、提交排序和分页保持不变。

## 实现方案

1. 在 `src/extensions/bare-repository/src/git/time.ts` 增加 `formatHistoryListDate(value)`，解析现有 RFC 3339 时间戳，按本地年月日、时分秒生成固定顺序和位数的文本。继续保留 `formatCommitDate`、`formatCommitDateTooltip` 和 `formatCompareDate`，其它调用点保持不变。后端已经从 Git 的 `%cI` 读取 `CommittedAt`，无需修改 Git 命令、接口或 SDK。
2. 在 `history-view.tsx` 只替换提交列表 Date 单元格中的可见文字，并为表头和单元格添加明确的 Date 样式类。保留 30px 行高、提交图、虚拟列表和 Tooltip。`history.css` 对 Date 文字使用等宽数字及单行布局，主题颜色沿用现有语义变量。
3. 在 `history-columns.ts` 将 Date 默认宽度设为 `152px`、最小宽度设为 `144px`。保留 `bare-repository:history:columns` 键和字段；读取已保存设置时只把小于新下限的 Date 宽度提高到下限，其余列的设置保持原值。拖动、方向键和双击恢复继续使用同一组 Date 宽度限制。
4. 移除 `history.css` 中 850px 以下隐藏 Date 的选择器。让表头和纵向虚拟列表共用一个横向滚动容器，内部最小宽度为五列所需宽度（包括 Description 的最小宽度）、列间距、内边距及滚动条预留宽度。容器足够宽时五列正常显示；内容超出窄窗宽度时可以横向滚动到 Date，表头与数据行同步移动，日期始终完整。保留虚拟列表自身的纵向滚动及现有滚动到底加载逻辑。

## 测试与验收

- 在 `src/extensions/bare-repository/src/git/time.test.ts` 覆盖个位补零、午夜显示 `00:00:00`、同一分钟不同秒、带偏移输入以及跨本地日期边界；保留相对日期、Tooltip 和 Compare 的现有测试。
- 在 `src/clients/tools/tests/bare-repository-workspace.test.mts` 用真实 Git 提交检查 Date 单元格：对照 `git show -s --format=%cI`，确认 `dateTime` 表示相同的提交时间，使用不同的作者时间验证数据来源，确认无需悬停即可看到秒。覆盖旧 Date 宽度、键盘调整、双击恢复、重新打开页面和窄窗横向滚动。检查列边界一直对齐，纵向滚动与提交选择可正常使用。
- 从 `src` 运行 `pnpm --filter @agw/extension-bare-repository typecheck` 和 `pnpm --filter @agw/extension-bare-repository test`。从仓库根目录构建 `src/server/Agw.Standalone.Host`，再从 `src` 运行 `pnpm test:repository-workspace`。
