# #345：事件订阅列表启用 / 禁用

- Issue：[zxyao145/agw#345](https://github.com/zxyao145/agw/issues/345)
- 设计基线：`origin/main` 的 `8a68262aa7c64663d4153345d6cb6f58272a99e4`。
- 范围：Agw Web 事件页面的订阅列表和页面测试。不改服务端接口、数据模型、事件分发逻辑或订阅编辑对话框。

## 现状

- 订阅列表行只在标记里显示 `Enabled` / `Disabled`；用户创建的订阅只有 `Edit` 和 `Delete`，受 Job / 扩展管理的订阅显示 `Read only` 和 `View`。
- 更新接口是 `POST /api/events/subscriptions/update`，请求体为完整的 `EventSubscriptionRequest`，由 [`EventManagementAppService.SaveSubscriptionAsync`](../../src/server/Agw.Events/Application/EventManagementAppService.cs) 校验后整条覆盖；管理记录返回 `409_0034`，版本不匹配返回 `409_0033`。
- [`subscriptionFormToRequest`](../../src/clients/packages/events/src/ui-web/subscriptions/subscription-form.ts) 依赖编辑对话框的表单和校验，不能直接用于行内切换。

## 实现方案

### 1. 由现有记录构造更新请求

在 [`subscription-form.ts`](../../src/clients/packages/events/src/ui-web/subscriptions/subscription-form.ts) 增加 `subscriptionToggleRequest(subscription: EventSubscriptionResponse): EventSubscriptionRequest`，只翻转 `enabled`，其余字段原样复制：

- `id`、`version`、`name`、`sourceIds`、`eventTypes`、`filter`、`targetKind`、`agentId`、`projectId`、`permissionMode`、`instructions`、`handlerExtensionId`、`handlerId`、`handlerConfig`。
- 可空字段用 `?? null` 显式传入，保证旧值不被清空或改变语义；不携带 `managedBy`、`managedKey`、`managedVersion`、`managedState` 等管理元数据。
- `filter` 与 `handlerConfig` 直接使用响应中的 JSON 值回传，不做表单往返转换。

### 2. 订阅列表的启用 / 禁用操作

在 [`events-page.tsx`](../../src/clients/packages/events/src/ui-web/pages/events-page.tsx) 增加 `subscriptionToggleMutation`：

- `mutationFn` 调用 `apiPost("/api/events/subscriptions/update", { body: subscriptionToggleRequest(subscription) })`。
- 成功后按操作前的 `enabled` 提示 `Subscription disabled` / `Subscription enabled`，并 `await invalidateEvents()` 刷新列表。
- 失败时用 `toast.error` 展示 `getApiErrorMessage(error)`；若返回码是 `4090033`（版本冲突），随后 `await queryClient.invalidateQueries({ queryKey: ["events", "subscriptions"] })` 重新加载记录，等加载完成才结束本次 mutation，期间按钮保持禁用，重试会使用新版本。
- 不做乐观更新；失败时徽标和按钮维持最后一次确认的状态。

用户创建的订阅行在 `Edit` 旁增加 `Disable` / `Enable` 按钮（按 `subscription.enabled` 切换文案，放在 `Edit` 前，与 Sources 行顺序一致），请求进行中设 `disabled={subscriptionToggleMutation.isPending}` 防止重复提交。保留 `Enabled` / `Disabled` 徽标、`Edit`、`Delete` 和受管理记录的只读行。

### 3. 自动化测试

扩展 [`events-page.test.ts`](../../src/clients/packages/events/src/ui-web/pages/events-page.test.ts) 的 `renderPage`：为 `POST /api/events/subscriptions/update` 提供默认处理器（按请求更新列表并返回记录），允许单个用例覆盖为失败、冲突或延迟响应，并暴露请求计数。

新增用例覆盖：

| 场景 | 断言 |
| --- | --- |
| 禁用 / 重新启用 | 点击 `Disable` 后提交完整请求（`id`、`version`、`enabled: false`），刷新后徽标变为 `Disabled`、按钮变为 `Enable`；再点击 `Enable` 提交 `enabled: true` 并恢复。 |
| 字段保留 | 带 `filter`、`handlerConfig`、扩展处理器目标和指令 / 权限的订阅，切换请求包含原值且版本号不变，不包含管理字段。 |
| 只读记录 | Job 和扩展管理的订阅行不出现 `Enable` / `Disable`。 |
| 重复点击 | 更新请求未完成时按钮禁用，连续点击只发送一次请求。 |
| 更新失败 | 返回错误时显示 API 错误提示，徽标保持 `Enabled`、按钮仍为 `Disable`。 |
| 版本冲突 | 返回 `4090033` 后重新请求订阅列表；重新加载后再次点击使用新的 `version`。 |

实现后执行：

```bash
cd src
pnpm --filter @agw/events test
pnpm --filter @agw/events typecheck
pnpm --filter @agw/events lint
```

本文件是实现计划；以上测试均留待实施后运行。
