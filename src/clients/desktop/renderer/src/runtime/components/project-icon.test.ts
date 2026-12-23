import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";

type DomEnvironment = Awaited<ReturnType<typeof import("@agw/test-harness").setupDomEnvironment>>;
let environment: DomEnvironment;
let view: typeof import("./project-icon");

before(async () => {
  const { setupDomEnvironment } = await import("@agw/test-harness");
  environment = await setupDomEnvironment();
  Object.defineProperty(globalThis, "DOMRect", {
    configurable: true,
    value: environment.window.DOMRect,
  });
  view = await import("./project-icon");
});
afterEach(() => environment.cleanup());

test("project icons use the built-in and ordinary defaults and show activity only when needed", () => {
  const { createElement } = environment.React;
  const result = environment.render(
    createElement(view.ProjectIcon, { builtIn: true, status: "idle" }),
  );
  assert.ok(result.container.querySelector(".lucide-house"));
  assert.equal(result.container.querySelector(".agw-status-dot"), null);
  result.rerender(createElement(view.ProjectIcon, { icon: "unknown" }));
  assert.ok(result.container.querySelector(".lucide-folder"));
  result.rerender(createElement(view.ProjectIcon, { icon: "terminal", status: "running" }));
  assert.ok(result.container.querySelector(".lucide-terminal"));
  assert.ok(result.container.querySelector(".agw-status-dot.is-running"));
});

test("Copy Name copies the full project name without opening the icon picker", async () => {
  const { createElement } = environment.React;
  const { render, screen, fireEvent } = environment;
  const name = "Agw Desktop 项目标签与工作区设计";
  render(
    createElement(view.ProjectIconMenu, {
      name,
      onChange: async () => assert.fail("Copy Name must not change the icon"),
      children: createElement("a", { href: "/desktop/chat" }, name),
    }),
  );
  const tab = screen.getByRole("link", { name });
  fireEvent.pointerDown(tab, { button: 2 });
  fireEvent.contextMenu(tab, { button: 2 });
  const menu = await screen.findByRole("menu");
  assert.notEqual(document.body.style.pointerEvents, "none");
  assert.ok(menu.classList.contains("animate-none!"));
  const copy = screen.getByRole("menuitem", { name: "Copy Name" });
  fireEvent.pointerUp(copy, { button: 2 });
  assert.ok(menu.isConnected);
  fireEvent.click(copy);
  assert.equal(await navigator.clipboard.readText(), name);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("Change Icon searches Lucide names, saves the selection and restores the default", async () => {
  const { createElement } = environment.React;
  const { render, screen, fireEvent, waitFor } = environment;
  const changes: (string | null)[] = [];
  render(
    createElement(view.ProjectIconMenu, {
      name: "agw",
      icon: "terminal",
      onChange: async (icon) => {
        changes.push(icon);
      },
      children: createElement("a", { href: "/desktop/chat" }, "agw"),
    }),
  );
  async function open() {
    const tab = await screen.findByRole("link", { name: "agw" });
    tab.focus();
    fireEvent.contextMenu(tab);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change Icon" }));
    return screen.findByRole("textbox", { name: "Search icons" });
  }
  const input = await open();
  assert.equal(
    screen.getByRole("button", { name: "terminal" }).getAttribute("aria-pressed"),
    "true",
  );
  fireEvent.change(input, { target: { value: "no match" } });
  assert.ok(screen.getByText("No matching icons"));
  fireEvent.change(input, { target: { value: "Folder Git" } });
  fireEvent.click(screen.getByRole("button", { name: "folder-git-2" }));
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Restore default" }));
  await waitFor(() => assert.deepEqual(changes, ["folder-git-2", null]));
});
