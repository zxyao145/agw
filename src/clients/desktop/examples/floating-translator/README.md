# 悬浮翻译

在 AGW Desktop 的 **Settings → Extensions** 中安装 ZIP，然后启用扩展。Desktop 需要支持 `models` 扩展权限，Server 需要提供 `/api/model-providers/responses`。

打开**悬浮翻译**的扩展设置，选择翻译模型，按需填写翻译指令，然后点击**保存配置**。留空时使用默认指令。配置按 Server Profile 保存。使用过旧版扩展时，请为当前 Server 选择一次翻译模型。

点击桌面上的翻译图标打开或关闭小窗。小窗默认跟随悬浮按钮。拖动标题栏可移动小窗，拖动边缘或角部可调整小窗尺寸。重新打开时，小窗会显示在悬浮按钮旁。主窗口关闭到托盘后，可以继续在小窗中翻译。

在小窗中输入原文，搜索并选择目标语言，再点击**翻译**。默认使用简体中文。还可以选择繁体中文-香港、繁体中文-台湾、英语、日语、韩语、法语、德语、泰语和俄语。译文下方提供复制和重试操作。

在仓库的 `src` 目录构建扩展包。

```sh
pnpm --filter @agw/desktop exec vite build --config examples/floating-translator/vite.config.mts
```

构建生成 `examples/floating-translator/dist/`，可以从 Desktop 安装这个目录，也可以将目录中的文件打包成 ZIP 后安装。
