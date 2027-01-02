# 图片查看器

在 AGW Desktop 中查看项目图片。状态栏会显示图片的像素尺寸、文件大小和当前缩放比例。扩展会请求读取项目文件的权限。

## 查看图片

在 **Settings → Extensions** 中启用 **Image Viewer**，然后在 **Files** 中打开图片，从查看器菜单中选择 **Image**。

- 选择 **Fit** 可以查看完整图片，选择 **Actual size** 可以按 100% 的比例查看原图。
- 要以指针所在位置为中心缩放图片，请在 macOS 上按住 **Command**，或在 Windows 和 Linux 上按住 **Ctrl**，同时滚动鼠标滚轮。也可以点击 **Zoom in** 和 **Zoom out** 逐级调整比例。
- 放大图片后，拖动图片即可查看不同区域。缩放比例达到 300% 时，查看器会逐个显示像素，关闭平滑处理。

## 支持的文件格式

查看器支持 `.png`、`.apng`、`.jpg`、`.jpeg`、`.jfif`、`.gif`、`.webp`、`.avif`、`.bmp`、`.ico` 和 `.svg` 文件。

## 构建

在 `src` 工作区执行 `pnpm --filter @agw/extension-image-viewer build`。构建完成后，扩展位于 `src/extensions/image-viewer/dist`。
