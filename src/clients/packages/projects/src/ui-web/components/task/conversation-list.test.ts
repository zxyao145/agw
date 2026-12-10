import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { rawApiResponse, setupDomEnvironment, startApiServer } from "@agw/test-harness";
import type { InfiniteData } from "@agw/components/query";

import type { ConversationItemActionArgs, ExtensionMenuItem } from "../../../lib/extension-menu";
import {
  getProjectConversations,
  type ConversationPage,
  type ConversationSummary,
} from "../../../services/task-client";

const {
  window,
  React,
  act,
  fireEvent,
  clickWithPointer,
  selectWithPointer,
  render,
  screen,
  waitFor,
  within,
} = await setupDomEnvironment();
Object.defineProperty(globalThis, "DOMRect", { configurable: true, value: window.DOMRect });
const { configureApiRuntime, resetApiRuntime } = await import("@agw/api");
const { QueryClient, QueryClientProvider } = await import("@agw/components/query");
const { TooltipProvider } = await import("@agw/components");
const { ConversationList } = await import("./conversation-list.tsx");

const PROJECT_ID = "project-1";
const CONVERSATIONS_PATH = `/api/projects/${PROJECT_ID}/conversations`;

/** 没有 `extensionId` 时与旧版 Server 的响应相同。Without `extensionId` it matches an older Server's response. */
function conversationRecord(conversationId: string, title: string, extensionId?: string) {
  return {
    projectId: PROJECT_ID,
    conversationId,
    contextId: `context-${conversationId}`,
    title,
    executionCount: 1,
    messageCount: 2,
    createTime: "2026-10-17T00:00:00Z",
    ...(extensionId === undefined ? {} : { extensionId }),
  };
}

let afterFirstDelete: (() => void) | undefined;
let afterListRead: (() => void) | undefined;
const records = [
  conversationRecord("conversation-1", "First chat", "host"),
  conversationRecord("conversation-2", "Second chat", "sample"),
  conversationRecord("conversation-3", "Third chat"),
  conversationRecord("conversation-4", "Fourth chat"),
];
let listedConversations = records;
const api = await startApiServer({
  [`GET ${CONVERSATIONS_PATH}`]: ({ query }: { query: URLSearchParams }) => {
    const pageIndex = Number(query.get("pageIndex"));
    const pageSize = Number(query.get("pageSize"));
    afterListRead?.();
    return {
      items: listedConversations.slice((pageIndex - 1) * pageSize, pageIndex * pageSize),
      total: listedConversations.length,
      pageIndex,
      pageSize,
    };
  },
  [`DELETE ${CONVERSATIONS_PATH}/conversation-1`]: () => {
    afterFirstDelete?.();
    return null;
  },
  [`DELETE ${CONVERSATIONS_PATH}/conversation-3`]: rawApiResponse({ status: 500 }),
  [`DELETE ${CONVERSATIONS_PATH}/conversation-4`]: null,
});
const runtime = { baseUrl: api.baseUrl, token: null };
configureApiRuntime(runtime);
test.after(() => resetApiRuntime());

// 对话列表的查询自带 30 分钟回收计时器，不清空查询缓存时测试进程无法退出。
// The conversation query sets its own 30-minute garbage-collection timer, which keeps the test process alive unless the cache is cleared.
const defaultOptions = { queries: { retry: false }, mutations: { gcTime: 0 } };
let client = new QueryClient({ defaultOptions });
afterEach(() => {
  client.clear();
  api.requests.length = 0;
  afterFirstDelete = undefined;
  afterListRead = undefined;
  listedConversations = records;
  configureApiRuntime(runtime);
});

function renderList(
  itemActions?: ExtensionMenuItem<ConversationItemActionArgs>[],
  selected: ConversationSummary[] = [],
  props: Partial<Parameters<typeof ConversationList>[0]> = {},
) {
  client = new QueryClient({ defaultOptions });
  const element = (changes: typeof props = {}) =>
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ConversationList, {
          serverId: "server-1",
          projectId: PROJECT_ID,
          currentConversationId: null,
          onConversationSelect: (conversation) => selected.push(conversation),
          onNewConversation() {},
          onAllConversationsDeleted() {},
          itemActions,
          ...props,
          ...changes,
        }),
      ),
    );
  const { rerender } = render(element());
  return (changes: typeof props) => rerender(element(changes));
}

test("a click selects with pinned false and a double click with pinned true", async () => {
  const options: Array<{ pinned: boolean }> = [];
  renderList(undefined, [], { onConversationSelect: (_, selection) => options.push(selection) });

  const row = await screen.findByText("First chat");
  fireEvent.click(row);
  fireEvent.click(row, { detail: 2 });
  fireEvent.doubleClick(row);

  assert.deepEqual(options, [{ pinned: false }, { pinned: false }, { pinned: true }]);
});

test("selecting a title suppresses its click and double-click while a fresh click opens it", async () => {
  const options: Array<{ pinned: boolean }> = [];
  renderList(undefined, [], { onConversationSelect: (_, selection) => options.push(selection) });

  const title = await screen.findByText("First chat");
  const row = screen.getByRole("button", { name: "First chat" });
  selectWithPointer(row, title, 31);
  fireEvent.click(row, { detail: 1, button: 0 });

  selectWithPointer(row, title, 32, 0, 4);
  fireEvent.click(row, { detail: 2, button: 0 });
  fireEvent.doubleClick(row, { detail: 2, button: 0 });

  assert.deepEqual(options, []);

  clickWithPointer(row, 33);

  assert.deepEqual(options, [{ pinned: false }]);
});

test("loaded items are reported", async () => {
  const loaded: Array<readonly ConversationSummary[]> = [];
  renderList(undefined, [], { onConversationsLoaded: (items) => loaded.push(items) });

  await screen.findByText("First chat");

  assert.deepEqual(
    loaded.map((items) => items.map((item) => item.conversationId)),
    [["conversation-1", "conversation-2", "conversation-3", "conversation-4"]],
  );
});

test("deleting the active conversation reports only that conversation", async () => {
  const deletions: string[] = [];
  afterFirstDelete = () => {
    listedConversations = records.slice(1);
  };
  renderList(undefined, [], {
    currentConversationId: "conversation-1",
    onConversationDeleted: (id) => deletions.push(id),
    onAllConversationsDeleted: () => deletions.push("all"),
  });
  const row = (await screen.findByText("First chat")).closest<HTMLElement>(".group");
  assert.ok(row);
  fireEvent.click(within(row).getByRole("button", { name: "Delete conversation" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete conversation" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

  await waitFor(() => {
    assert.deepEqual(deletions, ["conversation-1"]);
    assert.ok(!screen.queryByRole("dialog"));
    assert.ok(document.activeElement === screen.getByRole("button", { name: "Second chat" }));
  });
});

function deletionRequests() {
  return api.requests
    .filter((request) => request.method === "DELETE")
    .map((request) => request.path);
}

async function selectRange(end: string) {
  const first = await screen.findByRole("button", { name: "First chat" });
  const last = screen.getByRole("button", { name: end });
  fireEvent.click(first);
  fireEvent.click(last, { shiftKey: true });
  return last;
}

async function openContextDelete(row: HTMLElement, name: string) {
  await act(async () => fireEvent.contextMenu(row));
  const item = await screen.findByRole("menuitem", { name });
  fireEvent.click(item);
  return screen.findByRole("dialog", { name });
}

test("cancelling a range preserves selection and the row Delete targets only its own conversation", async () => {
  const opened: ConversationSummary[] = [];
  const deleted: string[] = [];
  renderList(undefined, opened, { onConversationDeleted: (id) => deleted.push(id) });
  const last = await selectRange("Fourth chat");
  const batch = await openContextDelete(last, "Delete 4 conversations");
  const cancel = within(batch).getByRole("button", { name: "Cancel" });
  assert.ok(document.activeElement === cancel);
  fireEvent.click(cancel);
  await waitFor(() => assert.ok(document.activeElement === last));
  assert.deepEqual(deletionRequests(), []);
  assert.match(screen.getByRole("status").textContent ?? "", /4 conversations selected/);
  assert.deepEqual(
    opened.map(({ conversationId }) => conversationId),
    ["conversation-1"],
  );

  const row = last.closest<HTMLElement>(".group");
  assert.ok(row);
  const inlineDelete = within(row).getByRole("button", { name: "Delete conversation" });
  fireEvent.click(inlineDelete);
  const single = await screen.findByRole("dialog", { name: "Delete conversation" });
  assert.match(single.textContent ?? "", /Fourth chat/);
  fireEvent.click(within(single).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(document.activeElement === last));
  fireEvent.click(inlineDelete);
  const reopened = await screen.findByRole("dialog", { name: "Delete conversation" });
  fireEvent.click(within(reopened).getByRole("button", { name: "Delete" }));
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  assert.deepEqual(deletionRequests(), [`${CONVERSATIONS_PATH}/conversation-4`]);
  assert.deepEqual(deleted, ["conversation-4"]);
});

test("a batch skips missing rows, stops at a request failure and ignores duplicate confirmation", async () => {
  const deleted: string[] = [];
  renderList(undefined, [], { onConversationDeleted: (id) => deleted.push(id) });
  const last = await selectRange("Fourth chat");
  const dialog = await openContextDelete(last, "Delete 4 conversations");
  const confirm = within(dialog).getByRole("button", { name: "Delete" });
  await act(async () => {
    fireEvent.click(confirm);
    fireEvent.click(confirm);
  });
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  assert.deepEqual(
    deletionRequests(),
    [1, 2, 3].map((number) => `${CONVERSATIONS_PATH}/conversation-${number}`),
  );
  assert.deepEqual(deleted, ["conversation-1"]);
  assert.equal(
    api.requests.filter(
      (request) => request.method === "GET" && request.path === CONVERSATIONS_PATH,
    ).length,
    2,
  );
});

test("a changed connection stops a batch and invalidates its original list without refetching", async () => {
  const deleted: string[] = [];
  renderList(undefined, [], { onConversationDeleted: (id) => deleted.push(id) });
  const last = await selectRange("Fourth chat");
  const dialog = await openContextDelete(last, "Delete 4 conversations");
  afterFirstDelete = () => configureApiRuntime({ ...runtime, token: "other-connection" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  assert.deepEqual(deletionRequests(), [`${CONVERSATIONS_PATH}/conversation-1`]);
  assert.deepEqual(deleted, ["conversation-1"]);
  assert.equal(client.getQueryState(["project-conversations", PROJECT_ID])?.isInvalidated, true);
  assert.equal(
    api.requests.filter(
      (request) => request.method === "GET" && request.path === CONVERSATIONS_PATH,
    ).length,
    1,
  );
});

test("changing servers closes the confirmation and clears the range", async () => {
  const update = renderList();
  const last = await selectRange("Second chat");
  await openContextDelete(last, "Delete 2 conversations");

  update({ serverId: "server-2" });
  assert.ok(!screen.queryByRole("dialog"));
  assert.match(screen.getByRole("status").textContent ?? "", /0 conversations selected/);
  assert.deepEqual(deletionRequests(), []);
});

test("refreshing the list after confirmation opens preserves the snapshot and its order", async () => {
  const update = renderList(undefined, [], { refreshSignal: 0 });
  const last = await selectRange("Second chat");
  const dialog = await openContextDelete(last, "Delete 2 conversations");
  listedConversations = [
    records[1]!,
    conversationRecord("conversation-5", "New chat"),
    records[0]!,
    ...records.slice(2),
  ];
  update({ refreshSignal: 1 });
  await waitFor(() => assert.ok(screen.getByText("New chat")));
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  assert.deepEqual(
    deletionRequests(),
    [1, 2].map((number) => `${CONVERSATIONS_PATH}/conversation-${number}`),
  );
});

test("refreshes all loaded pages while connected and stops before the next page if the connection changes", async () => {
  listedConversations = [
    ...records,
    ...Array.from({ length: 17 }, (_, index) =>
      conversationRecord(`extra-${index}`, `Extra ${index}`),
    ),
  ];
  renderList();
  await screen.findByRole("button", { name: "First chat" });
  const nextPage = await getProjectConversations(PROJECT_ID, { pageIndex: 2, pageSize: 20 });
  const queryKey = ["project-conversations", PROJECT_ID] as const;
  await act(async () => {
    client.setQueryData<InfiniteData<ConversationPage>>(queryKey, (cached) => {
      assert.ok(cached);
      return { pages: [...cached.pages, nextPage], pageParams: [...cached.pageParams, 2] };
    });
  });
  await screen.findByRole("button", { name: "Extra 16" });
  await selectRange("Extra 16");
  const refresh = screen.getByRole<HTMLButtonElement>("button", { name: "Refresh conversations" });
  const listPages = () =>
    api.requests
      .filter((request) => request.path === CONVERSATIONS_PATH)
      .map((request) => request.query.get("pageIndex"));

  fireEvent.click(refresh);
  await waitFor(() => {
    assert.deepEqual(listPages(), ["1", "2", "1", "2"]);
    assert.equal(refresh.disabled, false);
  });
  assert.match(screen.getByRole("status").textContent ?? "", /21 conversations selected/);

  afterListRead = () => configureApiRuntime({ ...runtime, token: "other-connection" });
  fireEvent.click(refresh);
  await waitFor(() => assert.equal(client.getQueryState(queryKey)?.isInvalidated, true));
  assert.deepEqual(listPages(), ["1", "2", "1", "2", "1"]);
  assert.match(screen.getByRole("status").textContent ?? "", /21 conversations selected/);
});

/** 对话行内按钮的名称，按显示顺序。The names of a conversation row's buttons, in display order. */
function rowButtonNames(title: string): (string | null)[] {
  const row = screen.getByText(title).closest(".group");
  assert.ok(row !== null);
  return within(row as HTMLElement)
    .getAllByRole("button")
    .filter((button) => !button.hasAttribute("data-conversation-row"))
    .map((button) => button.getAttribute("aria-label"));
}

test("item actions open from a More menu after Rename and Delete and receive the conversation", async () => {
  const selections: ConversationItemActionArgs[] = [];
  const selected: ConversationSummary[] = [];
  renderList(
    [
      {
        id: "extension:summarize",
        title: "Summarize",
        icon: React.createElement("svg", { "data-testid": "summarize icon" }),
        onSelect: (args) => selections.push(args),
      },
    ],
    selected,
  );

  await screen.findByText("Second chat");
  assert.deepEqual(rowButtonNames("Second chat"), [
    "Rename conversation",
    "Delete conversation",
    "More conversation actions",
  ]);

  const row = screen.getByText("Second chat").closest(".group") as HTMLElement;
  const trigger = within(row).getByRole("button", { name: "More conversation actions" });
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(trigger);
  });
  const menu = await screen.findByRole("menu");
  assert.equal(within(menu).queryByTestId("summarize icon") !== null, true);
  await act(async () => {
    fireEvent.click(within(menu).getByText("Summarize"));
  });

  assert.deepEqual(selections, [{ conversationId: "conversation-2", title: "Second chat" }]);
  assert.deepEqual(
    selected,
    [],
    "opening the menu or choosing an item does not open the conversation",
  );
});

test("without item actions a row keeps only Rename and Delete", async () => {
  renderList();

  await screen.findByText("First chat");
  assert.deepEqual(rowButtonNames("First chat"), ["Rename conversation", "Delete conversation"]);
  assert.equal(screen.queryByRole("button", { name: "More conversation actions" }), null);
});

test("an empty item action list shows no More menu", async () => {
  renderList([]);

  await screen.findByText("First chat");
  assert.equal(screen.queryByRole("button", { name: "More conversation actions" }), null);
});

/**
 * 标题前的创建方图标：名称与 lucide 图标的类名；没有图标时为 null。
 * The creator icon before a row's title: its name and lucide icon class; null without an icon.
 */
function creatorIcon(title: string): { name: string | null; icon: string | undefined } | null {
  const titleElement = screen.getByText(title);
  const row = titleElement.closest(".group") as HTMLElement;
  const image = within(row).queryByRole("img");
  if (image === null) return null;
  assert.ok(
    image.compareDocumentPosition(titleElement) & Node.DOCUMENT_POSITION_FOLLOWING,
    "the creator icon comes before the title",
  );
  const svg = image.querySelector("svg");
  assert.ok(svg !== null);
  return {
    name: image.getAttribute("aria-label"),
    icon: [...svg.classList].find(
      (name) => name === "lucide-message-circle-text" || name === "lucide-puzzle",
    ),
  };
}

test("each row shows its creator icon before the title", async () => {
  renderList();

  await screen.findByText("Third chat");
  assert.deepEqual(creatorIcon("First chat"), {
    name: "Created by Agw",
    icon: "lucide-message-circle-text",
  });
  assert.deepEqual(creatorIcon("Second chat"), {
    name: 'Created by extension "sample"',
    icon: "lucide-puzzle",
  });
  assert.equal(creatorIcon("Third chat"), null, "an older Server reports no creator");
});
