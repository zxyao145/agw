import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { configureApiRuntime, createBearerApiClient, resetApiRuntime } from "@agw/api";
import { createProjectConversationService, resolveProjectFilePath } from "@agw/projects-core";
import { startBrowserFixture, type BrowserFixture } from "@agw/test-harness/browser";

const repository = resolve("../../..");
const scratch = resolve(".scratch/conversation-sidebar");
const hostAssembly = resolve(
  repository,
  "src/server/Agw.Standalone.Host/bin/Debug/net10.0/agw-server.dll",
);
let fixture: BrowserFixture;
let apiUrl: string;
let token: string;
let server: ChildProcess | undefined;
let serverOutput = "";
let dataDirectory: string | undefined;

type FixturePage = Awaited<ReturnType<BrowserFixture["newPage"]>>["page"];

before(async () => {
  try {
    await access(hostAssembly);
  } catch (error) {
    throw new Error(
      "Build the Debug Standalone Host from the repository root with `dotnet build src/server/Agw.Standalone.Host` before running the Desktop browser suite.",
      { cause: error },
    );
  }
  fixture = await startBrowserFixture({
    root: resolve("browser-tests/conversation-sidebar-fixture"),
    outDir: resolve(scratch, "browser"),
  });
  await mkdir(scratch, { recursive: true });
  dataDirectory = await mkdtemp(resolve(scratch, "data-"));
  const databasePath = resolve(dataDirectory, "database", "agw.db");
  const socket = createServer();
  await new Promise<void>((ready) => socket.listen(0, "127.0.0.1", ready));
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  apiUrl = `http://127.0.0.1:${address.port}`;
  await new Promise<void>((closed) => socket.close(() => closed()));

  server = spawn(
    "dotnet",
    [
      hostAssembly,
      `--AgwDataDir=${dataDirectory}`,
      `--AgwLogDir=${resolve(dataDirectory, "logs")}`,
      "--Database:Provider=sqlite",
      `--Database:ConnectionString=Data Source=${databasePath}`,
      "--Execution:Provider=InProcess",
      `--Setup:AdminPassword=conversation-sidebar-${randomUUID()}`,
      `--Auth:AllowedOrigins:0=${fixture.origin}`,
      `--urls=${apiUrl}`,
      "--environment=Production",
    ],
    { cwd: repository },
  );
  const append = (chunk: Buffer) => {
    serverOutput = (serverOutput + chunk.toString()).slice(-16_000);
  };
  server.stdout?.on("data", append);
  server.stderr?.on("data", append);
  let launchError: Error | undefined;
  server.on("error", (error) => {
    launchError = error;
  });
  const deadline = Date.now() + 60_000;
  while (true) {
    if (launchError) throw launchError;
    if (server.exitCode !== null || Date.now() >= deadline)
      assert.fail(
        `Standalone Host could not start. Build it before running this suite.\n${serverOutput}`,
      );
    const response = await fetch(`${apiUrl}/api/health/ready`).catch(() => null);
    if (response?.ok) break;
    await delay(200);
  }

  const antiforgery = await fetch(`${apiUrl}/api/auth/antiforgery`);
  assert.equal(antiforgery.status, 200);
  const cookie = antiforgery.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const { data: csrf } = (await antiforgery.json()) as { data: { requestToken: string } };
  const credentials = await fetch(`${apiUrl}/api/auth/tokens`, {
    method: "POST",
    headers: { cookie, "X-CSRF-TOKEN": csrf.requestToken, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Desktop conversation sidebar browser test" }),
  });
  assert.equal(credentials.status, 200, await credentials.clone().text());
  ({
    data: { token },
  } = (await credentials.json()) as { data: { token: string } });
});

after(async () => {
  await fixture?.close();
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise<void>((done) => server!.once("exit", () => done()));
    server.kill("SIGTERM");
    const kill = setTimeout(() => server?.kill("SIGKILL"), 5000);
    try {
      await exited;
    } finally {
      clearTimeout(kill);
    }
  }
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true });
});

function seedConversations(
  databasePath: string,
  projectId: string,
  historicalId: string,
  todayAt?: Date,
) {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    const { insert, owner } = prepareConversationInsert(database, projectId);
    const dayMs = 86_400_000;
    const singaporeNow = (todayAt?.getTime() ?? Date.now()) + 8 * 3_600_000;
    const today = new Date(singaporeNow).toISOString().slice(0, 10);
    const yesterday = new Date(singaporeNow - dayMs).toISOString().slice(0, 10);
    for (let i = 1; i <= 4; i++) {
      const conversationId = randomUUID();
      const time = todayAt
        ? new Date(todayAt.getTime() + (5 - i) * 60_000).toISOString()
        : `${today}T00:0${5 - i}:00+08:00`;
      insert(conversationId, `Today conversation ${i}`, "2024-02-29T00:00:00Z", time);
    }
    for (let i = 1; i <= 40; i++) {
      const conversationId = randomUUID();
      const minute = String(60 - i).padStart(2, "0");
      insert(
        conversationId,
        `Yesterday conversation ${i}`,
        `${yesterday}T12:${minute}:00+08:00`,
        null,
      );
    }
    insert(historicalId, "Historical conversation", "2024-02-29T00:00:00Z", null);
    database
      .prepare(
        "INSERT INTO project_conversation_binding (id, project_conversation_id, agent_id, external_agent_name, provider_session_id, create_by, create_time, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
      )
      .run(
        randomUUID().toUpperCase(),
        historicalId.toUpperCase(),
        randomUUID().toUpperCase(),
        "Codex",
        "historical-engine-session",
        owner,
        "2024-02-29T00:00:00Z",
      );
  } finally {
    database.close();
  }
}

function prepareConversationInsert(database: DatabaseSync, projectId: string) {
  const id = projectId.toUpperCase();
  const owner = database.prepare("SELECT create_by FROM project WHERE id = ?").get(id)?.create_by;
  assert.ok(typeof owner === "string");
  const statement = database.prepare(
    "INSERT INTO project_conversation (id, project_id, context_id, title, create_by, create_time, update_time, generation, extension_id) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'host')",
  );
  return {
    owner,
    insert(conversationId: string, title: string, createTime: string, updateTime: string | null) {
      statement.run(
        conversationId.toUpperCase(),
        id,
        conversationId,
        title,
        owner,
        createTime,
        updateTime,
      );
    },
  };
}

async function createProject(directory?: string, additionalDirectory?: string) {
  assert.ok(dataDirectory);
  const workspace = directory ?? (await mkdtemp(resolve(dataDirectory, "project-")));
  const project = await fetch(`${apiUrl}/api/projects`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `Sidebar test ${randomUUID()}`,
      workspace,
      additionalDirectories: additionalDirectory
        ? [{ id: randomUUID(), path: additionalDirectory }]
        : undefined,
    }),
  });
  assert.equal(project.status, 200, await project.clone().text());
  const {
    data: { id: projectId },
  } = (await project.json()) as { data: { id: string } };
  return projectId;
}

async function open(
  t: TestContext,
  {
    blockedPages = [],
    withSecondProject = false,
    withSecondServer = false,
    allowBlockedRequests = false,
    clock,
  }: {
    blockedPages?: number[];
    withSecondProject?: boolean;
    withSecondServer?: boolean;
    allowBlockedRequests?: boolean;
    clock?: { timezoneId: string; todayAt: Date };
  } = {},
) {
  assert.ok(dataDirectory);
  const projectId = await createProject();
  const historicalId = randomUUID();
  seedConversations(
    resolve(dataDirectory, "database", "agw.db"),
    projectId,
    historicalId,
    clock?.todayAt,
  );

  const { page, errors } = await fixture.newPage();
  t.after(async () => {
    await page.close();
    assert.deepEqual(
      errors.filter(
        (message) =>
          !(allowBlockedRequests || blockedPages.length) ||
          !message.includes("net::ERR_BLOCKED_BY_CLIENT"),
      ),
      [],
      serverOutput,
    );
  });
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("Emulation.setTimezoneOverride", {
    timezoneId: clock?.timezoneId ?? "Asia/Singapore",
  });
  const blockPages = (indices: number[]) =>
    devtools.send("Network.setBlockedURLs", {
      urls: indices.map(
        (index) => `${apiUrl}/api/projects/${projectId}/conversations?*pageIndex=${index}&*`,
      ),
    });
  if (allowBlockedRequests || blockedPages.length) {
    await devtools.send("Network.enable");
    await blockPages(blockedPages);
  }
  const query = new URLSearchParams({ serverUrl: apiUrl, token, projectId, historicalId });
  if (withSecondProject) query.set("otherProjectId", await createProject());
  const otherServerUrl = new URL(apiUrl);
  otherServerUrl.hostname = "localhost";
  if (withSecondServer) query.set("otherServerUrl", otherServerUrl.origin);
  await page.goto(`${fixture.origin}/?${query}`);
  if (!blockedPages.includes(1)) {
    try {
      await page.getByRole("button", { name: "Today", exact: true }).waitFor();
    } catch (error) {
      throw new Error(
        `Conversation sidebar did not load.\n${await page.locator("body").innerText()}\n${errors.join("\n")}\n${serverOutput}`,
        { cause: error },
      );
    }
  }
  return {
    page,
    devtools,
    projectId,
    historicalId,
    blockPages,
    otherServerUrl: otherServerUrl.origin,
  };
}

async function holdRequests(page: FixturePage, matches: (url: URL) => boolean, times?: number) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    matches,
    async (route) => {
      await gate;
      await route.continue();
    },
    { times },
  );
  return release;
}

function afterPaint(page: FixturePage) {
  return page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

function requestedPages(page: FixturePage) {
  const pages: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    const index = url.searchParams.get("pageIndex");
    if (index && url.pathname.endsWith("/conversations") && !url.searchParams.has("favoritesOnly"))
      pages.push(index);
  });
  return pages;
}

async function assertHistoryVisible(history: ReturnType<FixturePage["getByRole"]>) {
  const position = await history.evaluate((row) => {
    const group = row.closest('[data-slot="collapsible"]')!;
    const root = group.parentElement!;
    const header = group.querySelector("button[aria-expanded]")!;
    const rowBox = row.getBoundingClientRect();
    return {
      scrollTop: root.scrollTop,
      rowTop: rowBox.top,
      rowBottom: rowBox.bottom,
      headerBottom: header.getBoundingClientRect().bottom,
      viewportBottom: root.getBoundingClientRect().bottom,
    };
  });
  assert.ok(position.scrollTop > 0, JSON.stringify(position));
  assert.ok(position.rowTop >= position.headerBottom - 1, JSON.stringify(position));
  assert.ok(position.rowBottom <= position.viewportBottom + 1, JSON.stringify(position));
}

async function openFiles(t: TestContext, workspace: string, extra?: string) {
  const projectId = await createProject(workspace, extra);
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(
    `${fixture.origin}/?${new URLSearchParams({ serverUrl: apiUrl, token, projectId, files: "1" })}`,
  );
  const action = (name: string) => page.getByRole("button", { name, exact: true });
  const treeItem = (name: string) => page.getByRole("treeitem", { name, exact: true });
  return { page, errors, action, treeItem };
}

test("FilesSidebar_CopyPath_ResolvesHomeRelativeRootFromTheServer", async (t) => {
  assert.ok(dataDirectory);
  const workspace = await mkdtemp(resolve(dataDirectory, "copy-path-"));
  const root = "~/" + relative(homedir(), workspace).replaceAll("\\", "/");
  const projectId = await createProject(root);
  configureApiRuntime({ baseUrl: apiUrl, token });
  t.after(resetApiRuntime);
  assert.equal(
    await resolveProjectFilePath(projectId, null, "docs/AGENTS.md", root),
    resolve(workspace, "docs/AGENTS.md"),
  );
});

test("FilesSidebar_ContextMenu_RenamesCopiesMovesAndCopiesPaths", async (t) => {
  assert.ok(dataDirectory);
  const workspace = await mkdtemp(resolve(dataDirectory, "menu-"));
  await mkdir(resolve(workspace, "docs/empty"), { recursive: true });
  await mkdir(resolve(workspace, "archive"));
  await writeFile(resolve(workspace, "docs/guide.md"), "文档");
  const { page, treeItem, errors } = await openFiles(t, workspace);
  await page
    .context()
    .grantPermissions(["clipboard-read", "clipboard-write"], { origin: fixture.origin });
  const item = (path: string) => page.locator(`[data-file-path="${path}"]`);
  const menu = (name: string) => page.getByRole("menuitem", { name, exact: true });
  const choose = async (path: string, action: string) => {
    const target = path ? item(path) : page.locator(".agw-file-root button[aria-expanded]");
    await target.click({ button: "right" });
    await menu(action).click();
  };
  await treeItem("docs").click();
  await choose("docs/guide.md", "Copy Path");
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    resolve(workspace, "docs/guide.md"),
  );
  await choose("docs/empty", "Copy Relative Path");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "docs/empty");
  await choose("docs/guide.md", "Rename");
  const name = page.getByRole("textbox", { name: "Rename" });
  assert.equal(await name.inputValue(), "guide.md");
  await afterPaint(page);
  assert.equal(await name.evaluate((input) => document.activeElement === input), true);
  assert.equal(
    await name.evaluate((input: HTMLInputElement) =>
      input.value.slice(input.selectionStart!, input.selectionEnd!),
    ),
    "guide",
  );
  await name.fill("draft.md");
  await name.press("Enter");
  await item("docs/draft.md").waitFor();
  await item("docs/guide.md").waitFor({ state: "detached" });
  await choose("docs/draft.md", "Copy");
  await choose("docs/draft.md", "Paste");
  await item("docs/draft copy.md").waitFor();
  await choose("docs", "Paste");
  await item("docs/draft copy 2.md").waitFor();
  assert.equal(await readFile(resolve(workspace, "docs/draft copy 2.md"), "utf8"), "文档");
  await choose("docs/draft.md", "Cut");
  await choose("archive", "Paste");
  await item("archive/draft.md").waitFor();
  await item("docs/draft.md").waitFor({ state: "detached" });
  await assert.rejects(access(resolve(workspace, "docs/draft.md")), { code: "ENOENT" });
  assert.equal(await readFile(resolve(workspace, "archive/draft.md"), "utf8"), "文档");
  await item("docs").click({ button: "right" });
  assert.equal(await menu("Paste").isDisabled(), true);
  await menu("Copy").click();
  await item("docs/empty").click({ button: "right" });
  assert.equal(await menu("Paste").isDisabled(), true);
  await page.keyboard.press("Escape");
  await choose("archive", "Paste");
  await item("archive/docs").waitFor();
  await access(resolve(workspace, "archive/docs/empty"));
  await choose("archive/docs", "Rename");
  await name.fill("renamed");
  await name.press("Enter");
  await item("archive/renamed").waitFor();
  await choose("archive/renamed", "Cut");
  await choose("", "Paste");
  await item("renamed").waitFor();
  await item("archive/renamed").waitFor({ state: "detached" });
  assert.equal(await readFile(resolve(workspace, "renamed/draft copy.md"), "utf8"), "文档");
  assert.deepEqual(errors, []);
});

test("FilesSidebar_MoveConflict_PreservesBothFilesAndAllowsRetry", async (t) => {
  assert.ok(dataDirectory);
  const workspace = await mkdtemp(resolve(dataDirectory, "move-conflict-"));
  await mkdir(resolve(workspace, "docs"));
  await mkdir(resolve(workspace, "other"));
  await writeFile(resolve(workspace, "a.md"), "original");
  await writeFile(resolve(workspace, "b.md"), "existing");
  await writeFile(resolve(workspace, "docs/a.md"), "protected");
  const { page, treeItem, errors } = await openFiles(t, workspace);
  const choose = async (file: string, action: string) => {
    await treeItem(file).click({ button: "right" });
    await page.getByRole("menuitem", { name: action, exact: true }).click();
  };
  await choose("a.md", "Rename");
  const name = page.getByRole("textbox", { name: "Rename" });
  await name.fill("b.md");
  await name.press("Enter");
  await page.locator("form").getByRole("alert").waitFor();
  await name.press("Escape");
  assert.equal(await readFile(resolve(workspace, "b.md"), "utf8"), "existing");
  await choose("a.md", "Cut");
  const rejected = page.waitForResponse((response) => response.url().includes("/api/files/move"));
  await choose("docs", "Paste");
  assert.equal((await rejected).status(), 400);
  assert.equal(await readFile(resolve(workspace, "docs/a.md"), "utf8"), "protected");
  assert.equal(await readFile(resolve(workspace, "a.md"), "utf8"), "original");
  await choose("other", "Paste");
  await page.locator('[data-file-path="other/a.md"]').waitFor();
  assert.equal(await readFile(resolve(workspace, "other/a.md"), "utf8"), "original");
  assert.deepEqual(
    errors.filter((error) => !error.includes("status of 400 (Bad Request)")),
    [],
  );
});

test("FilesSidebar_PagedSearch_RevealsAnOffscreenFileInALargeTree", async (t) => {
  assert.ok(dataDirectory);
  const workspace = await mkdtemp(resolve(dataDirectory, "large-tree-"));
  await Promise.all(
    Array.from({ length: 210 }, (_, i) => writeFile(resolve(workspace, `file-${i}.ts`), "")),
  );
  await writeFile(resolve(workspace, "z.txt"), "match\n".repeat(100) + "last match");
  const { page, action, treeItem, errors } = await openFiles(t, workspace);
  await treeItem("file-0.ts").waitFor();
  assert.equal(await treeItem("z.txt").count(), 0);
  await action("Search file contents").click();
  await page.getByRole("textbox", { name: "Search file contents" }).fill("match");
  await action("Show more").click();
  await page.getByText("101 matching lines", { exact: true }).waitFor();
  await page.getByRole("button", { name: /last match/ }).click();
  assert.equal(await page.getByLabel("Selected source").textContent(), "z.txt:101");
  await action("Reveal current file").click();
  await treeItem("z.txt").waitFor();
  await afterPaint(page);
  const inView = await treeItem("z.txt").evaluate((row) => {
    const view = row.closest(".agw-file-scroll")!.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    return bounds.top >= view.top && bounds.bottom <= view.bottom;
  });
  assert.ok(inView);
  assert.deepEqual(errors, []);
});

test("FilesSidebar_CreateRevealAndSearch_UsesRealProjectFilesAndPreservesSelection", async (t) => {
  assert.ok(dataDirectory);
  const workspace = await mkdtemp(resolve(dataDirectory, "explorer-"));
  await mkdir(resolve(workspace, "docs"));
  await writeFile(resolve(workspace, "docs", "guide.md"), "First\nSecond\n找到 A.B");
  await writeFile(resolve(workspace, "a.b.ts"), "axb");
  const extra = await mkdtemp(resolve(dataDirectory, "extra-"));
  await writeFile(resolve(extra, "extra.txt"), "Additional directory");
  const { page, action, treeItem, errors } = await openFiles(t, workspace, extra);
  const docsIcon = treeItem("docs").locator(".agw-file-folder-icon");
  assert.equal(
    await docsIcon.evaluate((icon) => getComputedStyle(icon).fill === getComputedStyle(icon).color),
    true,
  );
  await treeItem("docs").click();
  await treeItem("guide.md").waitFor();
  assert.equal(await docsIcon.evaluate((icon) => getComputedStyle(icon).fill), "none");
  await action("New folder").click();
  const folder = page.getByLabel("New folder path");
  assert.equal(await folder.inputValue(), "docs/");
  await folder.fill("docs/notes");
  await folder.press("Enter");
  await treeItem("notes").waitFor();
  await action("New file").click();
  const file = page.getByLabel("New file path");
  assert.equal(await file.inputValue(), "docs/notes/");
  await file.fill("../outside.txt");
  await file.press("Enter");
  await page.getByText("Enter a relative path with a valid name.").waitFor();
  await file.fill("docs/notes/today.json");
  await action("Create file").click();
  await treeItem("today.json").waitFor();
  assert.equal(await readFile(resolve(workspace, "docs/notes/today.json"), "utf8"), "");
  await action("Collapse groups").click();
  assert.ok(await treeItem("today.json").isHidden());
  await action("Expand groups").click();
  await treeItem("today.json").waitFor();
  await treeItem("notes").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New folder" }).click();
  assert.equal(await folder.inputValue(), "docs/notes/");
  await folder.press("Escape");
  await treeItem("docs").click();
  await treeItem("today.json").waitFor({ state: "hidden" });
  await action("Reveal current file").click();
  await treeItem("today.json").waitFor();
  await action("Search file contents").click();
  const search = page.getByRole("textbox", { name: "Search file contents" });
  await search.fill("a.b");
  await search.press("Enter");
  await page.getByText("1 matching line", { exact: true }).waitFor();
  await page.getByRole("button", { name: /找到/ }).click();
  assert.equal(await page.getByLabel("Selected source").textContent(), "docs/guide.md:3");
  await action("Reveal current file").click();
  await page.locator('[data-file-path="docs/guide.md"][aria-selected="true"]').waitFor();
  const checkColors = async () => {
    const colors = await page
      .locator(".agw-file-icon, .agw-file-folder-icon")
      .evaluateAll((icons) => icons.map((icon) => getComputedStyle(icon).color));
    assert.ok(new Set(colors).size >= 3, JSON.stringify(colors));
    for (const color of colors) assert.doesNotMatch(color, /^rgb\((\d+), \1, \1\)$/);
  };
  await checkColors();
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await checkColors();
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  const bundledCssThemes = ["mountain-paper", "turrell-halo", "urushi-makie", "svalbard-fjord"];
  for (const [index, theme] of bundledCssThemes.entries()) {
    const tag = await page.addStyleTag({
      path: resolve(`../../extensions/${theme}-theme/themes/${theme}.css`),
    });
    await page.evaluate(() => document.documentElement.setAttribute("data-extension-theme", ""));
    assert.equal(
      await treeItem("guide.md")
        .locator(".agw-file-name")
        .evaluate((node) => getComputedStyle(node).fontSize),
      "13px",
    );
    await checkColors();
    if (index < bundledCssThemes.length - 1)
      await tag.evaluate((node) => node.parentNode?.removeChild(node));
  }
  await page.getByRole("combobox", { name: "Project directory" }).click();
  await page.getByRole("option", { name: /extra-/ }).click();
  await treeItem("extra.txt").waitFor();
  await action("Reveal current file").click();
  await page.locator('[data-file-path="docs/guide.md"][aria-selected="true"]').waitFor();
  assert.equal(errors.length, 0, errors.join("\n"));
  await action("New file").click();
  await file.fill("docs/guide.md");
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" && response.url().includes("/api/files/write"),
  );
  await file.press("Enter");
  assert.equal((await rejected).status(), 400);
  await page.locator("form").getByRole("alert").waitFor();
  assert.equal(
    await readFile(resolve(workspace, "docs/guide.md"), "utf8"),
    "First\nSecond\n找到 A.B",
  );
  await file.press("Escape");
  await file.waitFor({ state: "hidden" });
  assert.deepEqual(
    errors.filter((error) => !error.includes("status of 400 (Bad Request)")),
    [],
  );
});

test("ConversationSidebar_ThemeClasses_ScaleWithTheInterfaceAndAcceptOverrides", async (t) => {
  const { page } = await open(t);
  await page.getByRole("button", { name: "Today conversation 4", exact: true }).click();
  const title = page.locator(".agw-conversation-row.is-active .agw-conversation-title");
  assert.equal(await title.innerText(), "Today conversation 4");
  const metrics = () =>
    page
      .locator(".agw-conversation-sidebar")
      .evaluate((sidebar) => [
        getComputedStyle(sidebar.querySelector(".agw-sidebar-title")!).fontSize,
        getComputedStyle(sidebar.querySelector(".agw-conversation-date")!).fontSize,
        getComputedStyle(sidebar.querySelector(".agw-conversation-button")!).height,
        getComputedStyle(sidebar.querySelector(".agw-conversation-tools")!).gap,
      ]);
  assert.deepEqual(await metrics(), ["14px", "12px", "32px", "0px"]);
  const clock = await page
    .locator(".agw-conversation-row.is-active .agw-conversation-button")
    .evaluate((button) => getComputedStyle(button, "::after").content);
  assert.equal(clock, '"00:01"');
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "20px";
    await Promise.all(
      document
        .getAnimations()
        .filter((item) => item instanceof CSSTransition)
        .map((item) => item.finished),
    );
  });
  assert.deepEqual(await metrics(), ["17.5px", "15px", "40px", "0px"]);
  const sheet = await page.addStyleTag({
    content: ".agw-conversation-tools { gap: 4px } .agw-conversation-title { font-style: italic }",
  });
  assert.equal(await title.evaluate((element) => getComputedStyle(element).fontStyle), "italic");
  assert.equal((await metrics())[3], "4px");
  await sheet.evaluate((element) => {
    element.parentNode!.removeChild(element);
  });
  assert.equal(await title.evaluate((element) => getComputedStyle(element).fontStyle), "normal");
});

function conversationRow(page: FixturePage, group: string, title: string) {
  return page
    .getByRole("button", { name: group, exact: true })
    .locator("..")
    .getByRole("button", { name: title, exact: true });
}

test("ConversationSidebar_Favorites_TwoClientsRefreshOnFocusAndKeepTheDateRow", async (t) => {
  const { page, projectId } = await open(t, { withSecondProject: true });
  const { page: second, errors } = await fixture.newPage();
  t.after(async () => {
    await second.close();
    assert.deepEqual(errors, []);
  });
  const devtools = await second.context().newCDPSession(second);
  await devtools.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Singapore" });
  await second.goto(page.url());
  const title = "Yesterday conversation 1";
  const history = conversationRow(page, "Yesterday", title);
  const otherHistory = conversationRow(second, "Yesterday", title);
  await otherHistory.waitFor();
  await history.focus();
  await page.keyboard.press("Tab");
  const add = history.locator("..").getByRole("button", { name: "Add to favorites" });
  await add.and(page.locator(":focus")).waitFor();
  await add.press("Space");
  const favorite = conversationRow(page, "Favorites", title);
  await favorite.waitFor();
  assert.notEqual(await favorite.getAttribute("id"), await history.getAttribute("id"));
  assert.equal(await page.getByLabel("Active tab mode").textContent(), "");
  assert.equal(await page.getByLabel("Conversations loaded").textContent(), "20");
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: apiUrl, token }),
  );
  const result = await service.getProjectConversations(projectId, { favoritesOnly: true });
  assert.equal(result.total, 1);
  assert.equal(
    (await service.getProjectConversationDetails(projectId, result.items[0]!.conversationId))
      .isFavorite,
    true,
  );

  await second.evaluate(() => window.dispatchEvent(new Event("focus")));
  const otherFavorite = conversationRow(second, "Favorites", title);
  await otherFavorite.waitFor();
  await otherHistory.focus();
  await otherHistory.locator("..").getByRole("button", { name: "Remove from favorites" }).waitFor();
  await otherFavorite.focus();
  await otherFavorite
    .locator("..")
    .getByRole("button", { name: "Remove from favorites" })
    .press("Enter");
  await otherFavorite.waitFor({ state: "detached" });
  await otherHistory.and(second.locator(":focus")).waitFor();
  await page.getByRole("button", { name: "Refresh conversations" }).click();
  await favorite.waitFor({ state: "detached" });
  await history.focus();
  await add.waitFor();
  await add.click();
  await favorite.waitFor();
  await page.getByRole("button", { name: "Switch project" }).click();
  await page.getByText("No chat history yet").waitFor();
  assert.equal(await page.getByRole("button", { name: "Favorites", exact: true }).count(), 0);
});

test("ConversationSidebar_Favorites_OpensOldHistoryAndSharesStatusAndRename", async (t) => {
  const { page, projectId, historicalId } = await open(t);
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: apiUrl, token }),
  );
  await service.setProjectConversationFavorite(projectId, historicalId, true);
  await page.reload();
  const favorite = conversationRow(page, "Favorites", "Historical conversation");
  const history = conversationRow(page, "2024-02-29", "Historical conversation");
  await favorite.waitFor();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Conversations loaded"]')?.textContent === "21",
  );
  assert.equal(await history.count(), 0);
  await favorite.dblclick();
  await history.waitFor();
  assert.equal(await page.getByLabel("Active tab mode").textContent(), "Pinned");
  assert.equal(await favorite.getAttribute("aria-current"), "true");
  assert.equal(await history.getAttribute("aria-current"), "true");
  assert.equal(await page.locator(".agw-conversation-scroll").evaluate((el) => el.scrollTop), 0);
  await page.getByRole("button", { name: "Start another turn" }).click();
  await favorite.getByRole("img", { name: "Running" }).waitFor();
  await history.getByRole("img", { name: "Running" }).waitFor();
  await history.click();
  await assertHistoryVisible(history);
  await history.locator("..").getByRole("button", { name: "Rename conversation" }).click();
  await page.getByLabel("Conversation title").fill("Renamed favorite");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await conversationRow(page, "Favorites", "Renamed favorite").waitFor();
  await conversationRow(page, "Today", "Renamed favorite").waitFor();
});

test("ConversationSidebar_Favorites_PagesIndependentlyAndRetriesFailedRequests", async (t) => {
  const { page, projectId, historicalId, devtools } = await open(t, { allowBlockedRequests: true });
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: apiUrl, token }),
  );
  const history = await service.getProjectConversations(projectId);
  await service.setProjectConversationFavorite(projectId, historicalId, true);
  for (const item of history.items)
    await service.setProjectConversationFavorite(projectId, item.conversationId, true);
  const setBlocked = (urls: string[]) => devtools.send("Network.setBlockedURLs", { urls });
  await setBlocked(["*conversations?*favoritesOnly=true*"]);
  await page.reload();
  const retry = page.getByRole("button", { name: "Retry favorites", exact: true });
  await retry.waitFor();
  await conversationRow(page, "Today", "Today conversation 1").waitFor();
  await setBlocked([]);
  await retry.click();
  const more = page.getByRole("button", { name: "Load more", exact: true });
  await more.waitFor();
  assert.equal(await page.locator('[id*="favorites:"][data-conversation-row]').count(), 20);
  await setBlocked(["*conversations?*pageIndex=2*favoritesOnly=true*"]);
  await more.click();
  const next = page.getByRole("button", { name: "Retry loading more favorites" });
  await next.waitFor();
  await setBlocked([]);
  await next.click();
  await conversationRow(page, "Favorites", "Historical conversation").waitFor();
  assert.equal(await page.locator('[id*="history:"][data-conversation-row]').count(), 20);
  await page.getByRole("button", { name: "Favorites", exact: true }).press("Enter");
  const scroll = page.locator(".agw-conversation-scroll");
  await scroll.evaluate((root) => {
    root.scrollTop = root.scrollHeight;
  });
  await conversationRow(page, "Yesterday", "Yesterday conversation 36").waitFor();
  await scroll.evaluate((root) => {
    root.scrollTop = root.scrollHeight;
  });
  await conversationRow(page, "2024-02-29", "Historical conversation").waitFor();
  await page.getByRole("button", { name: "Favorites", exact: true }).press("Space");
  assert.equal(
    await page.getByRole("button", { name: "Historical conversation", exact: true }).count(),
    2,
  );
  assert.equal(await page.getByLabel("Conversations loaded").textContent(), "45");
});

test("ConversationSidebar_Favorites_RemovingWhileHistoryLoadsKeepsHistoryAvailable", async (t) => {
  const { page, projectId, historicalId } = await open(t);
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: apiUrl, token }),
  );
  await service.setProjectConversationFavorite(projectId, historicalId, true);
  const release = await holdRequests(
    page,
    (url) => url.pathname.endsWith("/conversations") && !url.searchParams.has("favoritesOnly"),
    1,
  );
  try {
    await page.reload();
    const favorite = conversationRow(page, "Favorites", "Historical conversation");
    await favorite.focus();
    await favorite
      .locator("..")
      .getByRole("button", { name: "Remove from favorites" })
      .press("Enter");
    await favorite.waitFor({ state: "detached" });
  } finally {
    release();
  }
  await conversationRow(page, "Today", "Today conversation 1").waitFor();
});

test("ConversationSidebar_Favorites_ProjectChangeDuringWriteIsolatesTheResponse", async (t) => {
  const { page } = await open(t, { withSecondProject: true });
  const url = `${apiUrl}/api/projects/conversations/favorite`;
  const release = await holdRequests(page, (request) => request.href === url, 1);
  const requested = page.waitForRequest(url);
  const saved = page.waitForResponse((response) => response.url() === url && response.ok());
  const changeProject = page.getByRole("button", { name: "Switch project" });
  const title = "Today conversation 1";
  try {
    const history = conversationRow(page, "Today", title);
    await history.focus();
    await history.locator("..").getByRole("button", { name: "Add to favorites" }).click();
    await requested;
    await changeProject.click();
    await page.getByText("No chat history yet").waitFor();
  } finally {
    release();
  }
  await saved;
  await afterPaint(page);
  assert.equal(await page.locator("[data-conversation-row]").count(), 0);
  await changeProject.click();
  await conversationRow(page, "Favorites", title).waitFor();
});

test("ConversationSidebar_Favorites_ShiftRangeDeletesEachConversationOnce", async (t) => {
  const { page } = await open(t);
  const title = "Today conversation 2";
  const history = conversationRow(page, "Today", title);
  await history.focus();
  await history.locator("..").getByRole("button", { name: "Add to favorites" }).click();
  const favorite = conversationRow(page, "Favorites", title);
  await favorite.click();
  await history.press("Shift+Enter");
  await page.getByText("2 conversations selected", { exact: true }).waitFor();
  await favorite.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Delete 2 conversations" }).click();
  const deleted: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "DELETE") deleted.push(request.url());
  });
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await favorite.waitFor({ state: "detached" });
  await history.waitFor({ state: "detached" });
  await conversationRow(page, "Today", "Today conversation 3").waitFor();
  assert.equal(await conversationRow(page, "Today", "Today conversation 1").count(), 0);
  assert.equal(deleted.length, 2);
  assert.equal(new Set(deleted).size, 2);
});

test("ConversationSidebar_Favorites_TabRevealHonorsCollapseAndRemovalRestoresFocus", async (t) => {
  const { page, projectId, historicalId } = await open(t);
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: apiUrl, token }),
  );
  await service.setProjectConversationFavorite(projectId, historicalId, true);
  await page.reload();
  const header = page.getByRole("button", { name: "Favorites", exact: true });
  const favorite = conversationRow(page, "Favorites", "Historical conversation");
  const history = conversationRow(page, "2024-02-29", "Historical conversation");
  const openTab = page.getByRole("button", { name: "Open historical tab" });
  const newTab = page.getByRole("button", { name: "New conversation", exact: true });
  await favorite.waitFor();
  await header.press("Enter");
  await openTab.click();
  await history.waitFor();
  await assertHistoryVisible(history);
  assert.equal(await header.getAttribute("aria-expanded"), "false");
  await newTab.click();
  await header.press("Space");
  await openTab.click();
  await favorite.and(page.locator("[aria-current=true]")).waitFor();
  await newTab.click();
  await history.waitFor({ state: "detached" });
  await favorite.focus();
  await favorite
    .locator("..")
    .getByRole("button", { name: "Remove from favorites" })
    .press("Enter");
  await header.waitFor({ state: "detached" });
  await conversationRow(page, "Today", "Today conversation 1")
    .and(page.locator(":focus"))
    .waitFor();
});

test("ConversationSidebar_Favorites_FailedWriteKeepsBothRowsAndDisablesBothStarsWhileSaving", async (t) => {
  const { page, devtools } = await open(t, { allowBlockedRequests: true });
  const title = "Today conversation 1";
  const history = conversationRow(page, "Today", title);
  await history.focus();
  await history.locator("..").getByRole("button", { name: "Add to favorites" }).click();
  const favorite = conversationRow(page, "Favorites", title);
  await favorite.focus();
  const remove = favorite.locator("..").getByRole("button", { name: "Remove from favorites" });
  const url = `${apiUrl}/api/projects/conversations/favorite`;
  await devtools.send("Network.setBlockedURLs", { urls: [url] });
  await remove.click();
  await page.locator('[data-sonner-toast][data-type="error"]').waitFor();
  await favorite.focus();
  await remove.waitFor();
  await devtools.send("Network.setBlockedURLs", { urls: [] });
  const release = await holdRequests(page, (request) => request.href === url, 1);
  const pending = page.waitForRequest(url);
  try {
    await remove.click();
    await pending;
    await page.waitForFunction(
      () =>
        document.querySelectorAll('button[aria-label="Remove from favorites"]:disabled').length ===
        2,
    );
  } finally {
    release();
  }
  await favorite.waitFor({ state: "detached" });
  await history.and(page.locator(":focus")).waitFor();
});

test("ConversationSidebar_PagingIntoACollapsedGroup_PausesUntilUserContinues", async (t) => {
  const { page } = await open(t);
  const today = page.getByRole("button", { name: "Today", exact: true });
  const yesterday = page.getByRole("button", { name: "Yesterday", exact: true });
  const scroll = today.locator("../..");
  await scroll.evaluate((root) => {
    root.scrollTop = 180;
  });
  const headingTop = (await yesterday.boundingBox())!.y;
  const scrollTop = (await scroll.boundingBox())!.y;
  assert.ok(Math.abs(headingTop - scrollTop) <= 1);

  const pages = requestedPages(page);
  await yesterday.press("Enter");
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Conversations loaded"]')?.textContent === "40",
  );
  assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("[data-conversation-row]").count(), 4);
  await afterPaint(page);
  assert.deepEqual(pages, ["2"]);

  await yesterday.press("Space");
  assert.equal(await yesterday.getAttribute("aria-expanded"), "true");
  await scroll.evaluate((root) => {
    root.scrollTop = root.scrollHeight;
  });
  await page.getByRole("button", { name: "Historical conversation", exact: true }).waitFor();
  assert.equal(await yesterday.count(), 1);
  assert.equal(await page.locator("[data-conversation-row]").count(), 45);
  await yesterday.press("Space");
  await page.getByRole("button", { name: "Today conversation 4", exact: true }).click();
  await page
    .getByRole("button", { name: "Historical conversation", exact: true })
    .press("Shift+Enter");
  await page.getByText("2 conversations selected", { exact: true }).waitFor();
});

test("ConversationSidebar_ActiveHistoryAndRename_UsesTheLocalDateAndPreservesActions", async (t) => {
  const { page, devtools, historicalId } = await open(t);
  const pages = requestedPages(page);
  const detail = page.waitForResponse(
    (response) => response.url().endsWith(`/conversations/${historicalId}`) && response.ok(),
  );
  await page.getByRole("button", { name: "Open historical tab" }).press("Enter");
  await detail;
  const history = page.getByRole("button", { name: "Historical conversation", exact: true });
  await history.waitFor();
  assert.equal(await history.getAttribute("aria-current"), "true");
  await assertHistoryVisible(history);
  await afterPaint(page);
  assert.deepEqual(pages, []);
  const row = history.locator("..");
  assert.equal(await row.locator(".agw-conversation-actions").count(), 0);
  await history.focus();
  await row.getByRole("button", { name: "Rename conversation" }).waitFor();
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  try {
    await tooltip.filter({ hasText: "Created 2024-02-29 08:00" }).waitFor();
  } catch (error) {
    const focus = await history.evaluate((row) => ({
      focused: row === document.activeElement,
      state: row.getAttribute("data-state"),
      describedBy: row.getAttribute("aria-describedby"),
    }));
    throw new Error(
      `Expected the focused row's date tooltip. ${JSON.stringify(focus)} ${await tooltip.allTextContents()}`,
      { cause: error },
    );
  }
  await devtools.send("Emulation.setTimezoneOverride", { timezoneId: "America/Los_Angeles" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: "2024-02-28", exact: true }).waitFor();
  await devtools.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Singapore" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: "2024-02-29", exact: true }).waitFor();

  await history.hover();
  const more = row.getByRole("button", { name: "More conversation actions" });
  const rowBounds = await row.boundingBox();
  const moreBounds = await more.boundingBox();
  assert.ok(rowBounds && moreBounds);
  assert.equal(moreBounds.x + moreBounds.width, rowBounds.x + rowBounds.width);
  await more.click();
  await page.getByRole("menuitem", { name: "Inspect title" }).click();
  assert.equal(await page.getByLabel("Inspected title").textContent(), "Historical conversation");
  await history.focus();
  await row.getByRole("button", { name: "Rename conversation" }).click();
  await page.getByLabel("Conversation title").fill("Renamed conversation");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const renamed = page.getByRole("button", { name: "Renamed conversation", exact: true });
  await renamed.waitFor();
  const today = page.getByRole("button", { name: "Today", exact: true });
  assert.equal(
    await today.locator("..").locator("[data-conversation-row][aria-current=true]").count(),
    1,
  );
  assert.equal(await page.getByRole("button", { name: "2024-02-29", exact: true }).count(), 0);

  await page.getByRole("button", { name: "Open chat settings" }).click();
  await page.getByText("historical-engine-session", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Archive the Codex engine session" }).click();
  await page.getByRole("button", { name: "History (1)", exact: true }).click();
  await page.getByText("historical-engine-session", { exact: true }).waitFor();
  await page.getByRole("switch", { name: "Only Stream Turn Result" }).click();
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByLabel("Variable 1 key").fill("EXAMPLE");
  await page.getByLabel("Variable 1 value").fill("value");
  await page.getByRole("button", { name: "Save Settings" }).click();
  await page.getByRole("button", { name: "Open chat settings" }).click();
  assert.equal(
    await page
      .getByRole("switch", { name: "Only Stream Turn Result" })
      .getAttribute("aria-checked"),
    "true",
  );
  assert.equal(await page.getByLabel("Variable 1 value").inputValue(), "value");
  await page.getByRole("button", { name: "Close", exact: true }).last().click();
});

test("ConversationSidebar_HistoricalRevealWhilePaging_WaitsForTheNextUserScroll", async (t) => {
  const { page, projectId } = await open(t);
  const scroll = page.getByRole("button", { name: "Today", exact: true }).locator("../..");
  const pages = requestedPages(page);
  const isSecondPage = (url: URL) =>
    url.pathname === `/api/projects/${projectId}/conversations` &&
    url.searchParams.get("pageIndex") === "2";
  const releaseSecondPage = await holdRequests(page, isSecondPage, 1);
  const nextPage = page.waitForRequest((request) => isSecondPage(new URL(request.url())));
  const history = page.getByRole("button", { name: "Historical conversation", exact: true });
  try {
    await scroll.evaluate((root) => {
      root.scrollTop = root.scrollHeight;
    });
    await nextPage;
    await page.getByRole("button", { name: "Open historical tab" }).press("Enter");
    await history.waitFor();
    await assertHistoryVisible(history);
    assert.deepEqual(pages, ["2"]);
  } finally {
    releaseSecondPage();
  }

  await page.waitForFunction(
    () => document.querySelector('[aria-label="Conversations loaded"]')?.textContent === "41",
  );
  await afterPaint(page);
  await assertHistoryVisible(history);
  assert.deepEqual(pages, ["2"]);

  const viewport = (await scroll.boundingBox())!;
  await page.mouse.move(viewport.x + 20, viewport.y + viewport.height / 2);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Conversations loaded"]')?.textContent === "45",
  );
  await assertHistoryVisible(history);
  assert.deepEqual(pages, ["2", "3"]);
});

test("ConversationSidebar_RangeAndDeletion_UsesVisibleRowsAndKeepsSingleRowActions", async (t) => {
  const { page } = await open(t);
  const today = page.getByRole("button", { name: "Today", exact: true });
  const yesterday = page.getByRole("button", { name: "Yesterday", exact: true });
  const current = page.getByRole("button", { name: "Today conversation 1", exact: true });
  const lastToday = page.getByRole("button", { name: "Today conversation 4", exact: true });
  const firstYesterday = page.getByRole("button", {
    name: "Yesterday conversation 1",
    exact: true,
  });
  await firstYesterday.click();
  assert.equal(await page.getByLabel("Active tab mode").textContent(), "Preview");
  await firstYesterday.dblclick();
  assert.equal(await page.getByLabel("Active tab mode").textContent(), "Pinned");
  await yesterday.click();
  assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
  await lastToday.press("Shift+Enter");
  await page.getByText("1 conversation selected", { exact: true }).waitFor();
  await yesterday.click();
  await firstYesterday.click({ modifiers: ["Shift"] });
  await page.getByText("2 conversations selected", { exact: true }).waitFor();
  await firstYesterday.focus();
  await firstYesterday.locator("..").getByRole("button", { name: "Delete conversation" }).click();
  await page
    .getByRole("dialog")
    .getByText(/permanently delete "Yesterday conversation 1"/)
    .waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await firstYesterday.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Delete 2 conversations" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await firstYesterday.waitFor({ state: "detached" });
  assert.equal(await lastToday.count(), 0);
  assert.equal(await current.count(), 1);
  await page.getByRole("button", { name: "Delete All History" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Clear all", exact: true }).click();
  await page.getByText("No chat history yet").waitFor();
  assert.equal(await today.count(), 0);
});

test("ConversationSidebar_PointerEntersCreatorIcon_ShowsTheCreatorTooltip", async (t) => {
  const { page } = await open(t);
  const row = page.getByRole("button", { name: "Today conversation 2", exact: true });
  await row.getByRole("img", { name: "Created by Agw" }).hover();
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  await tooltip.filter({ hasText: "Created by Agw" }).waitFor();
  await row.locator(".agw-conversation-title").hover();
  await tooltip
    .filter({ hasText: "Today conversation 2" })
    .filter({ hasText: "Updated" })
    .waitFor();
  await page.keyboard.press("Escape");
  await tooltip.waitFor({ state: "detached" });
});

test("ConversationSidebar_ContextMenu_UsesTheInvokingRowAndRestoresFocus", async (t) => {
  const { page } = await open(t);
  const first = page.getByRole("button", { name: "Today conversation 1", exact: true });
  const second = page.getByRole("button", { name: "Today conversation 2", exact: true });
  const third = page.getByRole("button", { name: "Today conversation 3", exact: true });
  await first.click();
  await second.press("Shift+Enter");
  await second.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete 2 conversations" }).waitFor();
  await page.keyboard.press("Escape");
  await second.and(page.locator(":focus")).waitFor();
  await third.click({ button: "right" });
  await page.getByText("0 conversations selected", { exact: true }).waitFor({ state: "attached" });
  await page.getByRole("menuitem", { name: "Delete conversation", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/permanently delete "Today conversation 3"/).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await third.and(page.locator(":focus")).waitFor();
});

test("ConversationSidebar_NewTurn_PreservesTheHistoricalRowAndSelectionAnchor", async (t) => {
  const { page, projectId, historicalId } = await open(t);
  const isDetail = (url: URL) =>
    url.pathname === `/api/projects/${projectId}/conversations/${historicalId}`;
  const releasePages = await holdRequests(
    page,
    (url) => url.pathname.endsWith("/conversations") && url.searchParams.get("pageIndex") === "2",
  );
  try {
    const detail = page.waitForResponse(
      (response) => isDetail(new URL(response.url())) && response.ok(),
    );
    await page.getByRole("button", { name: "Open historical tab" }).click();
    await detail;
    const row = page.getByRole("button", { name: "Historical conversation", exact: true });
    await row.press("Shift+Enter");
    await page.getByText("1 conversation selected", { exact: true }).waitFor();

    const releaseDetail = await holdRequests(page, isDetail, 1);
    const requested = page.waitForRequest((request) => isDetail(new URL(request.url())));
    const refreshed = page.waitForResponse(
      (response) => isDetail(new URL(response.url())) && response.ok(),
    );
    try {
      await page.getByRole("button", { name: "Start another turn" }).click();
      await requested;
      assert.equal(await row.getAttribute("aria-description"), "Selected");
    } finally {
      releaseDetail();
    }
    await refreshed;
    await page
      .getByRole("button", { name: "Yesterday conversation 16", exact: true })
      .press("Shift+Enter");
    await page.getByText("2 conversations selected", { exact: true }).waitFor();
    assert.equal(await row.getAttribute("aria-description"), "Selected");
  } finally {
    releasePages();
  }
});

test("ConversationSidebar_MidnightChangesTheLabel_KeepsItsDateGroupCollapsed", async (t) => {
  const now = new Date();
  const offset = ((34 - now.getUTCHours()) % 24) - 12;
  const zone = (hours: number) =>
    hours === 0 ? "Etc/UTC" : `Etc/GMT${hours > 0 ? "-" : "+"}${Math.abs(hours)}`;
  const { page, devtools } = await open(t, {
    clock: {
      timezoneId: zone(offset),
      todayAt: new Date(now.getTime() - 4 * 3_600_000),
    },
  });
  const today = page.getByRole("button", { name: "Today", exact: true });
  const first = conversationRow(page, "Today", "Today conversation 1");
  await first.focus();
  await first.locator("..").getByRole("button", { name: "Add to favorites" }).click();
  const favorites = page.getByRole("button", { name: "Favorites", exact: true });
  await favorites.press("Enter");
  const contentId = await today.getAttribute("aria-controls");
  assert.ok(contentId);
  await today.click();
  assert.equal(await today.getAttribute("aria-expanded"), "false");

  await devtools.send("Emulation.setTimezoneOverride", { timezoneId: zone(offset + 3) });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const yesterday = page.getByRole("button", { name: "Yesterday", exact: true });
  await yesterday.waitFor();
  assert.equal(await favorites.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator(".agw-conversation-date").first().innerText(), "Favorites");
  assert.equal(await yesterday.getAttribute("aria-controls"), contentId);
  assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
  const row = page.getByRole("button", { name: "Today conversation 1", exact: true });
  assert.equal(await row.count(), 0);
  await yesterday.click();
  await row.waitFor();
});

test(
  "ConversationSidebar_MidnightTimer_KeepsYesterdayCollapsedAndGroupsNewConversations",
  { timeout: 20_000 },
  async (t) => {
    const midnight = new Date().setUTCHours(24, 0, 0, 0);
    const { page, devtools, projectId } = await open(t, {
      clock: {
        timezoneId: "Etc/UTC",
        todayAt: new Date(midnight - 4 * 3_600_000),
      },
    });
    const advanceClock = async (budget: number, startTime?: number) => {
      const expired = new Promise<void>((done) =>
        devtools.once("Emulation.virtualTimeBudgetExpired", () => done()),
      );
      await devtools.send("Emulation.setVirtualTimePolicy", {
        policy: "pauseIfNetworkFetchesPending",
        initialVirtualTime: startTime === undefined ? undefined : startTime / 1_000,
        budget,
      });
      await expired;
    };
    const today = page.getByRole("button", { name: "Today", exact: true });
    const contentId = await today.getAttribute("aria-controls");
    assert.ok(contentId);
    await today.press("Enter");
    assert.equal(await today.getAttribute("aria-expanded"), "false");
    await advanceClock(1_000, midnight - 10_000);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    assert.ok((await page.evaluate(() => Date.now())) < midnight);

    await advanceClock(10_000);
    const yesterday = page.getByRole("button", { name: "Yesterday", exact: true });
    await yesterday.waitFor();
    assert.equal(await yesterday.getAttribute("aria-controls"), contentId);
    assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
    assert.equal(await today.count(), 0);

    await page
      .getByRole("button", { name: "New conversation", exact: true })
      .evaluate((button) => (button as HTMLButtonElement).click());
    assert.equal(await page.getByLabel("Active tab mode").textContent(), "New");
    const createTime = await page.evaluate(() => new Date().toISOString());
    assert.ok(Date.parse(createTime) >= midnight);
    assert.ok(dataDirectory);
    const database = new DatabaseSync(resolve(dataDirectory, "database", "agw.db"));
    try {
      database.exec("PRAGMA busy_timeout = 5000");
      prepareConversationInsert(database, projectId).insert(
        randomUUID(),
        "After midnight",
        createTime,
        null,
      );
    } finally {
      database.close();
    }
    await page
      .getByRole("button", { name: "Refresh conversations", exact: true })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await advanceClock(1_000);
    await today
      .locator("..")
      .getByRole("button", { name: "After midnight", exact: true })
      .waitFor();
    assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
  },
);

test("ConversationSidebar_RenameAndClearFailures_ReportEachMutationOnce", async (t) => {
  const { page, devtools, projectId } = await open(t, { allowBlockedRequests: true });
  const row = page.getByRole("button", { name: "Today conversation 1", exact: true });
  await row.focus();
  await row.locator("..").getByRole("button", { name: "Rename conversation" }).click();
  await devtools.send("Network.setBlockedURLs", {
    urls: [`${apiUrl}/api/projects/${projectId}/conversations/*/title`],
  });
  await page.getByLabel("Conversation title").fill("Unable to rename");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const errors = page.locator('[data-sonner-toast][data-type="error"][data-removed="false"]');
  await errors.first().waitFor();
  assert.equal(await errors.count(), 1);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await errors.getByRole("button", { name: "Close toast" }).click();
  await errors.waitFor({ state: "detached" });

  await devtools.send("Network.setBlockedURLs", {
    urls: [`${apiUrl}/api/projects/${projectId}/conversations`],
  });
  await page.getByRole("button", { name: "Delete All History" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Clear all", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await errors.first().waitFor();
  assert.equal(await errors.count(), 1);
  await row.waitFor();
});

test("ConversationSidebar_FailedRequests_PreservesLoadedGroupsAndRetriesEachOperation", async (t) => {
  const { page, blockPages } = await open(t, { blockedPages: [1] });
  await page.getByText("Failed to load conversations", { exact: true }).waitFor();
  await blockPages([2]);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const today = page.getByRole("button", { name: "Today", exact: true });
  await today.waitFor();
  await today.locator("../..").evaluate((root) => {
    root.scrollTop = root.scrollHeight;
  });
  const nextPage = page.getByRole("button", { name: "Retry loading more", exact: true });
  await nextPage.waitFor();
  assert.equal(await page.locator("[data-conversation-row]").count(), 20);
  await blockPages([]);
  await nextPage.click();
  await page.getByRole("button", { name: "Yesterday conversation 36", exact: true }).waitFor();

  await blockPages([1]);
  await page.getByRole("button", { name: "Refresh conversations" }).click();
  const retryRefresh = page.getByRole("button", { name: "Retry refresh" });
  await retryRefresh.waitFor();
  assert.equal(await page.locator("[data-conversation-row]").count(), 40);
  await blockPages([]);
  await retryRefresh.click();
  await retryRefresh.waitFor({ state: "detached" });
  assert.ok((await page.locator("[data-conversation-row]").count()) >= 40);
});

test("ConversationSidebar_ProjectChange_ResetsDatesAndSelectionWhileARefreshIsPending", async (t) => {
  const { page, projectId } = await open(t, { withSecondProject: true });
  const today = page.getByRole("button", { name: "Today", exact: true });
  await today.click();
  assert.equal(await today.getAttribute("aria-expanded"), "false");
  const anchor = page.getByRole("button", { name: "Yesterday conversation 1", exact: true });
  await anchor.press("Shift+Enter");
  await page.getByText("1 conversation selected", { exact: true }).waitFor();

  const firstPage = (url: URL) =>
    url.pathname.endsWith(`/${projectId}/conversations`) &&
    url.searchParams.get("pageIndex") === "1";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    firstPage,
    async (route) => {
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  const refreshing = page.waitForRequest((request) => firstPage(new URL(request.url())));
  const switchProject = page.getByRole("button", { name: "Switch project", exact: true });
  try {
    await page.getByRole("button", { name: "Refresh conversations" }).click();
    await refreshing;
    await switchProject.click();
    await page.getByText("No chat history yet").waitFor();
  } finally {
    release();
  }
  await switchProject.click();
  await today.waitFor();
  assert.equal(await today.getAttribute("aria-expanded"), "true");
  await page.getByText("0 conversations selected", { exact: true }).waitFor();
});

test("ConversationSidebar_ServerChange_CancelsTheOldRefreshAndLoadsTheOtherProfile", async (t) => {
  const { page, projectId, otherServerUrl } = await open(t, { withSecondServer: true });
  const firstPage = (url: URL) =>
    url.pathname === `/api/projects/${projectId}/conversations` &&
    url.searchParams.get("pageIndex") === "1";
  const oldPage = (url: URL) => url.origin === apiUrl && firstPage(url);
  const release = await holdRequests(page, oldPage, 1);
  const refreshing = page.waitForRequest((request) => oldPage(new URL(request.url())));
  const cancelled = page.waitForEvent("requestfailed", (request) =>
    oldPage(new URL(request.url())),
  );
  const loaded = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.origin === otherServerUrl && firstPage(url) && response.ok();
  });
  try {
    await page.getByRole("button", { name: "Refresh conversations" }).click();
    await refreshing;
    await page.getByRole("button", { name: "Switch Server" }).click();
    await loaded;
    await page.getByRole("button", { name: "Today", exact: true }).waitFor();
  } finally {
    release();
  }
  assert.equal((await cancelled).failure()?.errorText, "net::ERR_ABORTED");
});
