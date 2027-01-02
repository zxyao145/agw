# Excalidraw

在 AGW Desktop 中打开和编辑 `.excalidraw` 图纸。图纸和相关文件保存在同一个项目中。

## 创建或编辑图纸

1. 打开 **Settings → Extensions**，启用 **Excalidraw**。扩展会请求读取和写入项目文件的权限。
2. 在 **Files** 中打开已有图纸，或新建一个空的 `.excalidraw` 文件，例如 `diagram.excalidraw`。打开空文件时会显示空白画布。
3. 在查看器菜单中选择 **Excalidraw**，编辑图纸后点击右上角的 **Save**。
4. 重新打开文件，检查保存的内容。

**Save** 会将修改写入当前项目文件。如果需要保留原图，请先在项目中复制文件，再编辑副本。画布主题跟随 Desktop 的主题设置。

## 构建

在 `src` 工作区执行以下命令。

```bash
pnpm --filter @agw/extension-excalidraw build
```

构建完成后，扩展位于 `src/extensions/excalidraw/dist`。
