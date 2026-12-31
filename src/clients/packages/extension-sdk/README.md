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

## Tab Toolbar

Every Desktop extension can use the Tab Toolbar from a `mainViews` or `fileViewers` page. Desktop renders the active page's controls on the right of the tab strip. Registration needs no additional permission. An action still needs the permissions for the APIs it calls.

Call `api.workspace.setTabToolbarItems(items)` in `onLoad` and publish a complete list whenever the state changes. A list has at most 16 items. Pass `[]` to clear it. Each page owns its list, including separate tabs of the same view. A retained page keeps its list while hidden. Reloading or closing a page clears it. Only the selected file viewer contributes actions. Switching to Source or a diff hides them.

| Field | Meaning |
| --- | --- |
| `id` | Unique nonblank ID within this list, 1–64 characters. The selection event carries this ID. |
| `icon` | A name from Desktop's Lucide `icons` collection, such as `RefreshCw` or `Download`. |
| `tooltip` | Nonblank text, 1–80 characters. Desktop uses it for hover and focus hints, the accessible name and the menu label. |
| `placement` | `view` for a mutually exclusive mode, `toolbar` for a frequent action, or `menu` for a command in **More**. |
| `order?` | Safe integer, default `0`. Lower values appear first within each group. Ties keep list order. |
| `selected?` | Boolean for `view` items only. At most one may be selected. The extension updates selection by publishing the next list. |
| `disabled?`, `loading?` | Either boolean blocks selection when true. Loading also shows a spinner. |

Views precede quick actions. When space runs out, Desktop moves items from the end of that sequence to **More**, ahead of explicit menu items. The same `workspace.onDidSelectTabToolbarItem` listener receives `{ id }` in either location. Invalid lists reject with `ERR_INVALID_ARGUMENT` and leave the current list intact. Other frame kinds receive `ERR_UNSUPPORTED_OPERATION`.

This view switches between history and graph, refreshes the data and can export it from **More**.

```ts
import { defineView, type Disposable } from "@agw/extension-sdk";
import { render, refresh, exportData } from "./history";

let subscription: Disposable;
defineView({
  async onLoad(api) {
    let mode = "history";
    const publish = () => api.workspace.setTabToolbarItems([
      { id: "history", placement: "view", icon: "Clock", tooltip: "History", selected: mode === "history" },
      { id: "graph", placement: "view", icon: "GitGraph", tooltip: "Graph", selected: mode === "graph" },
      { id: "refresh", placement: "toolbar", icon: "RefreshCw", tooltip: "Refresh", order: 10 },
      { id: "export", placement: "menu", icon: "Download", tooltip: "Export", order: 20 },
    ]);
    subscription = api.workspace.onDidSelectTabToolbarItem(({ id }) => {
      if (id === "history" || id === "graph") {
        mode = id;
        render(mode);
        void publish().catch(console.error);
      } else if (id === "refresh") refresh();
      else if (id === "export") exportData();
    });
    render(mode);
    await publish();
  },
  onUnload() {
    subscription.dispose();
  },
});
```

File viewers can also use `workspace.setFileHeaderItems` for existing checkboxes and nested menus. They share **More** and keep their own `onDidSelectFileHeaderItem` event. Use document sessions or `workspace.setUnsavedChanges` for the tab's unsaved indicator.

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

The handle also provides `open()`, `close()` and `dispose()`. Closing preserves the conversation draft and running execution. Disposing removes the button and releases its panel association. Background pages cannot create this component.

A retained main view keeps its latest context while hidden. It can update the context with `setContext()`, but it can only open the panel when visible. Hiding a file viewer or sidebar clears its context. Unloading a view or changing Project or Server clears the associated context.

The host renders the panel over native extension views using the existing overlay snapshot mechanism. Closing the panel restores view interaction.
