# Markdown

在 AGW Desktop **0.6.6 或更高版本**中编辑和预览 `.md` 与 `.markdown` 文件。

## 编辑和预览文档

在 **Settings → Extensions** 中启用 **Markdown**，然后在 **Files** 中打开文档。通过查看器菜单可以切换两种视图。

- **Mixed** 允许你在排版后的文档中逐块编辑内容。
- **Preview** 显示渲染后的文档和 Mermaid 图表。选择大纲中的标题即可跳转到对应位置。

如果文字显示为乱码，请打开编码菜单，选择 **Reopen with Encoding…**，用其他编码重新读取文件。选择 **Save with Encoding…** 可以用指定编码保存文档。

## 设置

打开 **Settings → Extensions → Markdown**，通过 **Document font size** 调整两个视图的字号。启用 **Load external images automatically** 后，查看器会访问文档中引用的外部网站以加载图片。

## 构建

在 `src` 工作区执行 `pnpm --filter @agw/extension-markdown build`。构建完成后，扩展位于 `src/extensions/markdown/dist`。
