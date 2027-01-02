# 漆器莳绘

漆器莳绘（Urushi Maki-e）为 AGW Desktop 的两种外观搭配金色边线与朱砂色点缀。浅色模式呈现桑皮和纸的质感，深色模式呈现黑漆的光泽。

## 应用主题

1. 在 **Settings → Extensions → Marketplace** 中安装**漆器莳绘**，然后在已安装的扩展列表中启用它。
2. 打开 **Settings → Appearance**，选择**漆器莳绘**。
3. 选择 **Light**、**Dark** 或 **System**。打开空白对话，即可看到水中的赤月倒影。

## 构建

主题样式定义在 `themes/urushi-makie.css` 中。在 `src` 工作区执行 `pnpm --filter @agw/extension-urushi-makie-theme build`，构建产物位于 `src/extensions/urushi-makie-theme/dist`。
