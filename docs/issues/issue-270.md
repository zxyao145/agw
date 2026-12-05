# #270：修复 Execution traces 浅色主题的提示文字对比度

- Issue：[zxyao145/agw#270](https://github.com/zxyao145/agw/issues/270)
- 设计基线：`8e66bdb7`。本文仅为设计，尚未修改应用代码或运行浏览器回归测试。

## 问题与范围

Execution traces 详情页在 `traceDataState: "partial"`、`reason: "incompleteSpans"` 时显示 `Trace data is partial.` 和 `Some spans are missing or disconnected.`。Issue 提供了触发状态、具体文案、受影响主题和截图。目标是让提示在浅色主题下可读，不需要用户另选配色或决定交互行为。

Web 与 Electron Desktop 共用 `src/clients/packages/observability/src/ui-web/pages/traces/detail/execution-trace-detail-page.tsx`。该组件的 `role="status"` 容器在 `partial` 分支中无条件使用 `text-amber-100`；标题和原因均继承前景色。浅琥珀色文字叠在浅色页面上的半透明琥珀底色上，反差不足。现有《Execution traces 页面优化》设计要求沿用主题；本次不改追踪数据的判定或呈现结构。

## 修改方案

仅替换共享组件中 `partial` 分支的前景色类：

```diff
-border-amber-400/40 bg-amber-400/10 text-amber-100
+border-amber-400/40 bg-amber-400/10 text-amber-900 dark:text-amber-100
```

浅色采用项目已有用例中的 `text-amber-900`，深色保留原前景，沿用共享 `tokens.css` 的 `.dark` 变体。两段文字仍从同一容器继承颜色；保留边框、背景、字重、文案和 `role="status"`。不改其他状态、同页的内容截断提示、全局主题、API 或数据。

## 验证与验收

1. 在 `src/clients/web/e2e/execution-traces.spec.ts` 添加独立回归用例，复用已有的 Tempo 测试服务。向该服务发送缺少 `turn.finish` 的追踪数据，保留根 span 和有效子 span。`ExecutionTraceQueryService` 会将已结束但缺少终止 span 的追踪标记为 `partial` / `incompleteSpans`；断言详情响应为这两个值，确保没有误测其他状态。
2. 用独立浏览器上下文分别设置 `colorScheme: "light"` 和 `"dark"`，等待根元素应用相应主题。定位包含 `Trace data is partial.` 的 `role="status"`，断言标题与原因均可见。读取两段文字的实际前景色，将提示半透明背景与实际承载背景合成，计算 WCAG 2.2 1.4.3 对比度；两段普通字号文字在两种主题下均须达到 **4.5:1**。用浏览器颜色解析处理 OKLCH 等格式并转换为 sRGB，不以类名代替对比度断言。先确认旧样式在浅色用例失败，再验证修复后两种主题通过。
3. 现有深链接用例继续使用包含 `turn.finish` 的完整 trace，并确认不显示该提示。从仓库根目录构建 Host：`dotnet build src/server/Agw.Standalone.Host`；按 `.github/workflows/build-web.yml` 启动测试用 Tempo 后，从 `src` 运行 `pnpm --filter @agw/web test:e2e execution-traces.spec.ts`，覆盖桌面和窄屏 Chromium 项目。另在 Electron Desktop 的同一详情页手动切换浅色、深色，确认共享组件正确响应主题。

回滚时恢复该分支的前景色类即可，无需迁移或回滚服务端。
