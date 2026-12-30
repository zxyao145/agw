# Conversation 消息中的 Mermaid 图表

## 背景

用户在 Conversation 中粘贴 Mermaid 源码，或者 Agent 用流程图说明执行过程时，消息只显示代码。用户需要直接阅读图表，也需要保留源码，方便复制和修改。

Web 使用 `MdCard`，Desktop 通过 `MarkdownRendererProvider` 注入 `TiptapMarkdown`。两者都把带围栏的代码块交给 `@agw/chat` 的 `MarkdownCodeBlock`。在这里增加图表视图，沿用现有代码块工具栏和对话图片预览。

## 设计目标

### 功能目标

1. 在消息正文中显示 Mermaid 图表。
2. 流式输出时，在每个代码块的围栏闭合后显示图表。
3. 支持查看源码、复制源码和放大图表。
4. 图表无法显示时，保留源码并说明原因。

### 技术目标

- Web 和 Desktop 的新消息与历史消息遵循相同规则。Mobile 使用 `@agw/chat-native` 的 `EnrichedMarkdownText`，继续显示代码块。
- 消息仍然保存和传输原始 Markdown。整条消息的复制、导出和重新发送沿用现有消息数据。Server、数据库、SignalR 和 `@agw/chat-core` 保持不变。
- 客户端按需加载工作区已有的 Mermaid 12.0.0。图表在本地生成，源码不发送给外部服务。
- 消息内容按不可信输入处理。图表无法访问宿主 DOM、Desktop bridge 和网络，渲染配置与 Agentflow 页面相互独立。

## 总体设计

以下流程图也可以作为 Conversation 的验收样例。复制本节的 Mermaid 代码块发送后，应能在消息里看到同一张图表。

```mermaid
flowchart TD
    Web[Web · MdCard] --> Block[MarkdownCodeBlock]
    Desktop[Desktop · TiptapMarkdown] --> Block
    Block --> Ready{Mermaid 围栏已闭合且源码非空？}
    Ready -->|否| Source[显示源码]
    Ready -->|是| Render[在隔离页面中调用 mermaid.render]
    Render -->|成功| Image[ConversationImage]
    Render -->|失败| Error[显示错误和源码]
    Image -->|点击图表| Preview[ConversationImagePreview]
    Image -->|查看源码| Source
```

## 详细设计

### 在消息正文中显示 Mermaid 图表

`MarkdownView` 通过内部 Context 向 `MarkdownCodeBlock` 传递是否启用图表，默认关闭。以下消息内容启用图表。

- `TextContent` 显示的用户消息、Agent 回复和 Markdown 格式的 Result。根据 `sourceType` 排除 `FunctionCallContent` 和 `FunctionResultContent`。
- `PlanCard` 的正文及前后说明。
- `Reasoning` 展开后的完整内容。折叠摘要和提问选项预览保持默认行为。

JSON、纯文本和错误消息沿用各自的组件。两个 Markdown 渲染器遵循相同的显示规则。

1. Markdown 解析器已提供语言名和代码正文。语言名取围栏信息的第一个词，忽略大小写，精确匹配 `mermaid`。例如 `Mermaid title=login` 可以显示图表。行内代码、缩进代码、无语言代码块、`mermaid-js` 和外层示例代码中的 Mermaid 原文保持原样。
2. `MarkdownCodeBlock` 复用语言标题、复制按钮和源码区域。符合条件时显示 `MermaidBlock`，每个代码块独立维护视图和渲染结果。普通代码块沿用现有交互。
3. 图表占用代码块正文区域。小图保持自然尺寸，超宽图按比例缩至消息宽度。长流程图只按宽度缩放，图表通过 `className` 覆盖 `ConversationImage` 的 `max-h-70`，纵向滚动交给现有消息区域。图片去掉额外边框和阴影。浅色主题使用 `neutral`，深色主题使用 `dark`，图片背景取宿主的 `--background` 计算值。

### 流式输出时，在每个代码块的围栏闭合后显示图表

两个解析器在输入尚未结束时都能产生代码块节点。`fenced` 只表示块的写法。需要从解析器取得结束围栏，给 `MarkdownCodeBlock` 增加可选的 `mermaidClosed` 标记。

- **共用判断**　在 `@agw/chat` 使用工作区 catalog 的 `mdast-util-from-markdown`。通过 `mdastExtensions` 的 `enter.codeFencedFence` 记录当前 `code` 节点收到的围栏事件。第一次为开始，第二次为结束。反引号、波浪线、围栏长度、缩进和嵌套由 Markdown 解析器判断。
- **Web**　在 `md-card.tsx` 的 remark 插件中注册上述扩展。通过 `data.hProperties` 将 `data-fence` 传给 `code` 节点，`pre` 从子节点读取 `open` 或 `closed`。缩进代码没有这个标记。将 `pre` 及列表等父级组件移到模块作用域，后续文字增长时保持已显示图表的组件实例。
- **Desktop**　在 `markdown-extensions.ts` 的 `FencedCodeBlock.parseMarkdown` 中，仅对 Mermaid 围栏的 `token.raw` 调用带有同一扩展的 `fromMarkdown`，将结果写入节点属性。源码仍取 `token.text`。`CodeBlockNode` 传递标记，`MarkdownBlock` 的节点签名会反映围栏闭合，即使源码本身没有变化。

**显示时机**

- 围栏未闭合时，实时显示已收到的源码。空白代码块、用户停止生成后仍未闭合的代码块以及同样内容的历史消息都保留源码，不调用 Mermaid。
- 围栏闭合且源码非空时，当前代码块进入渲染状态。保留源码，标题栏显示 `Rendering diagram…`。图片解码成功后原位显示图表。一条回复中可以先看到第一张图表，同时继续接收第二段源码。
- 同一代码块挂载期间，追加后文、复制、切换视图和调整窗口宽度均沿用已有图片。源码变化时立即清除旧结果。主题变化时保留当前图片直到新图片就绪，用户选择的源码视图保持不变。
- 同一个页面按顺序处理图表。每次渲染分配独立的请求序号和 SVG id。开始执行前和异步返回后均检查当前版本。组件卸载或输入变化时取消尚未执行的请求，丢弃已经过期的结果和错误。

### 支持查看源码、复制源码和放大图表

- **图表视图**　标题栏左侧显示 `mermaid`，右侧提供 `Show source` 和 `Copy code`。点击图表或聚焦后按 Enter、空格，打开现有 `ConversationImagePreview`。支持缩放、平移和 Esc 关闭。关闭时恢复焦点与滚动位置。
- **源码视图**　提供 `Show diagram`、现有自动换行开关和 `Copy code`。两个视图共用同一份 `code`，复制内容只含围栏内部的源码，保留缩进和源码本身的换行。按钮使用 `@agw/components` 的 `Button` 和 `lucide-react` 图标，提供键盘操作及可读名称。
- **图片生成**　在隔离页面中将 SVG 转成独立图片。按 `viewBox` 设置自然宽高，移除宽度限制，补充背景，使用 `XMLSerializer` 保留中文及 `foreignObject` 的命名空间。宿主将结果编码为 `data:image/svg+xml`，交给 `ConversationImage`。优先用图表的可访问标题作为替代文字，默认使用 `Mermaid diagram`。
- **消息列表**　图片地址由消息组件和当前预览各自持有。虚拟列表移除原消息后，已打开的预览仍可使用。关闭预览或切换 Conversation 后释放对应引用。高度变化沿用 `virtualizer.measureElement` 和 `MessageScrollArea`，用户向上阅读时保持当前位置。

### 图表无法显示时，保留源码并说明原因

错误只影响当前代码块。终止本次渲染，显示源码、换行和复制按钮。错误提示以纯文本放在源码上方，通过 `role="status"` 通知读屏工具。

- 语法错误显示 `Invalid Mermaid diagram`，解析器提供行号时附上行号。
- 源码超过 50,000 个 UTF-16 代码单元时直接提示长度上限。使用 Mermaid 的 `maxEdges: 500`，布局引擎报告超过连线限制时显示对应提示。
- 资源加载、隔离页面初始化、布局或图片解码失败时显示 `Unable to render Mermaid diagram`。加载隔离页面和等待渲染结果各自设置 15 秒超时。超时后移除该页面，下一次请求重新创建。不插入 Mermaid 的错误 SVG，不记录消息源码或完整解析异常。
- 后续代码块继续处理。源码发生变化且重新满足条件时再次渲染。

### 本地渲染与隔离

Agentflow 页面会调用 `mermaid.initialize({ securityLevel: "loose" })`。对话在独立的浏览器上下文中运行 Mermaid，避免两个页面互相改变配置。

1. **加载资源**　`@agw/chat` 声明 `mermaid: catalog:`。主页面首次需要图表时，通过 `new URL("mermaid/dist/mermaid.min.js", import.meta.url)` 读取随应用发布的静态资源。只接受构建生成的本地地址，拒绝重定向。预渲染阶段只输出源码。
2. **创建渲染页面**　每个宿主文档按需共用一个可计算布局、位于屏幕外的 `iframe`，设置 `sandbox="allow-scripts"`、`aria-hidden="true"` 和 `tabIndex={-1}`。`srcdoc` 只包含受信任的本地库和固定启动代码。CSP 使用 `default-src 'none'`，脚本仅允许本次创建的 nonce，允许图表内联样式，禁用表单和 base URL。子页面不发起资源请求。
3. **传入数据**　每次请求建立单独的 `MessageChannel`，向子页面传输 SVG id、源码、主题、背景色和回复端口。子页面只接受直接父页面发送的请求。宿主只处理该端口的返回值，请求完成后关闭端口。源码不拼入 HTML、脚本或 URL。
4. **生成图片**　按主题初始化 Mermaid，设置 `startOnLoad: false`、`securityLevel: "strict"`、`suppressErrorRendering: true`。保留默认 `secure` 项，额外保护 `theme`、`themeVariables`、`themeCSS` 和 `dompurifyConfig`。调用 `mermaid.render`，只使用图片内容，忽略 `bindFunctions`。宿主只通过图片元素显示结果，禁止把返回的标记插入宿主 DOM。参见 [Mermaid 12 安全配置](https://mermaid.js.org/v12/config/schema-docs/config-properties-securitylevel.html) 和 [SVG 图片的浏览器限制](https://developer.mozilla.org/en-US/docs/Web/SVG/Guides/SVG_as_an_image#restrictions)。
5. **Desktop 边界**　`ExtensionIframeManager.allowRequest` 限制工作区子页面请求，库文件由主页面读取。在 UTM 验证 `watchWindow` 中的 `will-frame-navigate` 是否拦截初始 `about:srcdoc`。如果拦截，主进程按可信主窗口登记的渲染 frame 身份，仅放行主页面为该空白直接子页面发起的首次 `about:srcdoc` 导航。保留后续导航、扩展页面、网络和权限检查。渲染页面无扩展身份和 IPC 权限。

## 测试计划

### 已验证的原型

- 使用 remark 与 marked 的实际解析结果验证了 8 组围栏输入，两条路径对闭合状态的判断一致。
- 本地 Chromium 中，本文流程图在 `neutral` 和 `dark` 主题下都能解码为 511 × 942 的 SVG 图片。现有 `MdCard` 可以完整复制图表源码，`ConversationImagePreview` 可以打开、缩放并关闭图片。语法错误后，下一张图表仍能生成。子页面没有发起网络请求。
- 独立的 Next.js 生产静态导出生成了带内容指纹的 Mermaid 资源，文件内容与工作区安装的文件逐字节一致。下列用例用于验证应用接入后的行为。

### 单元测试

- 在 `registerMarkdownRendererCases` 中让两种渲染器执行同一组输入。覆盖大小写、附加信息、两种围栏、CRLF、嵌套列表与引用、结束围栏过短、围栏后跟文字、空白源码、普通代码和示例中的代码块。
- 依次传入部分源码、完整源码、结束围栏和后续正文。验证闭合标记只在结束围栏出现时改变。覆盖同一条消息中一张完整图表和一段未完成源码。
- 在 `presented-message.test.ts` 中验证正文、Plan、Reasoning 展开与折叠、工具内容和结构化 Result 的显示范围。验证整条消息的复制内容仍是 Markdown。

### 浏览器与集成测试

- 在 `@agw/chat` 的 `browser-tests` 中用 Chromium 和工作区 Mermaid 运行两种渲染器。验证本文流程图、中文标签和时序图可以解码，尺寸大于零。验证源码切换、逐字复制、键盘预览、缩放、关闭及焦点恢复。
- 逐段追加消息，检查已完成的图片元素保持挂载。切换主题、快速更新源码、滚动到虚拟列表之外、在预览中切换 Conversation，确认旧请求不会覆盖当前内容，列表不会抢走阅读位置。
- 验证无图表的对话不加载图表资源。检查语法错误、长度边界、受保护配置、图表链接和外部图片，确认没有子页面网络请求、宿主导航或脚本执行。错误图表后面的正确图表仍能显示。
- Web 验证开发模式和生产静态导出。Desktop 自动化和端到端测试在本地 UTM 的 macOS 中运行，验证 `agw://app` 资源加载、初始子页面导航、图片预览和 Agentflow 同时打开时的配置隔离，并验证扩展页面原有的访问限制。
