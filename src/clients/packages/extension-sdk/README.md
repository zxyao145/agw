# @agw/extension-sdk

The Extension API types, RPC protocol, permissions and browser SDK runtime. Shared execution types come from `@agw/execution-types` through type-only imports.

## Workspace tabs

`workspace.openMainView(id, params?, options?)` opens an extension main view in the current Project's tab group. `params` accepts any JSON value up to 64 KiB when serialized as UTF-8. Desktop saves the latest parameters with the tab and supplies them to the view when it loads again. Reopening an existing tab activates it and passes the latest parameters to `onShow` if its page is already loaded.

- `key` identifies separate tabs for the same view and accepts 1–256 characters. When omitted, the view uses its default tab.
- `title` sets the tab title and accepts 1–100 characters. New tabs use the view's title by default.
- `preview` opens a preview tab when `true`. The default is `false`, which keeps the tab open. Reopening a tab with `preview: false` keeps it open.

`workspace.openFile(uri, options?)` opens or activates a cloud file tab in the current Server Profile and Project. It accepts the same `preview` option, also `false` by default. The next preview replaces the current preview. Editing a file keeps its tab open, and opening another file leaves the current file's edits in its own tab.

```ts
await api.workspace.openMainView(
  "file",
  { repository, ref, path },
  {
    key: `${repository}/${ref}/${path}`,
    title: fileName,
    preview: true,
  },
);

await api.workspace.openFile(uri, { preview: true });
```

## System floating button

Declare the `ui.floatingButton` permission in the manifest. Register the button in the extension background and bind it to commands from `defineBackground`.

```ts
import { defineBackground } from "/__agw/sdk.js";
import { runAgent, refreshTasks } from "./commands.js";

defineBackground({
  async activate(api) {
    await api.ui.createFloatingButton({
      label: "Tasks",
      command: "run-agent",
      menuItems: [{ label: "Refresh tasks", command: "refresh-tasks" }],
    });
  },
  commands: { "run-agent": runAgent, "refresh-tasks": refreshTasks },
});
```

Each extension can show one draggable button. Buttons configured with `command` run it on a primary click. A right click opens the menu, and selecting an item runs its command. Handlers receive the usual `(_, api)` arguments and can use Desktop APIs with their existing permissions.

Set `revealDesktop: true` when a button command opens a view. Desktop brings its main window forward before dispatching the command.

Buttons configured with `popup: { view: "translator", width: 460, height: 334 }` toggle the extension's declared `mainViews` entry in a native window. The popup follows the button during a drag and uses the normal `defineView` lifecycle and SDK permissions. Its page can call `api.ui.closeFloatingPopup()` to close the window. The popup works while the main window is hidden in the tray.

Use `appearance: { icon: "Languages" }` for an icon button. Add `text` to display a short caption beside the icon. The `label` supplies the tooltip and accessible name.

Use `size: { width: 38, height: 38 }` to set the visible button size in CSS pixels. Each dimension must be an integer of at least 2 and the window must fit the display work area. Desktop uses the default button size when `size` is omitted.

The button stays visible when the main window closes to the tray. Call `dispose()` on the returned handle to remove it early. Unloading the background, disabling the extension or quitting Desktop also closes the button. Electron limits window positioning and always-on-top behavior on native Wayland.

## Floating Chat

Declare `chat.composer` in the extension manifest and create the floating button from a view:

```ts
let floatingChat;

defineView({
  async onLoad(api) {
    floatingChat = await api.chat.createFloatingChat({
      context: { projectRelativePath: "plans/example.md" },
    });
  },
  async onUnload() {
    await floatingChat?.dispose();
  },
});
```

The button opens the Project's floating conversation over the view. Its conversation and draft are separate from conversation tabs and restored with the Project's tab group. The user sends messages through the host composer. Opening the same conversation in a main workspace tab starts a new floating draft.

Desktop manages the icon button for the current view. Drag it across the application window, including the Ribbon and sidebars. Releasing it docks it to the nearest left or right window edge while keeping its vertical position inside the window. Dragging does not open Chat; clicking the button or activating it with the keyboard opens the panel.

Call `setContext({ projectRelativePath: nextPath })` when the displayed document changes. Context replaces the previous values; an empty object clears it. Context is attached to each submitted message together with any pending file comments. Queued messages retain the context captured at submission.

The handle also provides `open()`, `close()` and `dispose()`. Closing preserves the conversation draft and running execution. Disposing removes the button and releases its panel association. Background pages cannot create this component. Hiding or unloading a view, or changing Project or Server, closes its panel and clears the associated context.

The host renders the panel over native extension views using the existing overlay snapshot mechanism. Closing the panel restores view interaction.
