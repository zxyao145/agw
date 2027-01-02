# Linear 服务端扩展

在 `src` 工作区执行以下命令，构建 Linear 扩展安装包。

```bash
pnpm --filter @agw/extension-linear build
```

构建产物位于 `src/extensions/linear/dist`，包括服务端程序集、随程序集发布的依赖项、根目录下的 `manifest.json` 和各个文件的 SHA-256 校验值。

安装或更新扩展前，请停止参与部署的所有 Host。将 `dist` 目录整体复制到每个 Host 配置的 `Extensions:Directory` 下，作为独立的子目录。确保部署中的 ControlPlane、DataPlane 和 Standalone Host 使用相同的安装包内容。重新启动所有 Host 后，打开 Web 的 **System → Server extensions**，启用 Linear。

启用 Linear 后，现有的 Agent、Project 和凭据配置都会保留。
