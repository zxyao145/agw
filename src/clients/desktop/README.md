# Agw Desktop

Agw Desktop is the cross-platform Electron application for Agw. It owns an independent Next.js React renderer while reusing business modules from the client workspace packages. Chat is the primary workspace; Projects and the remaining administration routes live in Settings.

The Electron entry points are `src/main/index.ts` and `src/preload/index.ts`; the Desktop-owned Next.js application lives in `renderer/`. Its Electron React adapter is `renderer/src/runtime/`, and cross-process contracts remain internal under `src/shared/contracts/`. Desktop and Web do not import, locate, build, or consume artifacts from each other. Both compose reusable business modules from root `../packages/`, and execution state belongs to `@agw/chat-runtime`; `@agw/chat` owns the shared DOM renderer.

## Runtime model

- The default profile connects to `http://127.0.0.1:30816`.
- A Full package installs the bundled self-contained `Agw.Standalone.Host` as a current-user daemon. A Client package contains no Server.
- Server data defaults to `~/Library/Application Support/Agw` on macOS, `~/.local/share/agw` on Linux, and `%LOCALAPPDATA%\Agw` on Windows. Logs default to the data directory's `logs/` folder.
- If port 30816 is occupied, Server chooses an available loopback port and publishes it to `<data directory>/runtime/server.json`; Desktop validates that descriptor and follows the live process.
- Desktop uses named Bearer tokens, either entered manually or issued after third-party OIDC login in the system browser. Local first-run setup is the Server-owned `/setup` Razor page in a sandboxed modal window; after setup, the main process provisions a unique token and encrypts it with the operating system credential store.
- Multiple remote profiles are supported. HTTPS is required unless the user explicitly accepts the HTTP warning for a profile.
- Each Server profile owns an isolated React Query cache. Changing its URL or Token retires that cache, and switching profiles aborts stale connection probes and queries so data from the previous Server cannot overwrite the active view.
- Packaged renderer files are served only inside Electron through `agw://app`. OAuth completion uses the separately registered external protocol `agw-desktop://oauth/complete`, which always opens the Desktop Integrations route.

Every `server + project + conversation` has an independent SignalR connection. Switching Project tabs detaches the visible subscriber without stopping the task. Project status priority is: waiting for approval, failed, running, completed, idle.

Opening Settings from Chat carries the active Project in a validated `returnTo` query value. Settings navigation preserves that value, so **Back to chat** restores the Project's open tabs. An invalid external or non-Chat target falls back to `/desktop/chat/`.

## Workspace layout

`/desktop/chat` has a Ribbon, a Left Sidebar and a Main Workspace. The Ribbon opens sidebar views such as Conversations and Files. Clicking the active sidebar item hides the sidebar. The Main Workspace has tabs for conversations, files and extension views. Jobs, Events and Notifications use the full workspace and temporarily hide the sidebar and tab bar.

Click a conversation or file in the sidebar to open it in the preview tab. The next preview replaces it. Double-click an item or its tab, choose **Keep Open**, or drag the tab to keep it open. Editing a file or sending a message also keeps its preview tab open. **Close Tab** (`Cmd/Ctrl+W`) closes the active tab, **Close Window** (`Shift+Cmd/Ctrl+W`) invokes the normal window close behavior, and **Next Tab** (`Ctrl+Tab`) and **Previous Tab** (`Ctrl+Shift+Tab`) cycle through the tabs. These application shortcuts work with focus inside an extension view.

Each Project has its own tab group within its Server Profile. Desktop restores the open tabs, their order, the active tab and the separate floating conversation for that group when you return to the Project or restart Desktop. Switching Projects preserves unsaved file edits for as long as Desktop remains open. Closing tabs with unsaved edits asks for confirmation.

The shared `@agw/chat` components use `ChatProjectProvider` for the Project, `ChatSessionProvider` for each conversation tab and the floating conversation, and `FileDocumentProvider` for each file tab. Web uses these providers through `ChatWorkspace`.

Chat messages render Markdown with Tiptap: `renderer/src/runtime/runtime-provider.tsx` passes `TiptapMarkdown` from `@agw/chat/markdown-tiptap` to `MarkdownRendererProvider`. Web keeps the default react-markdown renderer.

## Extensions

Extensions add Ribbon items, sidebar and main views, file viewers, a settings page, chat composer/message/conversation actions, file-tree actions and themes. An extension view fills its area without a host title bar: a main view's tab tooltip and a Ribbon item's tooltip name the extension, and **Reload view** is in the context menu of the main view's tab and of the Ribbon item that shows a sidebar view (enabled while that view shows). They are managed under **Settings → Extensions** (`?category=themes` lists only theme extensions): install from a folder or a `.zip`, enable (approve permissions), disable, Reload, Uninstall (optionally deleting data), Rescan, open the extensions or data folder, and save the SDK types for authoring. Details also lists running frames with **Inspect** (DevTools) and recently blocked requests.

### Package

An extension is a directory named after its `id` with `manifest.json` at the root. The manifest is validated by `extensionManifestSchema` in `src/shared/extension-manifest.ts`; the generated `manifest.schema.json` can be referenced through `$schema`. Every path in the manifest is a relative POSIX path inside the package, and `__agw/` is reserved. The `id` is a lowercase GUID v7. `host` names the creator of the conversations Agw itself creates, so the `name` (trimmed, in any letter case) cannot be `host`. An installed extension whose `id` or `name` breaks these rules shows as invalid and is not loaded.

Pages load the SDK from `agw-extension://<id>/__agw/sdk.js` (types: `__agw/sdk.d.ts`). A background script uses `defineBackground({ onInstalled, activate, deactivate, commands })`; a view uses `defineView({ onLoad, onShow, onHide, onUnload })`; `connect()` returns the API directly. Pages receive the `ExtensionApi` (`context`, `workspace`, `fs`, `dialog`, `documents`, `shell`, `execution`, `repositories`, `a2a`, `http`, `chat`, `ui`, `theme`). Any front-end stack that builds to static files works (plain JS, React, Vue, Blazor WebAssembly, WASM). The SDK source and its types are the workspace package `@agw/extension-sdk` (`packages/extension-sdk`); a bundler that marks it external with the output path `/__agw/sdk.js` uses the types at build time and the served SDK at run time.

A `contributes.fileViewers` entry (`{ id, title, icon, patterns, entry, priority? }`, `priority` is `default` or `option`) opens matching files in the file tab. `patterns` match the file name case-insensitively (`*` and `?`). Matching viewers and **Source** appear as icons on the right of the workspace tab bar. Hover or focus an icon to see its name. A dot on a file tab indicates unsaved edits. Hover over the file name for its path and save status. In a narrow workspace, **+** lists open tabs and **New Conversation**.

The selected viewer follows the user's default for the file type, then `priority` (`default` before `option`), then the extension id. The **More** menu names the viewer and its extension. **Reload view** reloads the selected viewer. With **Source** selected, **Reload file** reads the file again and the top row describes the viewer selected before the switch.

Each file tab has its own viewer instance. The viewer receives `{ file: { uri, name, projectId } }` in `onLoad` and has read access to that file. When the user switches tabs the viewer receives `onHide`, and when the tab is shown again it receives `onShow`. `workspace.openFile(uri, options?)` opens or activates a file tab in the same Project. `workspace.setUnsavedChanges(unsaved)` marks the tab with "●" and keeps a preview tab open. Closing tabs asks for confirmation for edits in those tabs. Opening Settings, switching Server Profiles or quitting Desktop asks about unsaved edits across all tabs.

The [Tab Toolbar](../packages/extension-sdk/README.md#tab-toolbar) is the standard location for actions in `mainViews` and `fileViewers`. Publish up to 16 items with `workspace.setTabToolbarItems(items)` and handle `{ id }` through `workspace.onDidSelectTabToolbarItem`. Desktop shows the active page's view switcher and quick actions as icons with tooltips. Lower-priority controls move into **More** as the window narrows. The tab strip stays 38 px tall. Each page owns its items until it clears them with `[]`, reloads or closes.

`workspace.setFileHeaderItems(items)` (file viewers only) replaces the viewer's entries in the same **More** menu. Each `{ id, placement, label, disabled?, checked?, menu? }` item goes after **Reload view** (`placement: "top"`) or at the end after the default-viewer entries (`placement: "bottom"`). `disabled` greys an entry out, `checked` makes it a checkbox entry, and `menu` lists entries of the same shape that may hold one more submenu level (at most 16 items and 500 entries). The items show only while their viewer is selected, are cleared when the page closes or reloads, and `workspace.onDidSelectFileHeaderItem` receives `{ itemId, entryId }` (`entryId` is null for an item without a menu).

`ui.openExternal` opens approved hosts directly and asks the user for any other `http(s)` address. `ui.previewImage({ data, type, name })` (views only) shows an image over the Desktop window in the same preview as chat images, with wheel and button zoom, drag to pan, **Copy image** / **Save image as…** in the context menu, and closing by clicking the backdrop or `Esc`. It accepts PNG, JPEG, GIF, WebP, AVIF, BMP and SVG up to 32 MiB with a 1–255 character name (the alt text and the default file name), resolves when the user closes the preview, and fails with `ERR_FRAME_GONE` when the calling frame closes. One preview shows at a time and a new one replaces it.

Text files go through `fs.readTextDocument` (detects the encoding, BOM and line ending, or reads as a given encoding), `fs.writeTextDocument` (writes the text back in a chosen encoding, BOM and line ending) and `fs.listTextEncodings` (the supported encodings). The Extension Host utility process detects and converts encodings. `fs.writeFile` accepts `expectedSha256`, the SHA-256 of the content read earlier, with `overwrite: true`: when the file on disk has another hash the write fails with `ERR_FILE_CHANGED` and the file is unchanged. `dialog.showMessageBox` shows a message box in the confirmation window, titled with the extension name, and returns the index of the clicked button. `documents.openText` and `documents.openBinary` open a document session for an editor: given an adapter for the editor's content, the session reads the file, reports unsaved changes, saves with `Cmd/Ctrl+S` under the content hash precondition, asks Overwrite/Reload/Cancel on a conflict and refreshes the content on `onShow`. The session also reports its save status, which the host shows after the file name while that viewer is selected: **Saved**, **Unsaved changes**, **Saving…**, or **Changed on disk** with a **Reload** button that makes the viewer's sessions read the changed file again (after confirming to discard unsaved changes).

`chat.composer.insertText` inserts text into the chat composer (permission `chat.composer`). `chat.observe(filter, listener)` (permission `chat.observe`, shown as high risk in the approval dialog) subscribes to the chat traffic of every conversation on the current Server: the requests chat sends over HTTP and the execution hub, their outcomes, and every message the Server returns, pushed live or read from history pages. The filter selects events by kind, channel, origin and conversation scope, and messages also by source, role, message type and content type. An extension receives only events of the current connection (the same profile, address and token), and `SettingCommand` events reach it without `environmentVariables`. An extension holds at most 16 subscriptions (`ERR_TOO_MANY_SUBSCRIPTIONS`); a subscription ends with `dispose()`, or when its frame closes, its page is replaced or the extension is disabled. Traffic of sessions created with `execution.createSession` carries the origin `{ kind: "extension", extensionId }`.

`execution.createSession` (permission `execution`) opens a session whose `SettingCommand` carries the extension's `id`, written by the host. The Server records who created each conversation (`extensionId`: `host` or an extension `id`) and lets an extension write only conversations it created, open conversations (host-created, never cleared and without an accepted turn; the first extension that writes one becomes its creator) and new ones; the host can continue any conversation, including an extension's. `createSession` accepts only lowercase UUIDs as `projectId` and `conversationId`, because they go into request paths; other values fail with `ERR_INVALID_ARGUMENT` before any request. For an existing conversation `createSession` first reads its details with the extension's origin and returns `readOnly`: true when the conversation is saved, not open and created by another party. On a read-only session `send`, `interrupt`, `respond` and `setPermissionMode` fail with `ERR_CONVERSATION_READ_ONLY`, also when the state changed after creation. A session's `onMessage` also receives the conversation's live messages this Desktop gets from other parties (the host's chat and execution drawers, and other extensions' sessions); turns running on other devices and history messages are not forwarded. Conversations from before this rule have the creator `host`: those without an accepted turn are open, the others are read-only for every extension.

### Desktop themes

In `manifest.json`, point each `contributes.themes` entry at a JSON or CSS file in the package. Enable the extension under **Settings → Extensions**, then select its theme and mode (System, Light or Dark) under **Settings → Appearance**. Desktop saves `appearance.theme` and `appearance.mode` in `settings.json`.

```json
{
  "manifestVersion": 1,
  "id": "019ea2b4-3490-749a-a1a9-e49b8ae78b6d",
  "name": "Paper Theme",
  "version": "1.0.0",
  "contributes": {
    "themes": [{ "id": "paper", "title": "Paper", "path": "themes/paper.css" }]
  }
}
```

**CSS themes** can define custom properties and style Desktop elements, states and layouts. Desktop appends the selected stylesheet after its own styles. Use `:root` for shared values and `:root.dark` for the dark variant. The user's font size settings are inline custom properties on `<html>`. Use relative sizes to follow them.

```css
:root {
  --sidebar: #f6f5f1;
  --sidebar-foreground: #272622;
  --radius: 0.5rem;
  --paper-gap: 0.5rem;
}

:root.dark {
  --sidebar: #22211f;
  --sidebar-foreground: #f4f3ed;
}

.agw-conversation-tools {
  gap: var(--paper-gap);
}

.agw-chat-input:focus-within {
  outline: 2px solid var(--ring);
}
```

Use the following classes to target specific parts of Desktop. Shared controls expose `data-slot` attributes such as `[data-slot="button"]` and `[data-slot="dialog-content"]`.

| Area | Selectors |
| --- | --- |
| Title bar and pickers | `.agw-titlebar`, `.agw-project-tab.is-active`, `.agw-server-pill`, `.agw-picker-option[aria-selected="true"]` |
| Workspace | `.agw-ribbon-item.is-active`, `.agw-workspace-icon`, `.agw-left-sidebar`, `.agw-main-workspace`, `.agw-workspace-tab`, `.agw-tab-panel[data-tab-kind="chat"]` |
| Conversations | `.agw-conversation-header`, `.agw-conversation-date`, `.agw-conversation-row.is-selected`, `.agw-conversation-title`, `.agw-conversation-actions` |
| Chat | `.agw-chat-column`, `.agw-msg-user`, `.agw-msg-response`, `.agw-msg-body`, `.agw-chat-composer`, `.agw-chat-textarea`, `.agw-chat-input-toolbar` |
| Sidebars and toolbars | `.agw-sidebar-header`, `.agw-sidebar-title`, `.agw-toolbar`, `.agw-picker-heading` |
| Files | `.agw-file-explorer`, `.agw-file-row.is-selected`, `.agw-file-name`, `.agw-file-group`, `.agw-file-count`, `.agw-file-scope-action`, `.agw-workspace-toolbar`, `.agw-file-actions`, `.agw-file-view[aria-selected="true"]`, `.agw-file-source` |
| Events | `.agw-events-page`, `.agw-event-panel`, `.agw-event-list`, `.agw-event-row`, `.agw-event-details` |
| Settings | `.agw-settings-nav-item.is-active`, `.agw-settings-main`, `.agw-page-title`, `.agw-settings-field`, `.agw-mode-button[aria-pressed="true"]`, `.agw-extension-card` |

Keep each CSS theme self-contained. Imports and resource references such as `url()` and `image-set()` are rejected. Only choose themes you trust, since they can hide or move controls. **Reload without extensions** in the tray starts Desktop in safe mode and clears a selected CSS theme. Permission approvals and confirmations run in an independent window with fixed styles.

**JSON themes** use `{ common?, light?, dark? }`. The active mode overrides `common`. Set at least one variable from [theme-tokens.ts](src/shared/theme-tokens.ts) using its declared type. Desktop applies those values to `<html>`. For both formats, extension pages receive the computed public variables in `theme.tokens` and can call `theme.apply()` to keep them in sync. The stylesheet stays in the Desktop document.

The manifest and each theme file have a 64 KiB limit. The combined theme limit is 256 KiB per extension. Installation, directory scans and the bundled extension build share validation. Errors identify the contribution path or JSON field. Switching themes, disabling an extension or removing it clears its styles.

### Bundled extensions and Marketplace

Desktop includes **Git**, **Markdown**, **Image Viewer**, **Soft Theme**, and **暖纸山居** (`mountain-paper-theme`). Open **Settings → Extensions → Marketplace** to update Desktop extensions or install optional packages such as Excalidraw, Warm Minimalism Theme, 极昼冰川, 浮光掠影, and 漆器莳绘. Review the package in the approval window and enable new extensions from the installed list. Server and combined packages offer **Download ZIP** for manual deployment on all Hosts.

Desktop loads `https://agw-ai.dev/extensions/index.json` and downloads ZIPs from the same directory as the index. Before installation, it fetches the index again, checks the selected ID and SHA-256, verifies the ZIP size and checksum, and validates the staged manifest before requesting approval.

Run `pnpm build:marketplace` from `src` to generate and validate the packages, `index.json`, and release notes under `clients/desktop/.scratch/marketplace/`. The [site workflow](../../../.github/workflows/site.yml) builds and publishes the catalog and ZIPs together. Deploy the home site before releasing a Desktop build that uses this endpoint.

The separate **Extension Marketplace** workflow publishes a GitHub release when manually dispatched from `main`. Its ZIP hosting options apply to the GitHub release links. Desktop always uses the AGW site.

To host ZIPs on **Cloudflare R2**, bind a [public custom domain](https://developers.cloudflare.com/r2/buckets/public-buckets/) to the bucket. Configure the GitHub secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_R2_API_TOKEN` with object read/write access to that bucket. Supply both workflow inputs, `r2_bucket` and `r2_domain` (hostname only, e.g. `extensions.example.org`). The workflow uploads ZIPs under `extensions/` and compares each public download with its build output before publishing the GitHub index and release notes. Leave both inputs empty to host ZIPs on GitHub. To preview an R2 index locally, run `pnpm build:marketplace --r2-domain extensions.example.org` from `src`.

The **Git** extension manages a Project's Git checkouts and feature worktrees. Its **Repositories** sidebar lists local and remote-tracking branches, shows files and working changes in Project worktrees, and opens committed files in **Repository File**. **History** shows the commit graph, per-file diffs, and snapshots. **Compare** shows each side's unique commits, equivalent changes, and common ancestor. Manage repositories to clone, create and switch feature worktrees, restore the default checkout, and update default branches from `origin`. Fetch, branch creation, merge, rebase, and cherry-pick can operate on local targets without switching the main checkout. All `api.repositories` methods require `project.repositories`: `get`, `clone`, `createFeature`, `deleteFeature`, `removeWorktree`, `switchBranch`, `restoreDefaultBranch`, `branches`, `log`, `commit`, `commitDiff`, `compare`, `tree`, `changes`, `blob`, `fetch`, `createBranch`, `deleteBranch`, `merge`, `rebase`, and `cherryPick`. The Server authorizes every Project access. The Desktop integration suite exercises the extension against Git repositories. See the [Git extension workflow guide](../../extensions/git/README.md).

`src/extensions/<directory>` holds the source for each `@agw/extension-<directory>` package. **Markdown** opens `*.md` and `*.markdown` files in **Mixed** and **Preview**. Both built-in viewers share a draft and undo history with **Source**. Mixed writes back the blocks you change. Preview supports folding sections and checking tasks in lists and table cells. Checking a task saves automatically when the document is clean. If there are unsaved edits, it updates the draft until you save with `Cmd/Ctrl+S`. The document session retains the encoding, BOM and line endings. A concurrent change on disk opens the Overwrite/Reload/Cancel prompt. The **More** menu in Mixed includes **Reopen with Encoding**, **Save with Encoding** and **Save**.

Both viewers support six heading levels in the outline, callouts, `==highlighted text==`, Mermaid diagrams and embedded images, audio, video and PDFs. HTTPS images load near the viewport. Turn off **Load external images automatically** in Markdown settings to require a click. Loading external media contacts the website specified by the document through `http.request`. External audio, video and PDFs always require a click. Project audio, video and PDFs over 20 MiB require a click. The file limit is 100 MiB. In Mixed, Mermaid source shows while the cursor is in the block. **Diagram only** hides the source. Clicking the diagram or its corner button opens `ui.previewImage`.

**Excalidraw** opens, edits and saves `*.excalidraw` files (`Cmd/Ctrl+S`). **Image Viewer** shows PNG, APNG, JPEG, GIF, WebP, AVIF, BMP, ICO and SVG files fitted to the view, with zoom buttons, actual size, `Ctrl/Cmd` + wheel or pinch zoom at the pointer and drag to pan. Its status bar shows the pixel and file sizes, and it reads the file again each time it is shown. **Soft Theme** provides the Soft theme. **Warm Minimalism Theme** provides warm off-white surfaces, charcoal text and primary buttons, coral focus and running states, and fresh green success colors, with a warm charcoal dark variant. It also sets `--agw-workspace-backdrop`. When a theme sets it, Desktop draws the geometric backdrop on the Main Workspace with the Chat column and the file Source area on cards, and the Markdown extension's Mixed and Preview draw it in their own pages with the document on a card. Extensions read the current theme's name from `theme.id` and `theme.title`.

`scripts/build-bundled-extensions.mjs` builds the default extensions, validates each `dist/` the way Desktop reads an extension directory (manifest, package paths, icons and JSON themes) plus its SDK imports, and copies it to `resources/extensions/<id>`. Development, integration tests and packaging use this script. Bundled extensions are enabled on first run with their declared permissions approved, follow Desktop upgrades (new declarations are approved too), can be disabled like any extension, and stay removed after **Uninstall** (`removedBundledExtensions` in `settings.json`). A user-installed extension with the same `id` replaces the bundled one.

### Runtime

- Installed packages live in `<userData>/extensions/packages/<id>` (opened by **Open extensions folder**) and bundled ones in the application resources (`resources/extensions/<id>`); extension data lives in `<userData>/extensions/data/<id>` and is exposed to the extension as `context.extension.storageUri`. Updates replace only the package directory, and an uninstall deletes the data only when asked. `data`, `packages` and `host` are not valid extension ids. Install and uninstall use a `journal.json` in `packages/.staging/` so an interrupted operation is completed or rolled back at the next start.
- Each extension runs in its own session (`persist:agw-extension-<id>`) and sandboxed `WebContentsView` frames. The isolated preload relays the SDK's RPC to the Extension Host utility process (`src/extension-host/`). The utility process runs the broker, extension package and file operations, watchers, egress proxies, and Server API calls. Electron main owns native views, sessions, and dialogs. The renderer's `ExtensionHost` owns the workspace lifecycle and layout.
- The broker limits each extension instance to 32 requests per second, eight active requests and 16 queued requests. Control messages are limited to 128 KiB, and workspace view parameters to 64 KiB. The workbench processes up to four extension UI commands per frame within a 4 ms scheduling budget. The main process monitors the utility process and restarts it once before entering extension safe mode.
- Network access is limited to approved `hostPermissions`. Only HTTPS allows a wildcard covering every host. `https://*` allows port 443, `https://*:8443` allows port 8443 and `https://*:*` allows all ports. Each redirect in `http.request` must also match an approved origin. The restricted page CSP and connection allowlist still apply. A loopback egress proxy covers WebSocket and WebRTC TCP connections. UDP outside the proxy, navigation, popups and Service Workers are blocked.
- Host menus, dialogs, and toasts that cover an extension view temporarily replace the view with a snapshot, so the host UI stays on top. Desktop toasts appear 100 CSS pixels from the top of the window and grow to fit the message. The image preview (chat images and `ui.previewImage`) covers the whole window, so every visible extension view shows its snapshot while it is open.
- Confirmations (opening a link outside the approved hosts, discarding unsaved changes, extension message boxes) and the permission approvals for installing and enabling extensions show in a modal `BrowserWindow` owned by the main process (`src/main/confirmation/`): its own document, preload, session and fixed styles with system fonts, served by `agw-confirmation://app/` with a strict CSP, so themes never reach it. Text from extensions renders as text, while permission descriptions, action meanings and buttons come from the app. Answers are accepted only from that window's IPC with the one-time request id; install and enable approvals bind the package digest, version and permission set and are checked again before taking effect, and closing the window or a changed package counts as canceled.
- Activation, deactivation, view handshakes and heartbeats have timeouts. A hung or crashed extension is marked failed without affecting other extensions; a hung or crashed view shows an error panel with a reload action.
- If the host page crashes or stops responding while extensions are activating, Desktop reloads in safe mode with extensions paused. **Reload without extensions** in the tray does the same on demand; **Resume extensions** on the Extensions page continues.

### Tests

```bash
pnpm --filter @agw/desktop test                     # unit tests, including main, SDK and renderer extension code
pnpm --filter @agw/desktop test:extension-network   # Electron: egress proxy, CSP and WebRTC rules
pnpm --filter @agw/desktop test:extensions          # Electron + SQLite Standalone Host: full extension flow
pnpm --filter @agw/desktop test:extensions -- --scenario themes  # UI scaling, JSON and CSS themes, safe mode
```

On macOS, run the full suite from a Terminal in the unlocked UTM guest. Keep the guest desktop visible and unlocked until the suite finishes. When the guest is locked, Electron can report a visible window while the extension document is hidden, and the first `capturePage()` call can fail with `UnknownVizError`. The suite uses the Swift compiler and Accessibility access to send native mouse events to the floating Chat button.

`test:extensions` builds the renderer, main bundle, SDK, the bundled extensions and the fixtures under `test-fixtures/`, starts a Standalone Host and local test services, and keeps all files under `.scratch/extension-tests/`. Electron runs three phases on the same user data: **first** (the full flow), **restart** (state that must survive a restart, such as an uninstalled bundled extension) and **performance**, which measures Mixed and Code in Electron and asserts the targets: Mixed opens 158 KB documents within 1500 ms and 631 KB ones within 4000 ms, a keystroke in the 631 KB documents updates the DOM within 50 ms, saving them (from `Cmd/Ctrl+S` to "Saved") takes at most 1000 ms, and Code opens a 10 MB text file within 3000 ms. The measurements are written to `.scratch/extension-tests/performance.json`. Bundled extension packages provide `typecheck` and `lint` scripts; file viewers also have package-local `test` scripts. Git is covered by the Files service tests and the full Desktop extension flow.

## Develop

Install the workspace dependencies from `src`.

```bash
cd src
pnpm install
```

From `src`, start Desktop and its renderer together.

```bash
pnpm dev:desktop
```

Run workspace checks from `src`.

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm fmt
pnpm fmt:check
```

`pnpm --filter @agw/desktop build:main` bundles the Electron main and preload entry points with esbuild into `dist/`, so the packaged application carries no runtime `node_modules`.

Tray icons are raster files because Electron's `nativeImage` decodes only PNG, JPEG and (on Windows) ICO; an SVG loads as an empty image and leaves a blank tray slot. `assets/tray-icon.svg` is the source, and `pnpm --filter @agw/desktop build:tray-icons` renders the committed files from it: `tray-icon-Template.png` and `tray-icon-Template@2x.png` (macOS template images that the menu bar tints), `tray-icon.ico` (brand blue, 16–256 px, so the Windows tray loads the small-icon size for each display scale), and `tray-icon.png` (brand blue, 64 px, scaled down by Linux panels). `src/main/tray-icon.ts` chooses the file per platform. The tray is created from the file path, so Electron throws, and Desktop reports the error, when the image cannot be decoded.

For a Desktop-only check, use `pnpm exec turbo run <task> --filter=@agw/desktop`.

Run Desktop browser tests in the local UTM macOS VM. From the repository root, build the Debug Standalone Host, then run the browser suite from `src`.

```bash
dotnet build src/server/Agw.Standalone.Host
cd src
pnpm --filter @agw/desktop test:browser
```

Shared business UI is not duplicated in Desktop. Web and Desktop each own a thin route shell and independently compose domain packages under `../packages/`.

## Packages

`AGW_PACKAGE_FLAVOR` selects `full` (default) or `client`. Both variants use the same application identity and are mutually exclusive upgrades. Release packaging requires Node.js 26, matching GitHub Actions. Run the cross-platform wrapper from `src`. It clears stale maker output, injects the release version, validates the bundled Server, and collects installers under `src/clients/desktop/release-artifacts/`.

```bash
pnpm release:desktop -- --flavor full --arch x64 --version 0.1.0
pnpm release:desktop -- --flavor client --arch x64 --version 0.1.0
# On macOS, --arch arm64 is also supported.
```

Direct `pnpm make:desktop` remains available for development packaging and defaults to the version in `desktop/package.json`.

On macOS, Forge signs the app and its UDZO disk image with the first valid `Developer ID Application` identity listed by `security find-identity -v -p codesigning`. Without a matching identity, Forge applies an ad-hoc signature to the app and leaves the DMG unsigned. A signing error stops the build.

The Release workflow requires signed macOS installers. To verify signing without publishing a release, run Desktop Build on `main` with `sign-macos` enabled. Disable it for builds on other branches. CI leaves signing disabled. Signed builds verify the team on both the app and the DMG, submit the DMG to Apple, then staple and validate the notarization ticket before uploading the installer.

Restrict the `macos-signing` GitHub environment to the `main` branch and `v*` tags. Store the Base64-encoded Developer ID Application certificate and private key as `APPLE_CERTIFICATE_BASE64` and its export password as `APPLE_CERTIFICATE_PASSWORD`. Apple notarization uses `APPLE_ID`, `APPLE_TEAM_ID` and `APPLE_APP_SPECIFIC_PASSWORD` from the same environment.

Releases contain nine installers and six update archives.

- Windows x64: Full and Client Squirrel Setup EXEs and update ZIPs, plus a Client portable ZIP
- macOS x64 and arm64: Full and Client DMGs and signed application ZIPs
- Ubuntu x64: Full and Client DEBs

Artifact names use `Agw-Desktop-{version}-{full|client}-{platform}-{arch}` with `-Setup.exe`, `-Portable.zip`, `-Update.zip`, `.dmg`, or `.deb` as appropriate. The release workflow creates the macOS update ZIP after notarization. Each Windows update ZIP contains its own Squirrel `RELEASES` and full NuGet package.

On relevant pull requests and pushes to `main`, CI runs the Desktop tests and uploads a Linux x64 client installer. The path rules select all eight combinations for packaging, platform-specific checks and shared build dependencies. Run Desktop Build manually to get all installers for a revision. The release workflow uses the full matrix for version tags and manual releases and publishes the files on the matching GitHub Release. [Desktop workflow](../../../.github/workflows/build-desktop.yml) · [Path rules](../../../.github/ci-paths.yml)

Opening **Settings → About** checks the latest stable GitHub Release for the installed edition, platform, architecture and Windows installation type. Save open files and finish active tasks, then select **Update and restart**. Desktop verifies the download size and SHA-256 digest against the release, installs the update and restarts. Linux uses `pkexec` and `dpkg` and may prompt for administrator approval. Windows portable updates require write access to the application folder.

Full stops its registered local Server before installation. On restart, Desktop starts the bundled Server using the existing data directory and checks its version and health. Remote Servers are managed separately.

## Close and uninstall behavior

Closing the window minimizes to the tray by default; users can change it to quit Desktop. The Server daemon continues in either case. In-app uninstall preparation unregisters the daemon and asks whether to retain or delete the system-specific Server data directory. Direct operating-system uninstall preserves Server data by default.

## Third-party Server login

In Servers, each saved Server profile loads the providers enabled by that Server. Choose a provider to complete sign-in in the system browser. The main process keeps the pending state and Desktop PKCE verifier, validates the fixed `agw-desktop://auth/complete` callback, and receives the Agw Token directly over HTTPS. The IdP client secret and upstream Tokens stay on Server.

A login expires after ten minutes; the Server handoff code lasts two minutes. Cancelled, stale, duplicate, or changed-profile callbacks do not overwrite stored credentials. The OS-encrypted token and its OIDC credential-source marker are saved together. A failed local save attempts to revoke the newly issued Token.

Signing out removes the local credential and revokes that Token on Server. If the Server cannot be reached, the UI reports that revocation was not confirmed. The profile remains in explicit-login mode after logout or expiry, so a local profile cannot silently become the administrator. Use the explicit local-administrator action or sign in again.

Changing a profile's URL invalidates its saved OIDC credential. Switching between unchanged profiles does not revoke their Tokens. Existing manual-token profiles and integration OAuth callbacks retain their behavior.

Desktop Chat uses `/desktop/chat`. The previous `/chat` route is no longer exported; update saved links when upgrading.
