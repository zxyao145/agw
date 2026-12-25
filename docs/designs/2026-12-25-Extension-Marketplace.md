# Extension Marketplace

## 背景

Desktop 用户需要自行选择要安装的扩展。现有的 `/api/extensions/catalog` 只包含已连接的 Server 当前启用、运行且带 Desktop 视图的扩展。用户还需要在部署 Server 前取得完整的 Server 包。

## 设计目标

### 功能目标

1. 随 Desktop 安装五个默认扩展
2. 发布静态扩展目录
3. 在 Desktop 安装和更新扩展
4. 下载和部署 Server 扩展

### 技术目标

市场独立于 Agw Server 账号和部署。打开市场时才请求公开索引。市场无法访问时，用户仍能管理本地扩展、从文件夹或 ZIP 安装，并同步已连接的 Server 资源。

## 总体设计

```mermaid
flowchart LR
    Build["src/extensions 各项目的 dist"] --> Pack["pnpm build:marketplace"]
    Pack --> Check["校验索引、ZIP 与 Server 包"]
    Check --> Release["GitHub Release · extension-marketplace"]
    Release -->|index.json| Main["Desktop 主进程"]
    Check --> Storage["GitHub Release 或 Cloudflare R2"]
    Storage -->|Desktop ZIP| Main
    Main -->|暂存和校验| Installer["ExtensionInstaller"]
    Installer --> Approval["独立确认窗口"]
    Approval -->|用户同意| User["用户扩展目录"]
    Storage -->|完整 ZIP| Admin["Server 管理员"]
    Admin -->|停机部署| Host["全部 Host"]
    Host -->|启用后同步组合扩展视图| Sync["ServerExtensionSync"]
```

发布权限由 GitHub 仓库管理。GitHub Release 发布索引和说明，ZIP 可以存放在 GitHub Release 或 Cloudflare R2。SHA-256 用于核对下载内容。发布者身份依赖仓库权限，当前无独立签名。市场不新增数据库表或 Server API。

## 详细设计

### 随 Desktop 安装五个默认扩展

`build-bundled-extensions.mjs` 只构建 Git、Markdown、Image Viewer、Soft Theme 和暖纸山居。每次打包重新生成 `resources/extensions`。用户自行安装的包和数据保存在 `userData` 下。Excalidraw 和 Warm Minimalism Theme 通过市场安装。

### 发布静态扩展目录

在 `src` 下执行 `pnpm build:marketplace`。按顺序构建扩展项目，读取各项目的 `dist/manifest.json`，将每个 `dist` 的内容直接打包。输出目录为 `src/clients/desktop/.scratch/marketplace/`。

- `build-extension-marketplace.mts` 检查 Desktop 资源和清单，生成 ZIP、`index.json` 与发布说明 `README.md`。每个 ID 只保留一个当前版本。
- `verify-marketplace.cs` 逐包核对长度和摘要，使用 `ExtensionPackageReader.ValidateAsync` 校验含 Server 的完整包，核对 ID、版本、目标平台和启动扫描的大小限制。
- 手动运行 `Extension Marketplace` workflow。功能分支提供构建产物，`main` 更新独立的预发布 Release。先上传带摘要的 ZIP，再替换索引和说明。发布到同一 Release 需要允许更新资产。旧 ZIP 保留，市场仅展示当前索引列出的条目。

#### Cloudflare R2

1. 为 R2 bucket 绑定[公开访问域名](https://developers.cloudflare.com/r2/buckets/public-buckets/)，在 GitHub Secrets 中配置 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_R2_API_TOKEN`。令牌只需拥有目标 bucket 的对象读写权限。
2. 运行 workflow 时填写 `r2_bucket` 和 `r2_domain`。域名只填写主机名，例如 `extensions.example.org`。两项都留空时使用 GitHub。仅填写一项会终止构建。
3. Wrangler 将安装包上传至 `extensions/<slug>-<sha256>.zip`。workflow 通过公开 HTTPS 地址逐个下载并比对原文件。任一文件无法访问或内容不符时，停止发布，保留现有索引。
4. 在 `src` 运行 `pnpm build:marketplace --r2-domain extensions.example.org` 可以生成并检查 R2 索引，无需账户凭证。R2 凭证仅用于发布任务。

### 在 Desktop 安装和更新扩展

1. 用户打开 **Settings → Extensions → Marketplace**。主进程读取固定来源的索引。用户可以按名称、作者、说明或 ID 搜索。按 SemVer 判断本地版本是否需要更新。
2. renderer 只提交 `id` 和 `sha256`。主进程重新读取索引，确认该版本仍在目录中且 `targets = 2`，再根据 `slug` 和摘要构造下载路径。
3. ZIP 写入独立的暂存目录。流式检查字节数和摘要，调用 `prepareFromArchive`，检查解压限制、兼容性和包内文件。比对清单的 ID、版本、显示名称及目标平台。校验失败或取消确认时清理暂存内容。
4. 用户在独立窗口确认权限后，Desktop 停用待替换的实例，通过已有的 `commitInstall` 提交并刷新目录。首次安装需要用户主动启用。更新后权限超出原授权范围时，扩展保持停用，等待重新授权。
5. 每次刷新并行扫描内置目录与用户目录。多个刷新请求按顺序处理，避免同时占用过多扫描任务，并保证替换后的刷新能读取新包。

### 下载和部署 Server 扩展

标记为 **Server** 或 **Server + Desktop** 的条目提供 **Download ZIP** 和 SHA-256。没有 Desktop 的用户可从 Release 说明直接下载。管理员核对摘要，停止相关 Host，将相同的完整包解压到每台 Host 的 `Extensions:Directory/<目录名>/`，重启并在 **System → Server extensions** 中启用。组合扩展的 Desktop 视图由已连接的 Server 按当前运行版本提供。

## 接口文档

公开文件使用 HTTPS GET。索引根地址为 `https://github.com/zxyao145/agw/releases/download/extension-marketplace/`。索引声明 `r2Domain` 时，ZIP 根地址为 `https://<r2Domain>/extensions/`，否则使用索引根地址。请求不携带 Agw 登录凭证。

- `GET index.json`，超时 15 秒，最多 2 MiB。索引不符合以下格式时终止本次读取。
- `GET <slug>-<sha256>.zip` 返回 ZIP 文件。Desktop 直接安装时下载超时 120 秒，压缩包最多 256 MiB，解压后最多 10,000 项、500 MiB。

```jsonc
{
  "schemaVersion": 1, // 必填，索引格式版本
  "r2Domain": "extensions.example.org", // 可选，公开域名，不包含协议、端口、账号或路径
  "extensions": [ // 必填，最多 1000 项，以下字段均必填
    {
      "id": "01a173b5-526c-74d8-864c-0e2da2d0a21c", // 唯一的小写 GUIDv7
      "slug": "excalidraw", // 1 至 64 位小写字母或数字，允许用连字符分组
      "displayName": "Excalidraw", // 1 至 100 个字符
      "version": "1.1.0", // SemVer
      "description": "Opens and edits .excalidraw files in the Files view.", // 最多 500 个字符
      "author": "Agw", // 最多 100 个字符
      "targets": 2, // 1 为 Server，2 为 Desktop，3 为组合扩展。manifest v1 映射为 2
      "size": 15873820, // ZIP 的字节数，正整数
      "sha256": "9c2d30c209b32d392126a8f38518264d592640272e544321b54e918a5fbeb648" // ZIP 摘要，64 位小写十六进制
    }
  ]
}
```

## 测试计划

- 构建后检查内置扩展的 ID 集合，验证新增目录不会自动成为内置扩展。
- 使用本地 HTTP 服务分发构建出的索引和 ZIP。验证过期选择、路径异常、重复 ID、摘要错误、大小超限、清单不符和 Server 目标均无法提交。
- 在 UTM macOS 上运行 `test:extensions -- --scenario marketplace`。并发读取扩展目录，验证 Excalidraw 和 Warm Minimalism Theme 从安装确认、停用到授权启用的流程，检查 Linear 提供下载入口。
