# Agw Desktop 扩展界面从 WebContentsView 迁移到 iframe

## 名词解释

- `extensionId` 是 manifest 中的扩展 ID。`instanceId` 是 Desktop 用于查找安装状态、授权、数据目录和代理的实例 ID。本地扩展和内置扩展沿用 `extensionId`。Server 扩展沿用 `extensionInstanceId()` 对 `[serverId, userId, extensionId]` 计算的 `server-<SHA-256>`。同一个实例升级时继续使用原来的 ID。[实例计算规则](../../src/clients/desktop/src/main/extensions/extension-instance.ts)
- `instanceKey` 标识工作台里的一个视图位置。`frameId` 标识一次视图创建，`pageId` 标识其中一份已提交的文档。`hostInstanceId` 标识当前工作台运行周期。重新加载文档时，旧 `pageId` 立即失效。
- 文中的网页 origin 指 `agw-extension://<instanceId>`。现有 `ServerExtensionOrigin` 保存 `serverId` 和 `userId`。Server 包的 `releaseHash` 绑定具体版本的文件和授权上下文。

## 背景

Desktop 主进程用 `ExtensionViewManager` 创建扩展页面。工作台用 `ExtensionViewSlot` 占位并上报位置，主进程设置原生视图的边界和可见性。菜单、通知或图片预览覆盖扩展时，宿主需要截取画面，等截图显示后再隐藏原生视图。迁移后，工作台可以用 DOM 完成布局、裁剪、遮挡和焦点管理。[视图管理](../../src/clients/desktop/src/main/extensions/extension-view-manager.ts) · [宿主遮挡处理](../../src/clients/desktop/renderer/src/runtime/extensions/host-overlay-tracker.ts)

普通 iframe 使用所属窗口的 Electron `session`。因此，扩展 UI 的网页存储按 origin 隔离，宿主代发请求继续使用实例专属的持久化 `session`。UI 与宿主共享浏览器分区带来的限制包括共享容量压力、不同的存储清理方式，以及无法保证每个扩展拥有独立的 renderer 进程。[Electron WebPreferences](https://www.electronjs.org/docs/latest/api/structures/web-preferences) · [浏览器存储分区](https://privacysandbox.google.com/cookies/storage-partitioning)

### 本地验证

UTM 的 macOS 26.6.2 ARM64 使用 Desktop 当前的 Electron `44.4.3` 和 Chromium `152.0.7977.130`。测试窗口使用直连网络，接收端在虚拟机内计数。两次基础验证的结果相同。[Desktop 依赖版本](../../src/clients/desktop/package.json) · [Electron 发布记录](https://releases.electronjs.org/release/v44.4.3)

- 对照页发起 HTTP、WebSocket 及 WebRTC ICE 收集。接收端记录到 1 次 HTTP 请求、1 次 WebSocket 连接、5 个 STUN/UDP 数据包和 1 次 TURN/TCP 连接。给 `agw-extension://` 文档加上 `Connection-Allowlist: (); webrtc=block` 后，四项新增计数均为 0。
- 两个 iframe 分别经 `MessageChannel` 发送 `http.request` 消息。验证程序按预先绑定的实例调用真实的 `ExtensionHttpClient`、`ExtensionSessionFactory` 和两个 `ExtensionEgressProxy`。两个请求访问同一 HTTP 服务的不同路径，各自命中所属代理并收到 200。这里验证了传输和路由，完整的 SDK 握手、鉴权、撤销和并发仍需集成测试。
- 补充验证使用 `Connection-Allowlist: (response-origin); webrtc=block`。同源 ES module、模块导入、CSS 和本地 `fetch` 均可用，四项外部接收计数增量仍为 0。测试特意在 CSP 中放行对照 HTTP 和 WebSocket 地址，以便确认响应头的作用。
- 两个 `agw://app` 窗口使用同一持久化 `session`。同一扩展的两个 iframe 能共享 `localStorage`、IndexedDB 和 `BroadcastChannel`，另一个 origin 保存自己的数据。关闭页面后对实例 A 执行 `session.clearData`，指定 `origins`、`origin-in-all-contexts`、`localStorage` 和 `indexedDB`，重开时仍能读到原值。通过同一顶层站点下的 A 维护页清理后，A 重开时两项均为空，B 仍可读取原值。

## 设计目标

### 功能目标

1. 工作台视图与弹窗
2. 后台逻辑与生命周期
3. 页面加载与网络限制
4. 页面身份与权限控制
5. 独立代理与宿主代发
6. 存储隔离、迁移与卸载
7. 版本切换与故障恢复

### 技术目标

- 六类扩展 UI 均可在 iframe 内运行。宿主弹层覆盖这些页面时，`capturePage()` 调用次数为 0。切换保留的标签页时，文档、编辑历史和未保存内容连续。
- 受限文档只能加载本实例的包内资源及宿主提供的 SDK。外部 HTTP、WebSocket、STUN/UDP 和 TURN/TCP 的接收计数均为 0，宿主自身的 API、SignalR 和登录保持可用。
- 同一目标地址的并发请求逐条归属到正确的实例和代理。越权、撤销后的请求及过期页面的请求均在执行前拒绝。
- 数据迁移可以中断后继续，删除一个实例的数据后再次加载为空，其他实例与工作台的数据完整。保留现有全局 128 个 frame、单实例 32 个 frame 的上限，包含正在创建和隐藏的 frame。

## 总体设计

本方案引入 Desktop API 2 作为扩展作者声明已适配 iframe 的入口。工作台的 `ExtensionHost` 负责 UI 生命周期，主进程负责页面身份、协议和 Electron 会话，Extension Host utility process 继续执行 RPC 校验、文件操作、Server 调用和代理转发。扩展代码只运行在沙箱页面内。

```mermaid
flowchart TB
    subgraph UI["工作台与悬浮弹窗 · 共用工作台 session"]
        Shell["可信顶层页面与 preload"]
        A["扩展 A iframe · origin A"]
        B["扩展 B iframe · origin B"]
        A -->|MessagePort| Shell
        B -->|MessagePort| Shell
    end
    subgraph Main["Electron 主进程"]
        Registry["ExtensionRuntime 与 ExtensionFrameRegistry"]
        Protocol["agw-extension 协议与响应头"]
        Client["ExtensionHttpClient"]
        SA["实例 A session"]
        SB["实例 B session"]
    end
    subgraph Utility["Extension Host utility process"]
        Broker["UtilityExtensionBroker 与 ExtensionBridgeBroker"]
        PA["实例 A 出站代理"]
        PB["实例 B 出站代理"]
        Files["文件授权与实例数据目录"]
    end
    BG["可选后台 WebContentsView · 每实例独立沙箱"]
    Shell -->|登记与撤销| Registry
    Registry -->|绑定文档与端口| Broker
    Protocol -->|本地资源| A
    Protocol -->|本地资源| B
    Shell -->|按页面转交 RPC| Broker
    BG -->|原有 preload 通道| Broker
    Broker -->|文件操作| Files
    Broker -->|校验后的 http.request| Client
    Client -->|按 instanceId 选择| SA
    Client -->|按 instanceId 选择| SB
    SA --> PA
    SB --> PB
    PA -->|按批准的地址转发| Target["目标 HTTP 服务或上游代理"]
    PB -->|按批准的地址转发| Target
```

工作台和弹窗使用相同顶层站点，便于共享同一扩展的网页偏好。后台继续独立运行，保留现有计时器、命令、系统悬浮按钮和故障处理。需要跨 UI、后台和版本持久保存的数据使用 `context.extension.storageUri`。

## 详细设计

### 工作台视图与弹窗

`ExtensionHostProvider` 在工作台文档中持有稳定的 iframe 容器，按 `frameId` 管理节点。`ExtensionViewSlot` 把可见内容区域登记给容器。单次挂载期间固定 iframe 的父节点，布局切换只更新位置、裁剪和可见性。滚动、窗口缩放和分隔条拖动时，复用 `ExtensionLayoutSampler` 的测量结果，在 renderer 内用 CSS 像素定位。区域为空、尚未登记或页面隐藏时禁用指针和键盘交互。宿主给 iframe 设置可读的 `title`，沿用 `welcome` 和 `theme.changed` 同步主题。重新加载前按当前实例核对未保存修改，取消时保留文档。[实例键](../../src/clients/desktop/renderer/src/runtime/extensions/workspace-ids.ts) · [视图生命周期](../../src/clients/desktop/renderer/src/runtime/extensions/extension-host.ts)

- **侧栏 `sidebarView`** 使用 `sidebarInstanceKey(viewId)`。Ribbon、标题、折叠按钮和尺寸由工作台控制，iframe 填满内容区域。切换到其他侧栏时沿用 `acquireView` 的引用计数和延迟释放，最后一个持有者离开后卸载。Git 的 Repositories 视图是验收样例。
- **主区 `mainView`** 使用 `tabInstanceKey(tabId)`。同一视图的不同标签页分别创建 iframe。声明 `retainContextWhenHidden` 的页面隐藏时调用 `onHide`，重显时调用 `onShow`。其他页面隐藏后卸载。重复打开时按现有参数和打开序号通知页面。
- **文件查看器 `fileViewer`** 使用 `fileViewerInstanceKey(tabId, viewId)`。文件树、标题、More 菜单、Source 和查看器选择由宿主管理。首次通过 `onLoad(api, { file })` 交付文件，加载期间文件变化或重新显示时再发 `onShow({ file })`。在 Mixed、Preview、Source 间切换时保留查看器文档。保存状态、标题操作和未保存标志按页面登记。沿用 `documents` 的编码、内容哈希、冲突确认和保存流程。切换 Project 时释放已保存页面，保留未保存页面和原来的 Project 身份，切回后再接续编辑。
- **设置页 `settings`** 使用 `settingsInstanceKey(instanceId)`，只加载 `contributes.settings.entry`。宿主控制路由和返回操作，扩展通过现有文件 API 保存设置。离开前完成已开始的保存或显示失败状态，释放页面时取消监听。安装、启用和权限审批仍在可信的原生确认窗口完成。
- **工作台表单 `workspaceDialog`** 只接受调用扩展已声明的 `mainViews`。宿主用共享 Dialog 组件创建遮罩、焦点范围和独立挂载点。先挂载隐藏的 iframe，握手与 `onLoad` 成功后再显示并聚焦。只有对应表单页面可以调用 `ui.closeWorkspaceDialog` 返回 JSON 结果。取消、调用页关闭或作用域变化时按现有流程结束，结果只交付一次。
- **系统悬浮弹窗 `floatingPopup`** 由主进程保留独立 `BrowserWindow`，负责屏幕位置、置顶、跟随按钮和尺寸。窗口加载 `agw://app/` 下的专用宿主页，使用和主窗口相同的 UI session，配备只管理本弹窗的 preload。宿主页内部铺满一个 iframe。主进程复核 `buttonId`、后台页面、所属实例和声明的 `mainViews`，传入 `{ floatingPopup: true }`。再次点击、`ui.closeFloatingPopup()`、按钮注销或后台结束时统一关闭窗口并复原按钮状态。[悬浮按钮](../../src/clients/desktop/src/main/extensions/extension-floating-button.ts)

菜单、Toast、图片预览和工作台遮罩在宿主 DOM 中绘制。窗口级菜单用宿主测得的 iframe 矩形换算局部锚点，约束到可见范围。模态期间将其余区域设为 `inert`，结束后仅向仍存活且可见的原页面恢复焦点。拖动分隔条时由宿主捕获指针，结束、取消或失焦时解除。通过宿主菜单和受限的快捷键消息处理关闭标签、Esc 等操作，编辑、输入法与 `Cmd/Ctrl+S` 由当前页面处理，每个动作只执行一次。

iframe 路径停用原生布局 IPC、截图、隐藏和恢复流程。兼容期 `HostOverlayTracker` 只处理仍存在的原生视图及悬浮聊天按钮的遮挡。主窗口的 `FloatingChatButtonView` 是宿主控件，与扩展的系统悬浮按钮、`floatingPopup` 分别管理。扩展菜单与表单按现有规则控制该按钮是否可见。

### 后台逻辑与生命周期

1. `ExtensionHost.activate` 检查安全模式、安装状态、版本和已批准权限。主进程完成数据迁移、创建实例目录并启动代理。只有以上步骤全部成功，才能创建扩展页面。
2. 声明 `background` 的扩展沿用一个独立的 `WebContentsView`，使用实例专属 session、隔离 preload、`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false` 和 `backgroundThrottling: false`。该页面在窗口之外运行。API 2 后台也采用本地资源策略及 SDK 代发，`frame-ancestors 'none'`。utility process 继续运行受信任的宿主服务。
3. 安装或更新时按 `lastActivatedVersion` 调用 `onInstalled`，随后调用 `activate`。成功后注册视图和命令，记录激活版本。无后台的扩展直接注册贡献项。关闭最终一个 UI 页面后，已激活的后台仍可接收命令。
4. 停用时停止接受新调用，依次结束 UI 的执行会话和 `onUnload`、后台的 `deactivate`，再释放监听、请求、悬浮窗口、临时授权和代理。重复关闭共用同一次清理。撤销、宿主退出和崩溃时直接使相关授权失效，清理不依赖扩展回调成功。

沿用 15 秒握手与激活回调超时、1 秒视图卸载和 5 秒后台停用超时。隐藏、窗口最小化与系统休眠分别处理。恢复时先校验页面和当前身份，再恢复心跳，防止计时器节流造成误判。[现有激活流程](../../src/clients/desktop/renderer/src/runtime/extensions/extension-host.ts) · [心跳与端口管理](../../src/clients/desktop/src/extension-host/utility-broker.ts)

### 页面加载与网络限制

在工作台使用的 `session.protocol` 上注册一次 `agw-extension`，按 URL 的 host 查找已激活实例。后台独立 session 继续使用按实例绑定的处理器。两条路径复用 `createExtensionProtocolHandler` 的包路径、真实目录、SDK 资源和文件类型校验。[协议处理器](../../src/clients/desktop/src/main/extensions/extension-protocol.ts) · [Electron protocol](https://www.electronjs.org/docs/latest/api/protocol)

1. 主进程根据已验证的 manifest 和视图类型计算入口。本地资源使用 `agw-extension://<instanceId>/<entry>`，Server 资源沿用 `/__agw/releases/<releaseHash>/<extensionId>/<entry>`。解析 URL 后逐项核对 scheme、host、路径和版本，拒绝附带用户名、密码或端口的地址。只允许登记版本中校验过的文件和宿主保留的 SDK 路径。绝对路径 `/__agw/sdk.js` 按已登记页面的 API 版本解析。请求头里的 Referer 只供定位，授权依据来自主进程登记。
2. 主窗口与弹窗的顶层文档只允许嵌入已登记的扩展入口。iframe 使用 `sandbox="allow-scripts allow-same-origin"`，由不同的 scheme 和 host 保证与顶层跨源。禁止扩展创建子页面、顶层跳转、任意弹窗、下载、提交表单和打开外部协议。外部网页通过 `ui.openExternal` 执行现有域名检查及确认。子页面的导航绝不能触发宿主自动调用 `shell.openExternal`。
3. 每个 UI 文档由主进程在响应头写入以下策略。生产顶层 origin 为 `agw://app`。开发模式使用当前已验证的 renderer 精确 origin，弹窗和维护页使用同一个顶层站点，开发数据与正式数据分别管理。所有可作为文档的响应均使用受控策略，拒绝未经登记的入口、跨版本资源、路径越界和重定向。

```http
Connection-Allowlist: (response-origin); webrtc=block
Content-Security-Policy: default-src 'none'; frame-ancestors agw://app; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'
X-Content-Type-Options: nosniff
Cache-Control: no-store
```

`response-origin` 仅允许本实例的本地协议资源。处理器只读包内文件及宿主资源，禁止代理任意 URL。远程图片等资源由 `http.request` 取得字节后创建本页 Blob URL，释放页面时撤销。批准的 `hostPermissions` 只传给宿主网络服务。API 2 初始策略关闭 Worker 和 Service Worker，依赖 Worker 的包在适配前使用原有 API。WebRTC 的阻断由 `Connection-Allowlist` 执行，CSP 和 Electron 导航检查各自覆盖资源类型与导航。[Chromium 出站策略](https://developer.chrome.com/docs/modern-web-guidance/guides/security/restrict-outbound-connections)

工作台 session 上的 `webRequest` 和权限处理器按请求归属统一分发。扩展子页面只可访问本实例允许的资源，来源缺失或记录过期的扩展请求直接拒绝。可信顶层继续执行现有 API、SignalR、登录和更新流程。把 Electron 版本、正式构建的协议响应头及接收端对照测试作为发布条件。策略缺失、运行时未验证或入口校验失败时停止加载该扩展 UI。

### 页面身份与权限控制

`ExtensionFrameRegistry` 继续作为身份依据。后台保留独立 `webContentsId` 的登记方式。UI 新增所属窗口、`frameTreeNodeId` 和当前文档记录。一个窗口可以包含多个扩展，窗口 ID 只用于确定容器。跨文档导航会复用 frame 节点，因此每次文档提交都需要新的 `pageId`。[Electron WebFrameMain](https://www.electronjs.org/docs/latest/api/web-frame-main) · [现有登记表](../../src/clients/desktop/src/main/extensions/extension-frame-registry.ts)

#### 绑定页面

1. 可信顶层提交现有 `CreateExtensionFrameRequest`。主进程核对顶层 `senderFrame`、窗口角色、`hostInstanceId`、实例、来源、版本、启用状态、授权、视图声明和资源上限。登记一次性 `mountId`，绑定确切的窗口、`frameId` 和入口。弹窗只能领取本窗口已分配的页面。
2. 顶层 preload 在设置 `src` 前登记新建的空白 iframe。利用同进程初始文档的 `webFrame.getFrameForSelector()` 取得 `frameToken`，主进程用顶层进程 ID 和 `webFrameMain.fromFrameToken()` 核对父子关系，记录 `frameTreeNodeId`，消费 `mountId`。只放行宿主启动的这一次入口导航。跨进程加载后的校验依据是主进程观察到的节点和文档提交事件。初始节点无法确认时停止加载。[Electron webFrame](https://www.electronjs.org/docs/latest/api/web-frame)
3. 主进程核对最终 URL、直接父级、窗口和待加载记录，生成新 `pageId`。顶层 preload 在导航前开始监听，等待文档提交与 SDK 的 `hello` 两项都就绪。检查 `event.source === iframe.contentWindow`、`event.origin` 等于已登记的完整网页 origin、API 版本匹配且该文档尚未领取端口。父子页面都指定精确 `targetOrigin`。限定握手消息结构、端口数量和时限。[跨窗口消息校验](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)
4. 主进程创建 `MessageChannelMain`，一端通过 `attachPage` 交给 utility process，另一端交给可信顶层 preload。preload 沿用 `createExtensionRpcPort` 和 `ExtensionRpcScheduler`，只把对应页面的 DOM `MessagePort` 交给 iframe。SDK 只接受预期父窗口交付的一次端口。后续 RPC 全部经该端口，`window.agwDesktop`、原生 IPC、Server Token 和工作台控制端口仅由可信端持有。[Electron MessagePorts](https://www.electronjs.org/docs/latest/tutorial/message-ports) · [现有传输限制](../../src/clients/desktop/src/shared/extension-transport.ts)
5. 主进程向工作台发送页面身份，`ExtensionHost.connectPage` 补充视图参数，`UtilityExtensionBroker.tryAttach` 核对来自两端的身份后才发出 `welcome`。主进程与 broker 以端口绑定生成调用者。忽略页面自报的身份，拒绝重复、迟到、已关闭或来源不匹配的握手。

重新加载由宿主重新分配挂载记录。移除节点、文档替换、页面超时或关闭时，先使旧记录失效，再关闭端口，终止等待中的握手、RPC、文件监听、执行会话和请求。对已排队的异步结果再次检查 `pageId`。同一实例的网页共享 origin，属于同一信任范围。不同发布版本不能在该 origin 下同时获得活动授权。

#### 入口与实例的对应关系

`ExtensionRuntime.createFrame` 按 `kind` 核对 manifest。侧栏查 `sidebarViews`，主区、工作台表单和系统悬浮弹窗查 `mainViews`，文件查看器查 `fileViewers`，设置页查 `settings.entry`。后台只允许使用宿主生成的 `__agw/background.html`。扩展请求打开视图时只提供声明过的 ID 和业务参数。宿主决定入口、窗口、权限和端口。每个实例的内容处理器只在对应页面存活时提供此次激活的资源，维护页使用单独的登记记录。

#### 执行权限检查

- **宿主 IPC。** 在 `src/main/index.ts` 统一核对发送窗口、`event.senderFrame === event.sender.mainFrame`、精确的受信 origin 和窗口角色。发送 frame 缺失时拒绝调用。只有主工作台顶层有完整的 Desktop bridge。弹窗和维护页即使与主窗口同源，也只能调用各自的受限通道。主窗口 preload 只在顶层公开 bridge。所有工作台控制消息核对 `event.source === window` 和宿主 origin，扩展握手使用独立监听。[Desktop 主进程](../../src/clients/desktop/src/main/index.ts) · [工作台 preload](../../src/clients/desktop/src/preload/index.ts)
- **SDK 权限。** `ExtensionBridgeBroker` 校验方法、参数、页面类型和已批准权限。主进程通过 `checkCaller`、`requireGrants` 复核当前宿主、页面、实例和权限快照。权限扩大时等待用户确认。撤销时终止相关在途调用、关闭旧连接、更新代理，旧页面不能继承新授权。保留传输层的大小、并发、排队和取消限制。[RPC broker](../../src/clients/desktop/renderer/src/runtime/extensions/extension-bridge-broker.ts)
- **文件和 Server。** 文件查看器沿用打开文件的读取授权，写入按现有文件权限和用户授权判断。保留路径检查、Project 范围、`context.*` 脱敏、`execution`、`a2a`、`chat.observe`、`project.repositories` 等独立检查。Server API 在执行前和结果交付前核对当前 Server、用户、版本及可用状态。切换身份后取消旧请求并撤回旧上下文，保留未保存文档的本地导出路径。
- **浏览器权限。** 工作台 session 同时安装 `setPermissionRequestHandler` 和 `setPermissionCheckHandler`，结合 `requestingOrigin`、`requestingUrl`、`isMainFrame`、所属窗口、页面记录及可用的 frame 信息作判断。按实例已批准的 `clipboard.read` 和 `clipboard.write` 设置 iframe 的 Permissions Policy 和 Electron 检查，保留现有全屏规则。无法唯一确定有效授权时拒绝，媒体、设备和屏幕捕获默认拒绝。宿主授权弹窗始终在扩展 DOM 之外。[Electron 权限回调](https://www.electronjs.org/docs/latest/api/session#sessetpermissioncheckhandlerhandler) · [当前 Web 权限](../../src/clients/desktop/src/main/extensions/extension-network-rules.ts)

### 独立代理与宿主代发

1. `ExtensionRuntime.beginActivation` 按 `instanceId` 启动 `ExtensionEgressProxy`，监听独立的回环端口。`ExtensionSessionFactory` 选择 `persist:agw-extension-<instanceId>`，执行 `setProxy` 和 `closeAllConnections()` 后才接受该实例的请求。保留 `proxyBypassRules: "<-loopback>"`，对本机服务也执行授权。[激活入口](../../src/clients/desktop/src/main/extensions/extension-runtime.ts) · [会话与传输](../../src/clients/desktop/src/main/extensions/extension-session.ts)
2. iframe 调用 `api.http.request`。broker 根据绑定的实例检查已批准的 `hostPermissions`，生成请求 ID，主进程再次核对页面授权。`ExtensionHttpClient` 通过 `httpTransportFor(instanceId)` 调用 `net.request`，明确传入所属实例的 session。来自两个扩展的并发请求各自使用固定的 session，工作台代理配置独立。
3. 继续使用 `credentials: "omit"`、手动重定向、每次跳转前检查目标、最多 5 次重定向及 100 MiB 响应上限。跨 origin 跳转清除请求中的敏感认证头。代理再次检查 HTTP 目标或 CONNECT 的主机和端口，再按系统代理设置决定上游。代理启动失败、已退出或上游不受支持时返回失败，禁止自行改用直连。[HTTP 客户端](../../src/clients/desktop/src/main/extensions/extension-http.ts) · [出站代理](../../src/clients/desktop/src/main/extensions/extension-egress-proxy.ts)
4. 请求归属于 `instanceId + frameId + pageId + requestId`。取消、重新加载、撤销或停用时结束相应请求和传输。权限收紧时同步更新代理并关闭受影响的既有连接。普通外部 HTTP 只带调用方明确提供且允许的请求头。`api.server.request` 继续沿用 Server 身份、扩展路径和版本校验。

### 存储隔离、迁移与卸载

#### 数据归属

- **持久文件。** 沿用 `<userData>/extensions/data/<instanceId>` 和 `context.extension.storageUri`。宿主从调用者记录计算目录，通过 `api.fs` 访问。Markdown 编辑设置、Git 的 Project 代理设置和悬浮翻译配置沿用原文件。实例目录授权仅覆盖本目录。额外的本地文件访问仍遵循用户已授予的权限。[文件授权](../../src/clients/desktop/src/main/extensions/extension-file-system.ts)
- **UI 网页数据。** 以工作台 session、顶层站点和完整扩展 origin 组成的浏览器存储分区保存 `localStorage`、IndexedDB 和同源通信状态。主窗口、设置页、表单和弹窗保持一致，版本号放在资源路径中。Markdown 的大纲宽度、Git 列宽和引用变更通知沿用现有接口。[Markdown 大纲](../../src/extensions/markdown/src/shared/outline-width.ts) · [Git 通知](../../src/extensions/bare-repository/src/refs-events.ts) · [BroadcastChannel 分区规则](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API)
- **后台和网络数据。** 实例专属 session 继续持有原来的 Cookie、缓存和后台网页存储。UI 与后台之间通过实例文件和已有 SDK 调用交换业务数据。依赖跨页面直接共享 Web Storage 或 Cookie 的包，需要在声明 API 2 前完成适配。

#### 首次切换

以实例为单位串行执行迁移、升级和卸载。主进程在扩展数据目录之外保存迁移记录，记录实例、源版本、目标版本、阶段和核对结果。维护页由宿主提供固定内容，只在该实例处于维护阶段时加载，禁止执行包内代码、联网或领取常规 SDK 端口。

1. 等待未保存文档处理完成，停止实例的后台和所有页面，关闭数据连接。旧 session 用原 origin 的隐藏顶层维护文档读取旧数据，工作台 session 用与正式工作台相同顶层站点下的目标 iframe 写入。两端由宿主绑定到同一实例，迁移端口只传输该实例的数据。
2. 先检查目标是否已有迁移完成标记。新安装直接建立空目标。升级时逐项复制 `localStorage`，包括用户已有的 Markdown 和 Git 偏好。IndexedDB 通过浏览器 API 枚举数据库、版本、对象仓库和索引，按事务及有界批次复制键值，保留键类型、二进制和结构化数据。需要保留自动生成键序列、特殊对象或自定义格式的库，由扩展作者在切换前通过兼容版本把数据导出到 `storageUri`，并验证新版可以读回。无法无损迁移时停止该实例的切换，保留原数据。
3. 关闭后重新打开目标，核对存储项、数据库结构、记录数量及内容。核对通过后原子标记完成，再允许新 UI 启动。中断后只清理该次已登记的未完成目标并重试。发现来源不明的非空目标时停止写入。源数据保留到回退期结束。UI 首次写入后，降级需要反向核对并迁回最新数据，禁止直接使用过期副本。

#### 删除实例数据

沿用卸载时的保留数据选项。用户要求删除时，`ExtensionInstaller` 将清理步骤写入可恢复的卸载记录。关闭该实例的 UI、后台、连接和代理，阻止重新激活。由宿主在原顶层站点下加载仅属于该实例的维护 iframe，执行 `localStorage.clear()`，枚举并删除 IndexedDB 数据库，清理该 origin 的 Cache Storage、文件存储及其他实际使用的持久化区域。关闭维护页后重新打开核对，再清除旧实例 session、私有目录和迁移记录。清理遇到数据库占用、进程中断或复核失败时保留待处理记录，在下次激活前继续。维护入口随操作结束关闭。[安装与恢复](../../src/clients/desktop/src/main/extensions/extension-installer.ts) · [Electron 清理范围](https://www.electronjs.org/docs/latest/api/session#sescleardataoptions) · [IndexedDB 枚举](https://developer.mozilla.org/en-US/docs/Web/API/IDBFactory/databases)

工作台 session 禁止全量清理。测试分别覆盖主窗口、独立弹窗、其他扩展、同名 Server 扩展的其他用户及宿主自己的登录和偏好。已验证的定向清理范围为 `localStorage` 和 IndexedDB，其他持久化区域逐项验收。

### 版本切换与故障恢复

1. **版本入口。** 建议通过 manifest v2 的 `desktop.apiVersion: 2` 选择新运行方式。Desktop 专用包使用 `targets: 2`，联合包沿用各自目标标记。同步更新 manifest 校验、SDK 构建、导出类型和资源目录，提供 `v1` 与 `v2` 两份 SDK。当前 manifest v1 与 `desktop.apiVersion: 1` 在兼容期沿用原有视图，保持网络与存储语义。单个实例每次激活只采用一种 UI 运行方式。[版本判断](../../src/clients/desktop/src/shared/extension-manifest.ts) · [SDK 构建](../../src/clients/desktop/scripts/build-extension-sdk.mjs)
2. **扩展适配。** 内置 Markdown、Image Viewer、Excalidraw、Git 和悬浮翻译示例先通过新路径验证，再发布适配包。保留 ID、显示名称和视图 ID，生成 v2 的 `files` 校验值，复核设置、默认查看器及授权。直接 `fetch` 外部地址的调用迁移到 `api.http.request`。直接 WebSocket、WebRTC、远程子页面和 Worker 依赖必须分别处理，HTTP 代发只提供请求与响应语义。
3. **版本交接。** Server 更新时区分目录中的 `installed` 和实际运行的 `activeInstalled`。未保存页面继续绑定原 `releaseHash`，保留原包到页面释放。暂停授予新版本能力，拒绝旧页面使用新 Server 上下文。保存、导出或确认放弃后停用旧版本、完成数据迁移，再激活新版本。用户取消时保留当前文档。
4. **故障处理。** iframe 握手失败或失去响应时，`UtilityExtensionBroker.terminatePage` 通知主进程撤销该文档，宿主移除对应节点、清理资源并显示重新加载入口。iframe 与其他页面可能共用 renderer，禁止按 iframe 调用 `forcefullyCrashRenderer()`。主窗口进程退出时按现有恢复流程重建工作台和所有端口。utility process 按现有策略重启，重复失败进入安全模式。记录实例、视图类型、阶段、错误码及耗时，省略令牌、文件内容和请求正文。
5. **切换与回退。** 先交付可信协议、身份绑定和按实例的数据维护，再接入全部视图、后台及弹窗，完成内置包和 Server 包回归。通过已验证的版本发布控制切换。迁移尚未提交时可以重新启用原包。迁移已提交时，先停止写入并完成反向迁移与验证。无法安全回退时保留新数据和恢复入口。运行期间策略或授权失败直接停止该页面。待支持范围内的旧界面全部迁移后，再移除仅服务旧 UI 的原生布局、截图和可见性管理。

## 接口文档

### 基础信息

保留 `defineView`、`defineBackground`、`connect`、`welcome`、现有视图钩子和授权名称。API 2 的 iframe 使用父窗口握手，后台使用原生 preload 握手。SDK 在构建时确定 API 版本。后台两端沿用现有 `manifestVersion` 握手字段传递该版本，主进程与 `desktopApiVersion(manifest)` 核对。工作台顶层、弹窗顶层及维护页分别核对角色。扩展页面只能访问 SDK 允许的 RPC。[SDK 连接](../../src/clients/packages/extension-sdk/src/sdk/connection.ts) · [SDK 类型](../../src/clients/packages/extension-sdk/src/api.ts)

### 接口列表

#### `createExtensionFrame` 与 `bindExtensionFrame`

沿用 `createExtensionFrame(hostInstanceId, request)` 的身份和视图参数。API 2 的工作台页面新增下列返回值。系统悬浮弹窗由主进程将相同内容定向发送到弹窗的顶层 preload，主窗口只接收创建状态。示例使用本地 Markdown 扩展。

```jsonc
{
  "mountId": "89f0a4d1-1855-4bf5-8928-f5df97d51c96", // 必填，一次性挂载 ID / Required single-use mount ID
  "url": "agw-extension://01a173b5-526c-74d8-864c-2fa2035185e4/markdown.html" // 必填，宿主生成的入口 / Required host-generated entry
}
```

新增顶层 preload 专用的 `bindExtensionFrame`。调用时使用已登记的窗口和宿主运行周期，成功后返回 `void`。节点绑定完成才允许设置入口地址。

```jsonc
{
  "mountId": "89f0a4d1-1855-4bf5-8928-f5df97d51c96", // 必填，匹配待挂载记录 / Required pending mount
  "frameToken": "<frameToken>" // 必填，初始子页面的 Electron token / Required initial child frame token
}
```

#### `agw-extension/hello` 与 `agw-extension/port`

iframe 的 SDK 在受控入口注册消息监听，向指定的宿主 origin 发送一次握手。这里的 `apiVersion` 是 Desktop API 版本，包格式由安装时的 `manifestVersion` 判断。

```jsonc
{
  "type": "agw-extension/hello", // 必填，握手类型 / Required handshake type
  "apiVersion": 2 // 必填，来自 v2 SDK / Required v2 SDK version
}
```

宿主验证完成后，用以下消息及恰好一个可转移的 DOM `MessagePort` 应答。端口单独放在 `MessageEvent.ports` 中。接通后沿用 `welcome` 提供页面类型、参数、上下文和主题。

```jsonc
{
  "type": "agw-extension/port" // 必填，页面端口交付 / Required page port delivery
}
```

#### `http.request`

沿用 `api.http.request({ url, method?, headers?, body?, signal? })`。成功返回 `HttpResponse`，包含 `status`、`headers`、`body: Uint8Array`、`text()` 和 `json()`。调用者由端口确定。授权检查适用于首个目标及每个重定向目标。

协议参数无效返回 `ERR_INVALID_ARGUMENT`。页面关闭中返回 `ERR_FRAME_CLOSING`，页面已失效返回 `ERR_FRAME_GONE`，身份发生变化返回 `ERR_CONNECTION_CHANGED`。权限缺失返回 `ERR_PERMISSION_DENIED`，未批准的外部地址返回 `ERR_HOST_NOT_PERMITTED`。队列或视图达到上限返回 `ERR_EXTENSION_BUSY`。重定向和响应大小分别沿用 `ERR_TOO_MANY_REDIRECTS`、`ERR_RESPONSE_TOO_LARGE`。

## 外部依赖风险

- Chromium 的文档响应头、跨进程 iframe 和存储分区决定了隔离效果。每次升级 Electron 都要复测受限文档、同源模块、不同实例的数据和删除行为。网络测试以独立接收端为准，页面报告的错误只用于诊断。
- Electron 只允许从当前 renderer 获取本进程内的 `WebFrame`。空白页面绑定、跨进程导航、弹窗创建和页面替换的时序必须在生产 preload 中验证。缺失可信的节点映射时停止交付端口。
- 同一 origin 的 UI 可以共享数据。多个版本同时运行、来源变化及明确授予的系统文件权限会影响隔离范围。发布前必须验证版本交接、权限撤销和目录边界。浏览器存储配额与进程资源由 Chromium 管理，独立 session 的容量及故障隔离保证仅适用于保留该 session 的部分。

## 测试计划

### 单元测试

- 两个 Server、两个用户、相同扩展 ID 和不同 `releaseHash` 组合，验证实例键、包路径、页面身份、存储目录和权限快照。跨目录路径、未知资源、未经登记的入口全部拒绝。
- 覆盖重复握手、加载顺序互换、`mountId` 重用、过期 `pageId`、伪造调用者、撤销时仍在队列内的请求、重复关闭和超时。断言旧端口无法取得新页面结果，各资源只释放一次。
- 验证每种视图的实例键、隐藏与卸载规则、未保存标志、关闭确认、保存冲突及版本更新延后。覆盖迁移中断、恢复、回退和用户选择保留数据。

### 集成测试

Desktop 自动化和端到端测试都在本地 UTM 的 macOS 中执行，使用仓库锁定的 Electron。使用真实协议、包、SDK、preload、utility process 和本地接收服务。运行 `test:extensions` 前按仓库要求逐次确认。

1. 扩展 `test:extension-network`。在同一组目标上先证明对照页面可达，再验证受限页面新增接收量为 0。覆盖 HTTP、WebSocket、STUN/UDP、TURN/TCP、TURN/UDP、资源加载、重定向、导航、Worker 和弹窗。单独验证本地模块、字体、图片及 SDK 加载。
2. 让两个实例同时向同一目标发送不同标识的 `http.request`。核对两个代理及目标服务的记录，再测试仅批准其中一个实例、跨域重定向、取消、代理退出和授权收回。拒绝项的目标接收量为 0，工作台的 Server 连接保持正常。
3. 用两个工作台页面、一个悬浮窗口及两个实例验证 origin 隔离、跨窗口共享、剪贴板、键盘焦点及弹窗权限。执行旧版本升级、启动中断、重启、删除、保留数据重装。检查 `localStorage`、IndexedDB、缓存、私有文件和旧实例 session，核对其他实例和宿主数据。
4. 更新 `extensions.integration.ts` 的 iframe 定位与交互，使用已登记的 `WebFrameMain` 和 DOM 状态验证页面。覆盖旧 UI 与 iframe 并存、挂载前取消、页面替换、无响应、utility process 重启和安全模式。

### 回归测试

组件和集成测试全部通过后执行主流程。用 Git 侧栏、History、Compare 和操作表单覆盖菜单及保留状态。用 Markdown、Excalidraw、Image Viewer 和 Source 覆盖多标签编辑、切换 Project、保存及冲突确认。用扩展设置页和悬浮翻译验证后台命令、弹窗关闭、位置跟随和剪贴板。用 Server 扩展验证离线、换账号、版本更新、保留未保存文件和重新授权。所有场景检查弹层可点击、焦点可恢复、主题同步，关闭后旧页面的端口、请求和监听数量归零。
