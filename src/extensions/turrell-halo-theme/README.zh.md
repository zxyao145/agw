# 浮光掠影

浮光掠影（Turrell Halo）在 AGW Desktop 的圆角面板后铺设几何图案和暮光背景。浅色模式使用温暖的浅色面板，深色模式以曜黑色勾勒工作区边界。

## 应用主题

1. 在 **Settings → Extensions → Marketplace** 中安装**浮光掠影**，然后在已安装的扩展列表中启用它。
2. 打开 **Settings → Appearance**，选择**浮光掠影**。
3. 选择 **Light**、**Dark** 或 **System**。打开空白对话，即可看到输入框上方的天窗图案。

## 构建

主题样式定义在 `themes/turrell-halo.css` 中。在 `src` 工作区执行 `pnpm --filter @agw/extension-turrell-halo-theme build`，构建产物位于 `src/extensions/turrell-halo-theme/dist`。
