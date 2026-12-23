import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";

import type { WorkspaceView } from "../../extensions/workspace-registry";
import type { FileTab, TabGroup, WorkspaceTab } from "../../extensions/workspace-tab";
import { activeTabOf } from "../../extensions/workspace-tabs-store";
import { createTestTabs } from "../../extensions/workspace-tabs-store.test-helper";
import type { TabDescribeContext } from "./workspace-tab-bar";

type DomEnvironment = Awaited<ReturnType<typeof import("@agw/test-harness").setupDomEnvironment>>;
let environment: DomEnvironment;
let tabBar: typeof import("./workspace-tab-bar");

before(async () => {
  const { setupDomEnvironment } = await import("@agw/test-harness");
  environment = await setupDomEnvironment();
  Object.defineProperty(globalThis, "DOMRect", {
    configurable: true,
    value: environment.window.DOMRect,
  });
  tabBar = await import("./workspace-tab-bar");
});
afterEach(() => environment.cleanup());

const draft = {
  id: "draft",
  kind: "chat",
  preview: false,
  conversationId: null,
  draftId: "draft",
  draftSubmitted: false,
  title: null,
} as const;
const file = (
  id: string,
  path: string,
  directoryId: string | null = null,
  preview = false,
): FileTab => ({
  id,
  kind: "file",
  path,
  directoryId,
  preview,
  diffScope: null,
  diffFileView: false,
});
const group = (tabs: readonly WorkspaceTab[]): TabGroup => ({
  tabs,
  activeTabId: tabs[0]?.id ?? null,
  recentTabIds: tabs.map((tab) => tab.id),
  floatingChat: { conversationId: null, draftId: "floating", draftSubmitted: false },
});
const context: TabDescribeContext = {
  projectId: "project",
  directories: [
    { id: null, name: "project", path: "/project", isPrimary: true },
    { id: "second", name: "shared", path: "/shared", isPrimary: false },
  ],
  conversationStatuses: new Map([
    ["busy", "waiting-approval"],
    ["running", "running"],
  ]),
  unsavedTabIds: new Set(["a"]),
  view: () => undefined,
};

test("an empty workspace or its sole new conversation has no tab entries", () => {
  assert.equal(tabBar.describeTabs(group([]), context).length, 0);
  assert.equal(tabBar.describeTabs(group([draft]), context).length, 0);
  const submitted = { ...draft, draftSubmitted: true };
  assert.equal(tabBar.describeTabs(group([submitted]), context).length, 0);
});

test("accepting the sole draft reveals the conversation with the same tab id", () => {
  const accepted = { ...draft, conversationId: draft.draftId, title: "Hello" };
  const tabs = tabBar.describeTabs(group([accepted]), context);
  assert.deepEqual(
    tabs.map(({ tab, title }) => [tab.id, title]),
    [[draft.id, "Hello"]],
  );
});

test("opening a file alongside the draft shows both tab entries", () => {
  const tabs = tabBar.describeTabs(group([draft, file("notes", "notes.md")]), context);
  assert.deepEqual(
    tabs.map(({ title }) => title),
    ["New conversation", "notes.md"],
  );
});

test("titles follow each tab kind and unknown extension views keep their title", () => {
  const { describeTabs } = tabBar;
  const tabs = describeTabs(
    group([
      draft,
      { ...draft, id: "busy", conversationId: "busy" },
      { ...draft, id: "running", conversationId: "running", title: "Build" },
      file("a", "docs/a.md"),
      {
        id: "app",
        kind: "extension",
        preview: false,
        viewId: "e:app",
        key: null,
        title: "Repository",
        sequence: 0,
        params: null,
      },
    ]),
    context,
  );
  assert.deepEqual(
    tabs.map((tab) => tab.title),
    ["New conversation", "Conversation", "Build", "a.md", "Repository"],
  );
  assert.equal(tabs[1].status, "waiting-approval");
  assert.equal(tabs[2].status, "running");
  assert.equal(tabs[3].unsaved, true);
  assert.deepEqual(tabs[4].icon, { kind: "lucide", name: "Puzzle" });
});

test("conversation dots represent only active, waiting, or detached executions", () => {
  const statuses = [
    "running",
    "waiting-approval",
    "detached",
    "completed-unread",
    "failed-unread",
    "failed",
    "interrupted",
    "idle",
  ] as const;
  const tabs = tabBar.describeTabs(
    group(statuses.map((status) => ({ ...draft, id: status, conversationId: status }))),
    { ...context, conversationStatuses: new Map(statuses.map((status) => [status, status])) },
  );
  assert.deepEqual(
    tabs.map((tab) => tab.status),
    ["running", "waiting-approval", "detached", null, null, null, null, null],
  );
});

test("same-named files show distinguishing paths or directory names", () => {
  const { describeTabs } = tabBar;
  const tabs = describeTabs(
    group([
      file("a", "src/a/index.ts"),
      file("b", "src/b/index.ts"),
      file("c", "x/src/a/readme.md"),
      file("d", "y/src/a/readme.md"),
      file("e", "docs/license.md"),
      file("f", "docs/license.md", "second"),
      file("g", "docs/settings.json"),
    ]),
    context,
  );
  assert.deepEqual(
    tabs.map((tab) => tab.description),
    ["src/a", "src/b", "x/src/a", "y/src/a", "project", "shared", null],
  );
  assert.equal(tabs[0].tooltip, "project/src/a/index.ts");
  assert.equal(tabs[5].tooltip, "shared/docs/license.md");
  assert.equal(
    describeTabs(group([file("a", "src/index.ts")]), {
      ...context,
      directories: context.directories.slice(0, 1),
    })[0].tooltip,
    "src/index.ts",
  );
});

function renderBar() {
  const activated: string[] = [];
  const pinned: string[] = [];
  const closed: (readonly string[])[] = [];
  const moved: [string, number][] = [];
  const tabs = tabBar.describeTabs(
    group([file("a", "a.md"), file("b", "b.md", null, true), file("c", "c.md")]),
    context,
  );
  const { createElement } = environment.React;
  environment.render(
    createElement(tabBar.WorkspaceTabBar, {
      tabs,
      activeTabId: "a",
      onActivate: (id) => activated.push(id),
      onPin: (id) => pinned.push(id),
      onClose: (ids) => closed.push(ids),
      onMove: (id, index) => moved.push([id, index]),
      onNewConversation: () => assert.fail("Unexpected New Conversation selection"),
      onReloadView: () => assert.fail("Unexpected Reload view selection"),
    }),
  );
  const a = environment.screen.getByRole("tab", { name: "a.md" });
  const b = environment.screen.getByRole("tab", { name: "b.md" });
  const c = environment.screen.getByRole("tab", { name: "c.md" });
  return { activated, pinned, closed, moved, a, b, c };
}

test("the file menu copies paths from the invoked tab without activating it", async () => {
  const tabs = tabBar.describeTabs(
    group([
      file("a", "docs/说明.md"),
      { ...file("b", "docs/说明.md", "second", true), diffScope: "staged" },
      draft,
    ]),
    {
      ...context,
      directories: [
        context.directories[0],
        { id: "second", name: "shared", path: "D:\\Shared Files\\", isPrimary: false },
      ],
    },
  );
  environment.render(
    environment.React.createElement(tabBar.WorkspaceTabBar, {
      tabs,
      activeTabId: "a",
      onActivate: () => assert.fail("Unexpected tab activation"),
      onPin: () => assert.fail("Unexpected pin"),
      onClose: () => assert.fail("Unexpected close"),
      onMove: () => assert.fail("Unexpected move"),
      onNewConversation: () => assert.fail("Unexpected New Conversation selection"),
      onReloadView: () => assert.fail("Unexpected Reload view selection"),
    }),
  );
  const [first, second, chat] = environment.screen.getAllByRole("tab");
  async function copy(target: HTMLElement, label: string, expected: string) {
    environment.fireEvent.contextMenu(target);
    const item = await environment.screen.findByRole("menuitem", { name: label });
    for (const option of environment.screen.getAllByRole("menuitem")) {
      assert.ok(
        option.firstElementChild?.matches('svg[aria-hidden="true"]'),
        option.textContent ?? "",
      );
    }
    environment.fireEvent.click(item);
    await environment.waitFor(async () =>
      assert.equal(await navigator.clipboard.readText(), expected),
    );
    await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
  }
  await copy(second, "Copy Path", "D:\\Shared Files\\docs\\说明.md");
  await copy(second, "Copy Relative Path", "docs/说明.md");
  await copy(first, "Copy Path", "/project/docs/说明.md");
  environment.fireEvent.contextMenu(chat);
  const copyTitle = await environment.screen.findByRole("menuitem", { name: "Copy Title" });
  assert.equal(environment.screen.queryByRole("menuitem", { name: /Copy .*Path/ }), null);
  environment.fireEvent.click(copyTitle);
  await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
  assert.equal(await navigator.clipboard.readText(), "New conversation");
});

test("tab text cannot be selected and Copy Title omits the distinguishing path", async () => {
  const tabs = tabBar.describeTabs(
    group([file("a", "src/a/index.ts"), file("b", "src/b/index.ts")]),
    context,
  );
  environment.render(
    environment.React.createElement(tabBar.WorkspaceTabBar, {
      tabs,
      activeTabId: "a",
      onActivate: () => undefined,
      onPin: () => undefined,
      onClose: () => undefined,
      onMove: () => undefined,
      onNewConversation: () => assert.fail("Unexpected New Conversation selection"),
      onReloadView: () => assert.fail("Unexpected Reload view selection"),
    }),
  );

  const active = environment.screen.getByRole("tab", { name: "index.ts src/a" });
  assert.equal(active.querySelector("[data-selectable-text], .select-text"), null);
  assert.ok(active.classList.contains("select-none"));
  environment.fireEvent.contextMenu(active);
  const menu = await environment.screen.findByRole("menu");
  assert.notEqual(document.body.style.pointerEvents, "none");
  assert.ok(menu.classList.contains("animate-none!"));
  environment.fireEvent.click(
    await environment.screen.findByRole("menuitem", { name: "Copy Title" }),
  );
  assert.equal(await navigator.clipboard.readText(), "index.ts");
  await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
});

test("the whole workspace tab is the drag source for its icon, title and padding", () => {
  const { a } = renderBar();
  const item = a.closest<HTMLElement>(".agw-workspace-tab");
  assert.ok(item?.draggable);
  assert.equal(a.querySelector(".agw-workspace-tab-icon")?.closest('[draggable="true"]'), item);
  assert.equal(a.querySelector(".agw-workspace-tab-title")?.closest('[draggable="true"]'), item);
});

test("image tab icons use the tab drag handle instead of native image dragging", () => {
  const imageTab: WorkspaceTab = {
    id: "image",
    kind: "extension",
    preview: false,
    viewId: "sample:image",
    key: null,
    title: null,
    sequence: 0,
    params: null,
  };
  const imageView: WorkspaceView = {
    id: "sample:image",
    location: "main",
    title: "Image view",
    icon: { kind: "image", src: "data:image/png;base64,AA==" },
    extensionId: "sample",
    extensionName: "Sample",
    entry: "index.html",
    retainContextWhenHidden: false,
    failure: null,
    priority: "default",
  };
  const tabs = tabBar.describeTabs(group([imageTab]), {
    ...context,
    view: (id) => (id === imageView.id ? imageView : undefined),
  });
  environment.render(
    environment.React.createElement(tabBar.WorkspaceTabBar, {
      tabs,
      activeTabId: "image",
      onActivate: () => undefined,
      onPin: () => undefined,
      onClose: () => undefined,
      onMove: () => undefined,
      onNewConversation: () => assert.fail("Unexpected New Conversation selection"),
      onReloadView: () => undefined,
    }),
  );

  const tab = environment.screen.getByRole("tab", { name: "Image view" });
  assert.equal(tab.querySelector("img")?.draggable, false);
  assert.ok(tab.closest<HTMLElement>(".agw-workspace-tab")?.draggable);
});

test("the tab bar describes the selected tab, preview, dirty state and close button", () => {
  const { a, b } = renderBar();
  assert.ok(environment.screen.getByRole("tablist", { name: "Open tabs" }));
  assert.equal(a.getAttribute("aria-selected"), "true");
  assert.equal(a.getAttribute("aria-controls"), "workspace-tab-panel-a");
  assert.equal(a.getAttribute("aria-description"), "Unsaved changes");
  assert.equal(b.getAttribute("aria-description"), "Preview");
  assert.ok(b.closest(".is-preview"));
  assert.ok(environment.screen.getByRole("button", { name: "Close a.md" }));
  assert.ok(a.closest(".agw-workspace-tab")?.querySelector(".agw-workspace-tab-unsaved"));
  assert.equal(b.closest(".agw-workspace-tab")?.querySelector(".agw-workspace-tab-unsaved"), null);
  const add = environment.screen.getByRole("button", { name: "New conversation" });
  assert.ok(!add.closest('[role="tablist"]'));
});

test("file tab tooltips show the path and the file's save state", async () => {
  const { a, b } = renderBar();
  const { act, screen } = environment;
  await act(async () => a.focus());
  assert.ok(await screen.findByRole("tooltip", { name: "project/a.md · Unsaved" }));
  await act(async () => b.focus());
  assert.ok(await screen.findByRole("tooltip", { name: "project/b.md · Saved" }));
});

test("the narrow tab menu lists file paths and activates the selected tab", async () => {
  const { activated } = renderBar();
  const { fireEvent, screen } = environment;
  const trigger = screen.getByRole("button", { name: "Switch tabs or start a conversation" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  const menu = environment.within(await screen.findByRole("menu"));
  assert.ok(menu.getByRole("menuitem", { name: "New Conversation" }));
  assert.ok(menu.getByRole("menuitem", { name: /project\/a.md.*Unsaved changes/ }));
  fireEvent.click(menu.getByRole("menuitem", { name: "project/b.md" }));
  assert.deepEqual(activated, ["b"]);
  await environment.waitFor(() => assert.equal(screen.queryByRole("menu"), null));
});

test("click activates, double click pins, and middle click and the close button close", () => {
  const { a, b, c, activated, pinned, closed } = renderBar();
  environment.fireEvent.click(b);
  environment.fireEvent.doubleClick(b);
  environment.fireEvent(c, new window.MouseEvent("auxclick", { button: 1, bubbles: true }));
  environment.fireEvent.click(environment.screen.getByRole("button", { name: "Close a.md" }));
  assert.deepEqual(activated, ["b"]);
  assert.deepEqual(pinned, ["b"]);
  assert.deepEqual(closed, [["c"], [a.dataset.tabId]]);
});

test("releasing the right button over a menu item keeps the tab menu open", async () => {
  const { b, closed, activated } = renderBar();
  const title = environment.screen.getByText("b.md");
  environment.fireEvent.pointerDown(title, { button: 2 });
  environment.fireEvent.contextMenu(title, { button: 2 });
  const close = await environment.screen.findByRole("menuitem", { name: "Close" });
  environment.fireEvent.pointerUp(close, { button: 2 });
  assert.deepEqual(closed, []);
  assert.deepEqual(activated, []);
  assert.ok(close.isConnected);
  environment.fireEvent.click(close);
  assert.deepEqual(closed, [[b.dataset.tabId]]);
});

test("the context menu closes tab groups or keeps the preview open", async () => {
  const { b, closed, pinned } = renderBar();
  async function select(label: string) {
    environment.fireEvent.contextMenu(b);
    assert.equal(environment.screen.queryByRole("menuitem", { name: "New Conversation" }), null);
    environment.fireEvent.click(await environment.screen.findByRole("menuitem", { name: label }));
    await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
  }
  await select("Close Others");
  await select("Close to the Right");
  await select("Close All");
  await select("Keep Open");
  assert.deepEqual(closed, [["a", "c"], ["c"], ["a", "b", "c"]]);
  assert.deepEqual(pinned, ["b"]);
});

test("a registered extension tab reloads its view from the context menu", async () => {
  const extensionTab = (id: string, viewId: string) =>
    ({
      id,
      kind: "extension",
      preview: false,
      viewId,
      key: null,
      title: null,
      sequence: 0,
      params: null,
    }) as const;
  const registered: WorkspaceView = {
    id: "sample:app",
    location: "main",
    title: "Greeting app",
    icon: { kind: "lucide", name: "Smile" },
    extensionId: "sample",
    extensionName: "Sample",
    entry: "index.html",
    retainContextWhenHidden: false,
    failure: null,
    priority: "default",
  };
  const reloaded: string[] = [];
  const tabs = tabBar.describeTabs(
    group([
      extensionTab("app", "sample:app"),
      extensionTab("gone", "missing:app"),
      file("a", "a.md"),
    ]),
    { ...context, view: (id) => (id === registered.id ? registered : undefined) },
  );
  environment.render(
    environment.React.createElement(tabBar.WorkspaceTabBar, {
      tabs,
      activeTabId: "app",
      onActivate: () => undefined,
      onPin: () => undefined,
      onClose: () => undefined,
      onMove: () => undefined,
      onNewConversation: () => assert.fail("Unexpected New Conversation selection"),
      onReloadView: (id) => reloaded.push(id),
    }),
  );
  async function menuItems(name: string) {
    environment.fireEvent.contextMenu(environment.screen.getByRole("tab", { name }));
    await environment.screen.findByRole("menu");
    return environment.screen.getAllByRole("menuitem").map((item) => item.textContent);
  }
  async function closeMenu() {
    environment.fireEvent.keyDown(environment.screen.getByRole("menu"), { key: "Escape" });
    await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
  }

  const extensionItems = await menuItems("Greeting app");
  assert.equal(extensionItems.at(0), "Reload view");
  assert.ok(
    !extensionItems.includes("Copy Path") && !extensionItems.includes("Copy Relative Path"),
  );
  assert.ok(environment.screen.getByRole("menuitem", { name: "Reload view" }).querySelector("svg"));
  environment.fireEvent.click(environment.screen.getByRole("menuitem", { name: "Reload view" }));
  await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
  assert.deepEqual(reloaded, ["app"]);
  assert.equal((await menuItems("missing:app")).includes("Reload view"), false);
  await closeMenu();
  assert.equal((await menuItems("a.md")).includes("Reload view"), false);
  await closeMenu();
});

test("the tab bar opens new conversations from the plus button and context menu", async (t) => {
  const store = await createTestTabs(t);
  store.openConversation("existing", { preview: false });
  const group = store.getSnapshot().group!;
  environment.render(
    environment.React.createElement(tabBar.WorkspaceTabBar, {
      tabs: tabBar.describeTabs(group, context),
      activeTabId: group.activeTabId,
      onActivate: (id) => store.activate(id),
      onPin: (id) => store.pin(id),
      onClose: (ids) => void store.close(ids),
      onMove: (id, index) => store.move(id, index),
      onNewConversation: () => store.openNewConversation(),
      onReloadView: () => assert.fail("Unexpected Reload view selection"),
    }),
  );

  const list = environment.screen.getByRole("tablist", { name: "Open tabs" });
  environment.fireEvent.click(environment.screen.getByRole("button", { name: "New conversation" }));
  const draft = activeTabOf(store.getSnapshot().group!);
  assert.equal(draft?.kind, "chat");
  assert.equal(draft.conversationId, null);
  await store.close([draft.id]);
  environment.fireEvent.contextMenu(list.parentElement!.lastElementChild!);
  const menu = environment.screen.getByRole("menu");
  assert.notEqual(document.body.style.pointerEvents, "none");
  assert.ok(menu.classList.contains("animate-none!"));
  const item = environment.screen.getByRole("menuitem", { name: "New Conversation" });
  assert.ok(item.querySelector("svg"));
  assert.deepEqual(environment.screen.getAllByRole("menuitem"), [item]);
  assert.ok(item.classList.contains("cursor-pointer"));
  assert.ok(!item.classList.contains("cursor-default"));
  environment.fireEvent.click(item);

  const updated = store.getSnapshot().group!;
  const active = activeTabOf(updated);
  assert.equal(updated.tabs.length, group.tabs.length + 1);
  assert.equal(active?.kind, "chat");
  assert.equal(active.conversationId, null);
  assert.ok(group.tabs.every((tab) => tab.id !== active.id));
  await environment.waitFor(() => assert.equal(environment.screen.queryByRole("menu"), null));
});

test("arrow keys, Home and End focus tabs; Enter activates and Delete closes", () => {
  const { a, b, c, activated, closed } = renderBar();
  environment.act(() => a.focus());
  environment.fireEvent.keyDown(a, { key: "ArrowRight" });
  assert.equal(document.activeElement, b);
  environment.fireEvent.keyDown(b, { key: "End" });
  assert.equal(document.activeElement, c);
  environment.fireEvent.keyDown(c, { key: "Home" });
  assert.equal(document.activeElement, a);
  environment.fireEvent.keyDown(a, { key: "ArrowLeft" });
  assert.equal(document.activeElement, c);
  environment.fireEvent.keyDown(c, { key: "Enter" });
  environment.fireEvent.keyDown(c, { key: "Delete" });
  assert.deepEqual(activated, ["c"]);
  assert.deepEqual(closed, [["c"]]);
});

test("dragging the preview title pins it and dropping before another tab moves it", () => {
  const { a, b, pinned, moved } = renderBar();
  const data = new Map<string, string>();
  const dataTransfer = { setData: data.set.bind(data), getData: data.get.bind(data) };
  const title = b.querySelector(".agw-workspace-tab-title");
  assert.ok(title);
  environment.fireEvent.dragStart(title, { dataTransfer });
  environment.fireEvent.dragOver(a, { dataTransfer, clientX: 0 });
  environment.fireEvent.drop(a, { dataTransfer, clientX: 0 });
  assert.deepEqual(pinned, ["b"]);
  assert.deepEqual(moved, [["b", 0]]);
});

test("dragging through another tab keeps the insertion line and leaving the bar clears it", () => {
  const { a, b } = renderBar();
  const list = environment.screen.getByRole("tablist");
  const dataTransfer = new Map<string, string>();
  const dragHandle = b.querySelector(".agw-workspace-tab-icon");
  assert.ok(dragHandle);
  environment.fireEvent.dragStart(dragHandle, {
    dataTransfer: { setData: dataTransfer.set.bind(dataTransfer) },
  });
  assert.ok(b.closest(".insert-before"));
  environment.fireEvent(b, new window.MouseEvent("dragleave", { bubbles: true, relatedTarget: a }));
  assert.ok(b.closest(".insert-before"));
  environment.fireEvent(
    a,
    new window.MouseEvent("dragleave", { bubbles: true, relatedTarget: document.body }),
  );
  assert.equal(list.querySelector(".insert-before, .insert-after"), null);
});

test("dropping into the empty space after the tabs moves the tab to the end", () => {
  const { a, c, moved } = renderBar();
  const list = environment.screen.getByRole("tablist");
  const blank = list.parentElement!.lastElementChild!;
  const data = new Map<string, string>();
  const dataTransfer = { setData: data.set.bind(data) };
  const item = a.closest(".agw-workspace-tab");
  assert.ok(item);
  environment.fireEvent.dragStart(item, { dataTransfer });
  environment.fireEvent.dragOver(blank, { dataTransfer });
  assert.ok(c.closest(".insert-after"));
  environment.fireEvent.drop(blank, { dataTransfer });
  assert.deepEqual(moved, [["a", 2]]);
  assert.equal(list.querySelector(".insert-before, .insert-after"), null);
});
