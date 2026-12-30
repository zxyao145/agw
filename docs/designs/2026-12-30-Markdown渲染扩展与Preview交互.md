# Markdown 渲染扩展与 Preview 交互

## 名词解释

- **Mixed**：Markdown extension 的可编辑查看器（`markdown.html`，Tiptap 编辑器）。
- **Preview**：Markdown extension 的渲染查看器（`preview.html`，Tiptap 静态渲染）。
- **共享草稿**：Desktop 在同一个文件标签内为内置 Mixed、Preview 和 Source 维护的文本、版本、撤销历史及保存状态。草稿可能包含尚未保存到文件的编辑。
- **Callout**：首行为 `[!type]` 的引用块。GitHub 称为 alert，Obsidian 称为 callout。
- **媒体**：图片、音频、视频和 PDF。
- **项目媒体**：地址是相对路径、位于当前 Project 目录中的媒体。
- **外部媒体**：地址以 `https://` 开头的媒体。
- **Todo 单元格**：表格正文中以 `[ ]`、`[x]` 或 `[X]` 开头的单元格。
- **Todo 列**：表格正文中每个单元格都是 Todo 单元格的列。
- **写回**：Mixed 把编辑后的文档写成 Markdown。未修改的顶层块保留原文，修改过的顶层块重新生成。
- **变更标签**：【新增】、【修改】、【删除】表示相对当前代码的变化。

## 背景

Markdown extension 目前有以下限制：

- Callout 显示为普通引用块，`[!NOTE]` 作为文字出现。在 Mixed 中修改 Callout 正文后，写回结果为 `> \[!NOTE]`，GitHub 等平台随后把它显示为普通引用。
- `==文字==` 按原文显示。
- 图片语法指向音频、视频或 PDF 时显示加载失败的图片。外部图片只显示 "External image"。
- Preview 的任务复选框固定为 `disabled`，用户需要切换到 Mixed 才能勾选。
- 表格中的 `[ ]` 与 `[x]` 显示为文字。在 Mixed 中修改表格的其他单元格后，写回结果为 `\[ ]`。
- 长文档中的章节无法折叠。
- 大纲只收集 1～4 级标题。

## 设计目标

### 功能目标

1. Callout 渲染
2. 高亮渲染
3. 音频、视频和 PDF 嵌入
4. 外部媒体显示
5. Preview 勾选任务
6. 表格 Todo 列
7. Preview 标题折叠
8. 大纲中的 5、6 级标题

第 1～4、6、8 项在 Mixed 与 Preview 中都生效。

### 技术目标

- **写回**：Callout、高亮和 Todo 单元格在 Mixed 中是文档模型的一部分。写回继续通过 `verifyComposition` 的两项校验，未修改的块保留原文。
- **Preview 写入**：一次勾选只替换当前草稿中方括号内的一个字符。提交之前重新解析新文本，确认只有目标任务的状态变化。已有未保存编辑时，勾选只修改草稿，保留用户决定保存时间的权利。
- **安全**：页面的 CSP、`Connection-Allowlist` 与 iframe `sandbox` 保持现有内容。外部媒体由宿主的 `http.request` 读取，只接受 HTTPS，不携带 Cookie，也不发送 Referer。原始 HTML 继续显示为文字。
- **资源**：媒体进入可见区域前后一个视口的范围时才读取。单个文件最大 100 MiB，与 Server 和 `http.request` 的现有上限相同。Blob URL 在媒体更换、组件卸载时释放。
- **按需加载**：文档含有 PDF 时才加载 `pdfjs-dist`。
- **无障碍**：折叠按钮带 `aria-expanded`，复选框、播放控件和 PDF 翻页按钮可以用键盘操作。

## 总体设计

```mermaid
flowchart LR
  subgraph Extension["Markdown extension 页面"]
    Source["Markdown 原文"] --> Tokens["marked tokenizer<br/>callout · highlight · table"]
    Tokens --> PreviewDoc["Preview：Tiptap JSON"]
    Tokens --> MixedDoc["Mixed：ProseMirror 文档"]
    PreviewDoc --> PreviewDom["React 静态渲染"]
    MixedDoc --> Writer["写回与校验"]
    PreviewDom --> Media["MediaEmbed"]
    MixedDoc --> Media
    PreviewDom --> Folds["HeadingFolds"]
    PreviewDom -->|勾选| Toggle["toggleTask"]
    Media --> Pdf["PdfView · pdfjs-dist"]
  end
  subgraph Desktop["Desktop 宿主"]
    Session["文档会话<br/>共享草稿与保存"]
    Fs["fs.stat · fs.readFile"]
    Http["http.request"]
  end
  Writer --> Session
  Toggle --> Session
  Media -->|项目媒体| Fs
  Media -->|外部媒体| Http
  Fs --> Server["Agw Server"]
  Session --> Server
  Http --> Remote["HTTPS 网站"]
```

- **解析**：Callout 与高亮各有一个 marked tokenizer，Mixed 与 Preview 使用同一份实现。
- **媒体**：`MediaEmbed` 负责地址分类、读取、显示和释放，不使用 React。Preview 的 `MarkdownImage` 与 Mixed 的 `ImageView` 都使用它，现有两份图片读取代码合并到这里。这种共用方式与 `MermaidDiagram` 相同。
- **Preview 保存**：Preview 与 Mixed 使用 SDK 的文档会话 `documents.openText`。内置查看器通过 `documents.draft` 共享文本和撤销历史。独立安装的查看器沿用当前文件会话。两者都由宿主管理编码、写入前提、冲突处理和刷新。
- **宿主**：`hostPermissions` 支持 `https://*`，安装和授权时标明访问范围。开发构建与内置扩展使用相同的最低版本要求。

### 变更清单

路径相对 `src/extensions/markdown`，Desktop 部分相对 `src/clients/desktop`。

| 文件 | 变更 | 内容 |
| --- | --- | --- |
| `src/markdown/callout.ts` | 【新增】 | Callout tokenizer、类型表、`Callout` 与 `CalloutTitle` 节点 |
| `src/markdown/highlight.ts` | 【新增】 | 高亮 tokenizer 与 `Highlight` 标记 |
| `src/markdown/markdown-extensions.ts` | 【修改】 | 注册新节点和标记；表格单元格增加 `checked`；Callout 与 Todo 单元格的写回 |
| `src/markdown/markdown-inline.ts`、`inline-html.ts` | 【修改】 | 高亮的写回；Callout 标题的写回 |
| `src/markdown/parse-markdown.ts`、`normalize-document.ts` | 【修改】 | 注册 tokenizer；Callout 中的制表符与空 paragraph |
| `src/markdown/markdown-links.ts` | 【修改】 | `classifyImage` 改为 `classifyMedia`，MIME 类型表加入音频、视频和 PDF |
| `src/markdown/image-source.ts` | 【删除】 | 读取逻辑移到 `MediaEmbed` |
| `src/shared/media-embed.ts`、`media-embed.css` | 【新增】 | 媒体的读取与显示 |
| `src/shared/pdf-view.ts`、`pdf-view.css` | 【新增】 | PDF 显示，动态加载 |
| `src/shared/callout.css` | 【新增】 | Callout 与高亮的样式 |
| `src/shared/outline.ts`、`outline-panel.tsx`、`outline.css` | 【修改】 | 六级标题；折叠后的当前项计算 |
| `src/shared/text-editor-settings.ts`、`src/settings/settings-form.tsx` | 【修改】 | 【新增】设置项 `loadExternalImages` |
| `src/preview/preview-document.ts` | 【新增】 | Preview 的文档会话与勾选 |
| `src/preview/task-source.ts` | 【新增】 | 任务在原文中的位置 |
| `src/preview/heading-folds.ts` | 【新增】 | 标题折叠 |
| `src/preview/markdown-pipeline.ts`、`markdown-components.tsx`、`markdown-document.tsx`、`main.tsx` | 【修改】 | 新节点的渲染、任务序号、折叠按钮、文档会话 |
| `src/preview/preview-search.ts`、`preview-chat-location.ts` | 【修改】 | 折叠内容的显示；媒体文字的排除；行号 |
| `src/editor/callout-view.ts`、`callout-commands.ts`、`todo-cells.ts` | 【新增】 | Callout 的 node view 与键盘操作；Todo 单元格的复选框与命令 |
| `src/editor/image-view.ts` | 【修改】 | 改用 `MediaEmbed` |
| `src/editor/` 中的 `normalize-editor-document.ts`、`table-commands.ts`、`table-normalization.ts`、`editor-input-rules.ts`、`block-commands.ts`、`slash-items.ts`、`formatting-menu.tsx`、`menu-parts.tsx`、`markdown-paste.ts`、`edit-chat-location.ts`、`edit-extensions.ts` | 【修改】 | 见详细设计 |
| `manifest.json`、`package.json`、`vite.config.ts` | 【修改】 | 版本 1.2.0、`hostPermissions`、`minHostVersion`、新依赖、复制 PDF 资源 |
| `src/shared/extension-host-permissions.ts`（Desktop） | 【修改】 | 支持 `https://*` |
| `renderer/src/runtime/desktop-extensions-page.tsx`、`src/main/confirmation/permission-approval.ts`、`src/confirmation/confirmation-view.ts`（Desktop） | 【修改】 | 权限说明 "Any HTTPS address" |
| `README.md`（Desktop） | 【修改】 | Markdown extension 与 `hostPermissions` 的说明 |

依赖写入 `pnpm-workspace.yaml` 的 `catalog`：`@tiptap/extension-highlight` 3.32.0（与其他 Tiptap 包同版本）、`micromark-extension-gfm` 3.0.0（`pnpm-lock.yaml` 中已有）、`pdfjs-dist` 6.5.438（2026-11-01 发布）。

## 详细设计

### Callout 渲染

#### 语法

```markdown
> [!NOTE]
> 正文

> [!tip]- 可以折叠，默认折叠的**标题**
> 正文
```

- 首行格式为 `[!type]`，后面依次是可选的折叠标记和可选的标题。`type` 以英文字母开头，由字母、数字、`_` 和 `-` 组成，不区分大小写。
- 折叠标记紧跟 `]`。`-` 表示默认折叠，`+` 表示默认展开，没有标记时不能折叠。
- 标题与前面的内容之间至少有一个空格，支持行内 Markdown。没有标题时显示类型的默认标题。
- 首行必须是引用块的第一行。`> [!NOTE]文字` 和 `> \[!NOTE]` 显示为普通引用块。
- Callout 可以嵌套，也可以放在列表项中。

#### 类型

| 类型（别名） | 默认标题 | `lucide` 图标 | 颜色 |
| --- | --- | --- | --- |
| `note`、`info` | Note、Info | `Info` | 蓝色 |
| `todo` | Todo | `CircleCheck` | 蓝色 |
| `abstract`（`summary`、`tldr`） | Abstract | `ClipboardList` | 蓝色 |
| `tip`（`hint`） | Tip | `Lightbulb` | 绿色 |
| `success`（`check`、`done`） | Success | `Check` | 绿色 |
| `important` | Important | `MessageSquareWarning` | 正文颜色 |
| `question`（`help`、`faq`） | Question | `CircleQuestionMark` | 琥珀色 |
| `warning`（`attention`） | Warning | `TriangleAlert` | 琥珀色 |
| `caution` | Caution | `OctagonAlert` | 红色 |
| `failure`（`fail`、`missing`） | Failure | `X` | 红色 |
| `danger`（`error`） | Danger | `Zap` | 红色 |
| `bug` | Bug | `Bug` | 红色 |
| `example` | Example | `List` | 次要文字颜色 |
| `quote`（`cite`） | Quote | `Quote` | 次要文字颜色 |

别名使用对应类型的图标与颜色，默认标题为别名本身，首字母大写。其他类型名使用 `note` 的图标与颜色，默认标题为首字母大写的类型名。

颜色引用宿主主题变量，例如蓝色为 `light-dark(var(--color-blue-600), var(--color-blue-400))`。左侧有 3px 竖线，背景为同一颜色的 8%，不加阴影。

#### 解析

`callout` 是块级 `TokenizerExtension`，由 `createCalloutTokenizer()` 在每次解析时创建。

1. 用正则匹配引用块的首行，不匹配时返回 `undefined`，由 marked 的 `blockquote` 处理。
2. 用一个只含默认规则的独立 `Lexer` 调用 marked 自己的 `blockquote` tokenizer，取得范围 `raw` 与去掉 `>` 后的 `text`。延续行等规则由 marked 决定。
3. 去掉 `text` 的第一行，剩余内容交给当前 `Lexer` 的 `blockTokens`，期间把 `lexer.state.top` 设为 `true`。正文因此只在当前 `Lexer` 中解析一次，`marked-footnote` 的编号保持正确。
4. 标题交给 `lexer.inline`，结果保存在 `titleTokens`，并通过 `childTokens` 登记。

节点结构为 `callout(calloutTitle, block*)`。`callout` 的属性为 `kind`（原文写法，例如 `NOTE`）和 `fold`（`""`、`"+"`、`"-"`）。`calloutTitle` 的内容为 `inline*`。

`preserveListCodeTabs` 处理的 token 类型加入 `callout`。`normalizeMarkdownDocument` 与 `normalizeEditorDocument` 清除空 paragraph 的容器加入 `callout`。

#### Preview

- 不能折叠的 Callout 输出 `div.callout`，可以折叠的输出 `<details class="callout">` 与 `<summary>`，`fold` 为 `+` 时带 `open`。没有正文时始终输出 `div`。
- 标题在 `.callout-title` 中，正文在 `.callout-content` 中，首尾块不留外间距。
- 用户的展开状态保存在 DOM 中，重新读取同一个文件后保留。

#### Mixed

- `CalloutView` 显示图标，`contentDOM` 包含标题和正文。Mixed 始终展开正文，`fold` 原样写回。
- 图标上覆盖一个透明的原生 `<select>`，用于更改类型，选项为上表中的类型。更改后 `kind` 使用小写类型名。
- 空标题用 placeholder 显示默认标题。
- 键盘操作：
  - 标题中按 `Enter`：光标后面的文字移到正文开头的新 paragraph。
  - 标题开头按 `Backspace`：Callout 变为引用块，标题文字成为第一个 paragraph。
  - 正文最后一个空 paragraph 中按 `Enter`：光标移到 Callout 外面。
- 输入规则：在引用块第一个 paragraph 的开头输入 `[!note] ` 时转换为 Callout。
- `/` 菜单和 Turn into 增加 Callout，新 Callout 的类型为 `note`。光标在 Callout 正文中时，Turn into 只转换当前块；光标在标题中时不显示 Turn into。

写回首行为 `[!` + `kind` + `]` + `fold`，有标题时加一个空格和标题。正文从下一行开始，每行加 `> `。正文第一个块是分隔线时写为 `***`，是缩进代码时写为围栏代码，其他 Markdown 渲染器才能得到相同的结构。标题写成一行，其中的换行写为 `<br>`。

Mixed 与 Preview 的 Chat 行号计算中，Callout 正文从首行的下一行开始计数。

### 高亮渲染

`==文字==` 显示为 `<mark>`，背景为 `--color-yellow-400` 的 35%，文字颜色不变。

#### 解析

`@tiptap/extension-highlight` 自带的 tokenizer 不支持内容中的 `=`，也会删除两端空白。这里关闭它的 `markdownTokenizer`，注册自己的行内 `TokenizerExtension`：

- 开始的 `==` 后面不能是空白或 `=`。
- 结束的 `==` 前面不能是空白，后面不能是 `=`。
- 查找结束位置时，用 marked 的 `escape` 与 `codespan` tokenizer 跳过转义字符和行内代码。
- 内容可以包含其他行内格式和单个换行。

`if a == b && c == d`、`a === b`、`====` 和代码中的 `==` 保持原样。

#### Mixed

- 工具条增加 Highlight 按钮，快捷键为 `Mod+Shift+H`。粘贴 HTML 中的 `<mark>` 转为高亮。输入规则使用同样的边界条件。
- 写回使用自定义的 mdast 节点 `highlight`：
  - 标记的嵌套顺序为链接、高亮、bold、italic、strike。
  - 文字中相邻的 `=` 写为 `\=`。两侧都是空白的 `==` 保持原样，`a == b` 写回后不变。
  - 内容首尾的空白写为字符引用。
  - `inline-html.ts` 的 `formats` 加入 `mark`，位于最外层。分隔符无法表达的组合使用 `<mark data-agw>`，与现有 bold、italic 的处理相同。
  - 带有 `underline` 的文字按现有规则整体写为行内 HTML，其中的高亮写为 `<mark data-agw><u>文字</u></mark>`。

### 音频、视频和 PDF 嵌入

使用 Markdown 图片语法，引用式写法和 `{width=240px}` 同样有效：

```markdown
![演示](./assets/demo.mp4)
![录音](./assets/call.m4a)
![规格](./docs/spec.pdf#page=3)
```

#### 类型

| 类型 | 扩展名 |
| --- | --- |
| 图片 | `png`、`jpg`、`jpeg`、`gif`、`svg`、`webp`、`avif` |
| 音频 | `mp3`、`m4a`、`aac`、`wav`、`ogg`、`oga`、`opus`、`flac` |
| 视频 | `mp4`、`m4v`、`webm`、`ogv`、`mov` |
| PDF | `pdf` |

没有扩展名或扩展名不在表中的地址按图片处理。`data:` 地址按其中的 MIME 类型处理，支持图片、音频和视频。

#### 读取

`MediaEmbed` 收到地址、说明、标题和宽度后执行以下步骤，地址变化或销毁时中止读取并释放 Blob URL。

1. `classifyMedia(fileUri, src)` 返回类型、来源（`data`、`file`、`remote`、`blocked`）、地址和片段。超出 Project 目录的相对路径、`http:` 和其他协议为 `blocked`。
2. 用 `IntersectionObserver` 等待元素接近可见区域。
3. 项目中的图片直接调用 `fs.readFile`。音频、视频和 PDF 先调用 `fs.stat`：
   - 不超过 20 MiB：自动读取。
   - 超过 20 MiB：显示 `Load video (64 MB)` 按钮，点击后读取。
   - 超过 100 MiB：显示 `This file is larger than 100 MiB.`。
4. 用读取结果创建 Blob URL，交给对应元素。

同一页面最多同时读取 4 个媒体，其余排队。broker 允许每个 extension 同时执行 8 个请求，剩余 4 个留给保存和其他操作。

读取失败时显示说明文字与 `Image unavailable`、`Audio unavailable`、`Video unavailable` 或 `PDF unavailable`，具体原因放在 `title` 中。浏览器无法解码时显示 `This format isn't supported.`。

#### 音频与视频

- 使用带 `controls` 的原生 `<audio>` 与 `<video>`，`preload="metadata"`，不自动播放。宿主禁止扩展页面下载文件，因此设置 `controlslist="nodownload"`。
- 地址中的 `#t=10` 传给播放元素，从第 10 秒开始。
- 视频默认按原始宽度显示，最大为内容列宽度。音频宽度最大为 480px。
- 查看器隐藏时暂停页面中的全部音频和视频。

#### PDF

扩展页面的 CSP 为 `frame-src 'none'`、`object-src 'none'`，并且 iframe 带 `sandbox`，Chromium 自带的 PDF 查看器无法使用。`PdfView` 使用 `pdfjs-dist` 的 `PDFViewer` 在页面中绘制。

- CSP 的 `worker-src` 为 `'none'`。加载 `pdf.worker.mjs` 模块后，pdf.js 使用 `globalThis.pdfjsWorker` 在主线程解析。
- `vite.config.ts` 增加一个插件，把 `cmaps`、`standard_fonts`、`wasm` 和 `iccs` 复制到 `dist/pdfjs/`，实现方式与 Excalidraw 复制字体相同。资源增加约 4 MB。
- 高度为 `min(70vh, 640px)`，页面按宽度缩放，内部滚动。`PDFViewer` 只绘制可见页面及其附近的页面。
- 顶部工具栏显示文件名、上一页、`3 / 12`、下一页。`#page=3` 指定打开时的页码。
- 文字可以选择和复制。文档内链接跳转到对应页面，`http:` 与 `https:` 链接调用 `ui.openExternal`。表单和脚本不启用。
- 带密码的文件显示 `This PDF is password protected.`。
- 销毁时调用 `loadingTask.destroy()`，断开监听器。

#### Mixed

- `ImageView` 把显示交给 `MediaEmbed`，自身处理选中、宽度和地址装饰。图片与视频显示宽度拖动手柄。
- 点击媒体时选中节点，现有浮层可以修改地址和说明，点击同时传给播放控件。
- 媒体内部的键盘事件由媒体处理。按下位置在播放控件或 PDF 页面中时，取消节点拖动，进度条和文字选择可以正常使用。
- 粘贴或拖入音频、视频、PDF 文件时，与图片一样保存到 `./assets/<文档名>/` 并插入图片语法。

#### 搜索与行号

PDF 的文字层位于文档 DOM 中。`PreviewSearch` 收集文字时跳过 `.media-embed`。`previewChatLocation` 计算换行时跳过其中的 `<br>`。

### 外部媒体显示

#### 权限

`manifest.json` 增加 `"hostPermissions": ["https://*:*"]`。宿主做以下修改：

- `HOST_PERMISSION_PATTERN` 增加 `https://*`，可以带端口或 `:*`。`*` 单独作为主机名时只能与 `https` 组合。
- `parseHostPermission` 返回 `host: "*"`，`hostMatches` 对它匹配任意主机。`matchesHostPermissionUrl`、`matchesConnectTarget` 与 `toCspSource` 沿用现有流程。
- 批准窗口与 Extensions 页面在该项后显示 "Any HTTPS address"。

内置 extension 随 Desktop 升级时自动批准新声明。用户自行安装的副本升级后保持停用，等待用户重新批准，这是现有规则。

#### 读取

调用 `api.http.request({ url, signal })`。重定向最多 5 次，每次目标都必须是 HTTPS，由宿主检查。

1. 状态码不在 200～299 时显示 `HTTP 404` 等原因。
2. 按响应的 `Content-Type` 决定类型：`image/*`、`audio/*`、`video/*`、`application/pdf`。缺少该响应头或值为 `application/octet-stream` 时使用扩展名判断。其他类型显示 `The address isn't an image, audio, video or PDF file.`。
3. 用响应内容创建 Blob URL。SVG 通过 `<img>` 显示，其中的脚本和外部资源不执行。

#### 加载时机

- 图片：默认在接近可见区域时自动加载，与 Desktop 对话中的外部图片一致。
- 音频、视频和 PDF：显示 `Load video from example.com` 按钮，点击后加载。
- `http:` 图片：显示 `Only HTTPS images can be loaded`。
- 加载失败与 `http:` 媒体的占位文字旁提供 `Open in browser` 按钮，调用 `ui.openExternal`。

加载外部图片会向图片所在网站发出请求，地址由文档内容决定。设置页增加复选框 **Load external images automatically**，默认选中。取消选中后，外部图片也显示加载按钮。

`settings.json` 升级为版本 3：

```jsonc
{
  "schemaVersion": 3, // 必填，固定为 3
  "documentFontSize": null, // 必填，12 至 28 的整数，null 跟随基础字号
  "loadExternalImages": true // 必填，是否自动加载外部图片，默认 true
}
```

读取版本 1、2 的文件时，`loadExternalImages` 为 `true`，下次保存写为版本 3。

### Preview 勾选任务

#### 文档会话

`PreviewDocument` 用 `documents.openText({ current: true, file, adapter })` 打开文件。适配器提供 `historyGroup`，每次有效勾选使用独立序号。SDK 在宿主提供 `documents.draft` 时使用共享草稿会话，收到草稿变化通知后更新 Preview。Mixed、Source 和 Preview 看到相同的未保存内容，撤销、重做按编辑顺序执行。

- 适配器保存当前文本：`load` 更新文本并渲染，`snapshot` 与 `serialize` 返回文本，`matches` 比较文本，`version` 返回编辑次数。
- 渲染结果继续由 `RecentMarkdown` 缓存。
- 读取失败、按编码重新打开、磁盘变化后的刷新都使用会话的规则。
- `FileViewerParams.fragment` 在 `session.show()` 完成后处理：先展开目标标题，再滚动到该位置。等待期间收到新的打开请求时，只处理最后一次，与 Mixed 相同。
- `canSwitchFile` 在会话状态为 `clean` 且没有待处理的勾选时返回 `true`。在同一个标签中切换查看器时，由宿主等待 `flushDraft()` 完成。切换查看器不会自动保存用户原有的编辑。

#### 任务序号

`renderMarkdown` 按文档顺序给列表任务和 Todo 单元格编号。脚注定义中的任务没有序号，保持 `disabled`。`MarkdownComponents` 增加 `task` 组件，参数为 `checked` 与 `index`。没有传入组件时输出现有的 `disabled` 复选框，静态渲染结果不变。

#### 勾选过程

```mermaid
sequenceDiagram
  actor User as 用户
  participant View as Preview
  participant Doc as PreviewDocument
  participant Session as 文档会话
  User->>View: 点击第 k 个复选框
  View->>Doc: toggleTask(k)
  Doc->>Doc: 查找第 k 个标记在原文中的位置
  Doc->>Doc: 替换一个字符并重新渲染
  Doc->>Doc: 比较新旧文档
  alt 只有第 k 个任务的状态变化
    Doc->>View: 显示新结果
    Doc->>Session: edited()
    alt 勾选前已保存
      Doc->>Session: save()
      Session->>Session: 校验草稿版本与文件内容摘要，保存
    else 已有未保存编辑
      Doc->>Session: flushDraft()
      Session->>Session: 校验草稿版本，更新文本和撤销历史
    end
  else 其他结果
    Doc->>View: 通知错误，文本与文件保持不变
  end
```

- **位置**：`task-source.ts` 用 `mdast-util-from-markdown` 与 `micromark-extension-gfm` 解析原文，按事件顺序记录标记的位置：
  - 列表任务使用 `taskListCheck` 事件的起点。
  - Todo 单元格使用表格正文中 `tableContent` 事件的起点，并检查该处文字是否为任务标记。该处是链接时排除。
  - 脚注定义中的事件排除。
  - 同一份文本只计算一次，第一次勾选时执行。
- **替换**：`[ ]` 改为 `[x]`，`[x]` 与 `[X]` 改为 `[ ]`。
- **校验**：标记数量、每个标记的状态都必须与渲染时的任务一致。新文本解析后的 Tiptap JSON 必须等于旧 JSON 只改变第 k 个 `checked` 的结果。不一致时显示 `This task can't be updated in Preview. Edit it in Mixed.`，不保存。
- **保存时机**：勾选前会话为 `clean` 时自动保存。已有未保存编辑时调用 `edited()` 和 `flushDraft()`，用户在任一查看器执行保存时统一写入。单字符保证适用于勾选前后的草稿，已有编辑的草稿与磁盘文件可能相差多个字符。
- **连续勾选**：立即更新复选框，按顺序提交每次修改。在 Preview 自己发起的自动保存期间继续勾选，后续修改依次保存。取消、保存失败或出现其他编辑时保留未保存状态。
- **冲突**：共享草稿以版本号校验编辑，过期的操作不得覆盖新草稿。文件在读取后被其他进程修改时，由宿主在保存时提供 Overwrite、Reload、Cancel。
- **失败**：保存失败时显示通知，复选框保持新状态，标签显示未保存标记，用户可以按 `Cmd/Ctrl+S` 重试。

会话写入时统一换行符，混用 CRLF 与 LF 的文件会改为数量较多的一种，这与 Mixed 的保存行为相同。

### 表格 Todo 列

```markdown
| Done | Item | Review |
| :-: | --- | --- |
| [x] | 接口 | [ ] 张三 |
| [ ] | 文档 | [ ] 李四 |
```

#### 解析

- 正文单元格的原文以 `[ ]`、`[x]`、`[X]` 开头，并且后面是空白或单元格结尾时，为 Todo 单元格。标题行、`\[ ]`、行内代码和指向已有定义的 `[x]` 链接保持原样。
- `tableCell` 增加属性 `checked`，默认 `null`。`MarkdownTable.parseMarkdown` 检查 token 的 `rows[r][c].text`，匹配时设置 `checked`，并从 paragraph 开头去掉标记和一个空白。

#### Preview

单元格开头显示复选框，后面是剩余内容。勾选与列表任务使用同一套序号、位置和保存过程。

#### Mixed

- `todo-cells.ts` 用 widget decoration 在单元格开头显示复选框，点击切换 `checked`，选区不变。
- 表格工具条增加 **To-do column** 按钮。当前列已经是 Todo 列时，全部 `checked` 设为 `null`；其他情况下，把正文中 `checked` 为 `null` 的单元格设为 `false`。
- 在正文单元格开头输入 `[ ] ` 或 `[x] ` 时转换为 Todo 单元格。光标在 Todo 单元格开头时按 `Backspace` 去掉复选框。
- 插入行之前是 Todo 列的列，新单元格的 `checked` 为 `false`。`EditTable` 覆盖 `addRowBefore` 与 `addRowAfter`，工具条和 `Tab` 新增行都经过这里。
- `TableNormalization` 重建单元格属性时保留 `checked`，标题行的 `checked` 为 `null`。
- 写回时单元格以 `[ ]` 或 `[x]` 开头，有内容时加一个空格和内容。

### Preview 标题折叠

- 文档顶层、后面有所属内容的标题在左侧显示折叠按钮。鼠标悬停、键盘聚焦或标题已折叠时可见。引用块、列表和 Callout 中的标题没有按钮。
- 折叠范围从标题的下一个块开始，到下一个级别相同或更高的标题之前结束。脚注区始终显示。
- 折叠状态以标题 id 记录，按文件保存在页面内存中。重新读取文件、切换文件再返回后保留，关闭或重新加载查看器后全部展开。

实现：

1. `assignHeadingIds` 给可以折叠的顶层标题设置 `foldable`。`HeadingNode` 在存在 `headingToggle` 组件时输出按钮。
2. `HeadingFolds` 依次遍历 `article.children`，对折叠范围内的元素设置 `hidden`，其他元素移除 `hidden`。一次遍历处理全部标题，耗时与顶层块数量成正比。DOM 结构不变，`previewChatLocation` 的块对应关系保持有效。
3. 折叠状态或渲染结果变化后，在 layout effect 中重新执行。

`revealElement(element)` 展开元素所在的 `<details>` 与折叠标题，在以下操作滚动之前调用：

- 点击大纲项、文档内锚点、脚注引用和返回链接。
- 从其他文件打开带锚点的链接。
- 搜索跳转到匹配。搜索仍然统计折叠内容中的匹配。关闭的 `<details>` 中，Range 仍返回非零的位置和尺寸，因此先展开，再测量位置。

`hidden` 标题的位置为 0，会破坏大纲当前项的二分查找。`useActiveHeading` 增加参数 `visible`，内容为当前可见标题在大纲中的序号，查找只在这些标题中进行。阅读折叠章节时，当前项为被折叠的标题。Mixed 不传这个参数。

### 大纲中的 5、6 级标题

- 删除 `OUTLINE_LEVELS` 与 `isOutlineLevel`。`OutlineHeading.level` 使用 `@tiptap/extension-heading` 的 `Level`，Mixed 与 Preview 收集全部六级标题。
- `outline.css` 增加 `data-depth` 为 4 和 5 的缩进，每级 12px。缩进继续以文档中的最高级标题为起点。
- 只有 5、6 级标题的文档在 Preview 中显示大纲。

## 接口文档

### `hostPermissions`【修改】

| 写法 | 匹配范围 |
| --- | --- |
| `https://*` | 任意主机的 443 端口 |
| `https://*:8443` | 任意主机的 8443 端口 |
| `https://*:*` | 任意主机的任意端口 |

现有写法的含义不变。`http://*`、`ws://*` 和 `wss://*` 校验失败。`manifest.schema.json` 由同一个正则生成。

旧版 Desktop 无法识别新写法。Markdown 1.2.0 声明 `desktop.minHostVersion` 为 `0.6.6`。开发构建使用 Desktop 包版本与最近发布标签中的最高版本，正式构建使用发布版本。

Extension API、RPC 与 Server 接口不变。

## 外部依赖风险

- **`pdfjs-dist`**：在主线程解析时，页数很多或图像复杂的 PDF 会占用页面的主线程。`PDFViewer` 限制同时绘制的页面数量，超过 20 MiB 的文件由用户点击后加载。升级版本时需要重新验证 `globalThis.pdfjsWorker` 的加载方式。
- **marked**：Callout 依赖 `Tokenizer.blockquote`、`Lexer.inline` 和 `lexer.state.top`。升级 marked 时由单元测试检查。
- **外部网站**：网站可能拒绝请求、限制频率或返回其他类型。失败只影响对应媒体。

## 测试计划

### 已验证的原型

- 使用现有解析配置加入 Callout tokenizer，验证嵌套、列表项中的 Callout、延续行、只有标题、正文以分隔线或缩进代码开头，以及 Callout 内外共用脚注编号。顶层 token 的 `raw` 连接后等于原文。
- 高亮写回规则用 20,000 组包含 `=`、`\`、空格和中文的随机内容验证，读取结果与原内容相同。
- 任务位置在嵌套列表、引用块、CRLF、脚注、代码块、列表中的表格和链接定义等 15 组输入中与 marked 的结果一致。
- Chromium 153 中，使用 `buildRestrictedExtensionCsp` 的响应头和相同的 iframe `sandbox`，`pdfjs-dist` 6.5.438 可以显示 12 页中文 PDF 并选择文字，没有 CSP 违规。WebM 的 Blob URL 可以播放，`#t=1` 从第 1 秒开始。

### 单元测试

在 `src` 目录执行 `pnpm --filter @agw/extension-markdown typecheck`、`lint`、`test` 和 `format:check`。

- **Callout**：
  - 全部类型、别名、未知类型、大小写、折叠标记和行内标题的渲染结果。
  - `> [!NOTE]文字`、`> \[!NOTE]` 和首行之后的 `[!NOTE]` 保持普通引用块。
  - Mixed 修改正文、标题和类型后的写回结果，重新读取后文档相同。
  - `Enter`、`Backspace`、输入规则、Turn into 与撤销。
- **高亮**：上述边界条件；与 bold、italic、`underline`、链接、行内代码和表格单元格的组合；工具条、快捷键和粘贴 `<mark>`。
- **随机编辑**：`test-random-edits.ts` 的标记加入 `highlight`，块类型加入 `callout`，操作加入 Todo 单元格切换和插入行。
- **媒体**：
  - `classifyMedia` 的全部扩展名、片段、`data:`、`http:` 和超出目录的路径。
  - 20 MiB 与 100 MiB 边界、排队数量、中止读取和 Blob URL 释放。
  - 外部响应的状态码、`Content-Type`、缺少响应头和设置关闭时的按钮。
  - 设置文件版本 1、2 的升级。
- **勾选**：
  - 写入请求中的文本与原文只相差一个字符，编码、BOM 和 `expectedSha256` 正确。
  - 连续点击、保存期间再次点击、写入失败、冲突后的三种选择。已有未保存编辑时只更新共享草稿，撤销一次恢复勾选前的文本。过期的版本不能覆盖其他查看器的编辑。
  - 脚注中的任务不可勾选。标记数量不一致时不发出写入请求。
- **Todo 列**：解析、写回、列切换、插入行、删除标题行、`Backspace`，以及修改其他单元格后标记不变。
- **折叠**：各级标题的范围、连续标题、嵌套折叠、脚注区、重新读取后的状态、已删除标题的状态。
- **大纲**：六级标题的顺序与缩进；`visible` 参数下的当前项。
- **宿主**（`pnpm --filter @agw/desktop test`）：`https://*` 的三种写法、无效组合、CSP 表达式、重定向到 `http:` 的拒绝，以及出站代理对任意主机 `CONNECT` 的判断。

### 集成测试

修改 `src/clients/desktop/src/main/extensions.integration.ts`，在 Electron 中验证排版、解码和网络行为。每次运行前按 `AGENTS.md` 请求用户确认。

1. MP4（H.264、AAC）、MOV、MP3 和 WebM 可以播放，进度条可以拖动，视频可以全屏。切换标签后播放暂停。
2. PDF 在 Preview 与 Mixed 中显示，翻页、文字选择、内部链接和 `#page` 有效，页面没有 CSP 违规。
3. 外部 HTTPS 图片显示，请求不含 Cookie 与 Referer。取消自动加载后，点击按钮之前目标服务收到 0 个请求。
4. Preview 勾选列表任务和 Todo 单元格后，磁盘文件只改变一个字符。切换到 Mixed 后显示新状态。
5. Mixed 或 Source 有未保存修改时，Preview 显示修改后的文本。勾选后磁盘文件保持原样，切回其他查看器能看到两次修改并分别撤销、重做。主动保存后文件包含两次修改。其他进程修改文件时验证保存冲突。
6. 折叠章节后，点击大纲项、锚点和搜索匹配都能展开并滚动到目标，当前项正确。
7. 浅色、深色和提供工作区背景的主题中，Callout、高亮、媒体与折叠按钮的颜色清晰可见。窗口宽度小于 768px 时折叠按钮在内容区域内。
