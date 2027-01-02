# Soft 主题

Soft 为 AGW Desktop 提供中性配色，界面采用浅灰色边框、圆角和蓝色焦点标记。浅色模式以白色为主，深色模式以炭灰色为主。

## 应用主题

1. 在 **Settings → Extensions** 中启用 **Soft Theme**。
2. 打开 **Settings → Appearance**，选择 **Soft**。
3. 选择 **Light**、**Dark** 或 **System**。打开文件浏览器，查看侧边栏和选中项的配色。

## 构建

主题样式定义在 `themes/soft.json` 中。在 `src` 工作区执行 `pnpm --filter @agw/extension-soft-theme build`，构建产物位于 `src/extensions/soft-theme/dist`。
