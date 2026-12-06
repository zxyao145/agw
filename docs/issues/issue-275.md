# #275：将内置扩展 Bare Repository 更名为 Git

- Issue：[zxyao145/agw#275](https://github.com/zxyao145/agw/issues/275)
- 设计基线：`e1c88fbd`（`origin/main`）。本文仅包含设计方案。

## 修改范围

在 Desktop 中将扩展展示名称统一为 `Git`：Settings → Extensions 中的名称、Ribbon 的提示及无障碍名称、仓库管理视图的标题。侧栏继续显示 `Repositories`；`Repository File`、`History` 和 `Compare` 的名称保留。这些名称分别标识各自的视图。

## 实现方案

1. 更新 `src/extensions/bare-repository/manifest.json` 中三处展示文案：顶层 `name`、`contributes.ribbon` 中 `repositories` 的 `title`、`contributes.mainViews` 中 `repositories` 的 `title` 都设为 `Git`。该包使用 manifest v1；Desktop 的 `extensionDisplayName` 读取 `name`，v1 校验不接受 `displayName` 字段。继续使用 manifest v1。
2. 将 `src/extensions/bare-repository/index.html` 的 `<title>` 和 `src/extensions/bare-repository/src/project-workspace.tsx` 的仓库管理页 `<h1>` 设为 `Git`。Vite 构建会从源码复制 manifest，Desktop 的 `build-bundled-extensions.mjs` 会校验构建产物并按 manifest ID 打包。
3. 在 `src/clients/desktop/renderer/src/runtime/components/workspace/ribbon.tsx` 的 `RibbonButton` 中，仅在 `entry.extensionName` 存在且不同于 `entry.title` 时添加括号后缀。Tooltip 和 `aria-label` 共用这个结果，因此 Git 的按钮显示 `Git`；标题与扩展名称不同的入口继续显示 `Title (Extension)`。
4. 更新当前使用说明：扩展和 Desktop 的 `README.md`，以及 `site/content/docs/` 下 `features/files-git`、`guides/clients` 和 `guides/extensions` 的中英文页面。涉及侧栏的说明可称为“Git 扩展的 Repositories 侧栏”。`docs/designs/` 下的历史提案保留原文。浏览器确认对话框 fixture `src/clients/desktop/browser-tests/confirmation-fixture/main.ts` 使用这个扩展的 ID 和展示名称，将 fixture 的 `extensionName` 更新为 `Git`，保留确认窗口中 `Extension ID` 的现有断言。

## 升级兼容性

- 保持扩展 ID `019a3c78-3400-70a0-8000-92e2e6c877bd`、Ribbon 与视图 ID、HTML 入口、`project.repositories` 权限、仓库 API、源码目录和 `@agw/extension-bare-repository` 包名不变。内置资源仍来自 `resources/extensions/<manifest-id>`，启用、禁用和移除记录仍由原 ID 识别，无需数据迁移。
- Desktop 仍按现有规则处理同 ID 的用户安装副本或服务器副本。本次名称适用于随新版 Desktop 分发的内置扩展，外部包继续使用其自身的 manifest。

## 测试与验收

1. 从 `src` 运行 `pnpm --filter @agw/extension-bare-repository typecheck`、`pnpm --filter @agw/extension-bare-repository test`、`pnpm --filter @agw/desktop typecheck` 和 `node clients/desktop/scripts/build-bundled-extensions.mjs`。核对打包结果中原 ID 目录下的 manifest：`name` 和两处 `title` 均为 `Git`，ID、权限和入口保持不变。
2. 在 `src/clients/desktop/src/main/extensions.integration.ts` 的 `beforeEnabling` 中，沿用原有 `${EXTENSION_IDS.bareRepository}:repositories` 定位入口，增加 `aria-label` 为 `Git` 的断言；在 `bareRepositoryWorkflow` 中沿用原侧栏和管理视图的定位方式，断言侧栏仍是 `Repositories`，管理标签、页面标题和 `<h1>` 为 `Git`。在 Settings → Extensions 中按原扩展 ID 确认只出现一个记录，显示名为 `Git`。保留现有 clone、worktree、历史和比较流程的断言。每次运行 `pnpm --filter @agw/desktop test:extensions` 前，按 `AGENTS.md` 取得用户确认。
3. 使用保留旧版 Desktop 设置的测试用户目录验证升级：已启用的内置扩展显示 `Git` 并能打开原视图；此前禁用或移除的内置扩展不会因更名自动启用或重新出现。
