import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import type { Page } from "playwright";
import {
  type BrowserFixture,
  startBrowserFixture,
} from "../../packages/test-harness/src/browser-fixture";
import { startStandaloneHost } from "../../web/e2e/standalone-host";
import { openLiveRepository } from "./bare-repository-workspace/live-repository";

let fixture: BrowserFixture;
let host: Awaited<ReturnType<typeof startStandaloneHost>>;
const fixtureBuild = resolve(
  import.meta.dirname,
  "../../../../.scratch/bare-repository-components",
);

before(async () => {
  fixture = await startBrowserFixture({
    root: resolve(import.meta.dirname, "bare-repository-workspace"),
    outDir: fixtureBuild,
  });
  const { writeThemeDefaults } = await import(
    new URL("../../desktop/scripts/build-extension-sdk.mjs", import.meta.url).href
  );
  await writeThemeDefaults(fixtureBuild);
  host = await startStandaloneHost();
});

after(async () => {
  await fixture?.close();
  await host?.close();
});

async function chooseDestination(page: Page, destination: string) {
  await page.getByRole("combobox", { name: "Destination" }).click();
  await page.getByRole("option", { name: destination, exact: true }).click();
}

test("CloneDialog_DefaultDestination_SubmitsProjectSubdirectory", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(fixture.origin);
  assert.equal(
    await page.getByRole("combobox", { name: "Destination" }).textContent(),
    "Project subdirectory",
  );
  await page.getByLabel("Repository URL").fill(" https://example.com/source.git ");
  await page.getByLabel("Directory name").fill("checkout");
  await page.getByRole("button", { name: "Clone", exact: true }).click();
  assert.deepEqual(JSON.parse((await page.getByLabel("Submitted event").textContent())!), {
    url: "https://example.com/source.git",
    name: "checkout",
    intoRoot: false,
  });
  assert.deepEqual(errors, []);
});

test("CloneDialog_ProjectRoot_HidesAndOmitsDirectoryName", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(fixture.origin);
  await page.getByLabel("Repository URL").fill("https://example.com/source.git");
  await page.getByLabel("Directory name").fill("custom-name");
  await chooseDestination(page, "Project root");
  assert.equal(await page.getByLabel("Directory name").count(), 0);
  await page.getByRole("button", { name: "Clone", exact: true }).click();
  assert.deepEqual(JSON.parse((await page.getByLabel("Submitted event").textContent())!), {
    url: "https://example.com/source.git",
    intoRoot: true,
  });
  assert.deepEqual(errors, []);
});

test("CloneDialog_ReturnToSubdirectory_PreservesDirectoryName", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(fixture.origin);
  await page.getByLabel("Repository URL").fill("https://example.com/source.git");
  await page.getByLabel("Directory name").fill("checkout");
  await chooseDestination(page, "Project root");
  await chooseDestination(page, "Project subdirectory");
  assert.equal(await page.getByLabel("Directory name").inputValue(), "checkout");
  await page.getByRole("button", { name: "Clone", exact: true }).click();
  assert.deepEqual(JSON.parse((await page.getByLabel("Submitted event").textContent())!), {
    url: "https://example.com/source.git",
    name: "checkout",
    intoRoot: false,
  });
  assert.deepEqual(errors, []);
});

test("CloneDialog_CancelRootClone_AbortsSubmittedOperation", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(fixture.origin);
  await page.getByLabel("Repository URL").fill("https://example.com/source.git");
  await chooseDestination(page, "Project root");
  await page.getByRole("button", { name: "Clone", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(JSON.parse((await page.getByLabel("Submitted event").textContent())!), {
    closed: true,
    aborted: true,
  });
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.deepEqual(errors, []);
});

test("FeatureDialog_RootRepository_SelectsRepositoryAndPreviewsFlatPath", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(`${fixture.origin}/?view=root-feature`);
  assert.equal(await page.getByRole("checkbox", { name: "project main" }).isChecked(), true);
  await page.getByLabel("Feature name").fill("search");
  const branch = await page.locator(".preview code").first().textContent();
  assert.equal(await page.locator(".preview code").last().textContent(), `.worktrees/${branch}`);
  await page.getByRole("button", { name: "Create worktrees" }).click();
  assert.deepEqual(JSON.parse((await page.getByLabel("Submitted event").textContent())!), {
    name: "search",
    repositories: ["project"],
  });
  assert.deepEqual(errors, []);
});

test("FeatureDialog_SubdirectoryRepository_RequiresSelectionAndPreviewsRepositoryPath", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(`${fixture.origin}/?view=multi-feature`);
  assert.equal(await page.getByRole("checkbox", { name: "project main" }).isChecked(), false);
  await page.getByLabel("Feature name").fill("search");
  assert.equal(await page.getByRole("button", { name: "Create worktrees" }).isDisabled(), true);
  const branch = await page.locator(".preview code").first().textContent();
  assert.equal(
    await page.locator(".preview code").last().textContent(),
    `.worktrees/${branch}/<repo>`,
  );
  await page.getByRole("checkbox", { name: "project main" }).check();
  await page.getByRole("button", { name: "Create worktrees" }).click();
  assert.deepEqual(JSON.parse((await page.getByLabel("Submitted event").textContent())!), {
    name: "search",
    repositories: ["project"],
  });
  assert.deepEqual(errors, []);
});

async function openRepository(t: TestContext, view: string) {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.route("**/__agw/theme-defaults.css", (route) =>
    route.fulfill({ path: resolve(fixtureBuild, "theme-defaults.css") }),
  );
  const repository = await openLiveRepository(page, host, fixture.origin, view);
  t.after(repository.close);
  return { page, errors, ...repository };
}

async function openNarrowSidebarWithLongBranch(t: TestContext) {
  const repository = await openRepository(t, "sidebar");
  const branch = "feature/a-long-branch-name-that-does-not-fit-in-a-narrow-sidebar";
  repository.git("branch", branch);
  await repository.page.setViewportSize({ width: 280, height: 600 });
  await repository.page.reload();
  return { ...repository, branch, row: repository.page.locator(`[data-branch="${branch}"]`) };
}

async function assertMenuInsideViewport(page: Page) {
  await page.getByRole("menuitem", { name: "Copy branch name" }).click({ trial: true });
  const bounds = await page.getByRole("menu").evaluate((menu) => {
    const rect = menu.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      hiddenWidth: menu.scrollWidth - menu.clientWidth,
    };
  });
  assert.ok(bounds.left >= 0 && bounds.right <= bounds.viewportWidth, JSON.stringify(bounds));
  assert.ok(bounds.top >= 0 && bounds.bottom <= bounds.viewportHeight, JSON.stringify(bounds));
  assert.equal(bounds.hiddenWidth, 0);
}

test(
  "History_ReshownTab_KeepsReferenceAndCommitUntilExplicitlyOpened",
  { timeout: 20_000 },
  async (t) => {
    const { page, errors, newer, beforeRequest } = await openRepository(t, "history");
    const picker = page.getByRole("button", { name: "History reference" });
    await picker.click();
    await page.getByRole("option", { name: /^B\b/ }).click();
    const selected = page
      .getByTestId("history-commit")
      .and(page.locator(`[data-commit-id="${newer}"]`));
    await selected.click();
    const opened = Promise.withResolvers<void>();
    beforeRequest(({ method, input }) => {
      if (method === "workspace.openMainView" && input.id === "file") opened.resolve();
    });
    await page.getByRole("button", { name: "Open file", exact: true }).click();
    await opened.promise;

    await page.evaluate(() => window.openRepositoryView());
    assert.equal(await picker.textContent(), "B");
    assert.equal(await selected.getAttribute("aria-pressed"), "true");
    assert.equal(
      await page.getByRole("button", { name: "Open file", exact: true }).isVisible(),
      true,
    );

    await page.evaluate(() => window.openRepositoryView({ ref: "A" }));
    await picker.getByText("A", { exact: true }).waitFor();
    await selected.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  },
);

test("Compare_ReshownTab_KeepsSwappedRefsAndSelection", async (t) => {
  const { page, errors, older, newer } = await openRepository(t, "compare");
  await page.getByRole("button", { name: "Swap references" }).click();
  const selected = page
    .getByTestId("compare-commit")
    .and(page.locator(`[data-side="left"][data-commit-id="${newer}"]`));
  await selected.click();

  await page.evaluate(() => window.openRepositoryView());
  assert.equal(await page.getByRole("button", { name: "Left reference" }).textContent(), "B");
  assert.equal(await page.getByRole("button", { name: "Right reference" }).textContent(), "A");
  assert.equal(await selected.getAttribute("aria-pressed"), "true");

  await page.evaluate(() => window.openRepositoryView({ left: "A", right: "B" }));
  await page
    .getByRole("button", { name: "Left reference" })
    .getByText("A", { exact: true })
    .waitFor();
  await selected.waitFor({ state: "detached" });

  await page.evaluate((commit) => window.openRepositoryView({ left: "B", right: commit }), older);
  await selected.click();
  const cherryPick = page.getByRole("button", { name: /^Cherry-pick 1 to/ });
  assert.equal(await cherryPick.isDisabled(), true);
  await page.locator('[aria-label="Select a local branch as the target."]').hover();
  const tooltip = page.getByRole("tooltip");
  await tooltip.waitFor({ state: "attached" });
  assert.equal(await tooltip.textContent(), "Select a local branch as the target.");
  assert.deepEqual(errors, []);
});

test("History_NewBranchFromCommit_SelectsTheBranchInTheSidebar", async (t) => {
  const { page, errors, git } = await openRepository(t, "history");
  const sidebarUrl = new URL(page.url());
  sidebarUrl.searchParams.set("view", "sidebar");
  await page.evaluate((url) => {
    const sidebar = document.createElement("iframe");
    sidebar.title = "Repository sidebar";
    sidebar.src = url;
    document.body.append(sidebar);
  }, sidebarUrl.href);
  const sidebar = page.frameLocator('iframe[title="Repository sidebar"]');
  await sidebar.locator('[data-branch="main"][aria-current="true"]').waitFor({ state: "attached" });

  await page.getByTestId("history-commit").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "New branch from this commit…" }).click();
  await page.getByLabel("Name", { exact: true }).fill("from-history");
  await page.getByRole("button", { name: "Create branch", exact: true }).click();

  await sidebar
    .locator('[data-branch="from-history"][aria-current="true"]')
    .waitFor({ state: "attached" });
  assert.equal(git("rev-parse", "from-history"), git("rev-parse", "A"));
  assert.deepEqual(errors, []);
});

test("History_MoreCommitsToLoad_ShowsNoStatusTextAndKeepsTheListBorder", async (t) => {
  const { page, errors, git } = await openRepository(t, "history");
  git("switch", "A");
  for (let index = 0; index < 200; index += 1)
    git("commit", "--allow-empty", "-m", `Filler ${index}`);
  git("switch", "main");
  await page.reload();
  await page.getByTestId("history-commit").first().waitFor();

  const status = page.locator(".history-list-end");
  assert.equal(await status.textContent(), "");
  assert.equal((await status.boundingBox())!.height, 0);
  assert.deepEqual(
    await page
      .locator(".history-commit-list")
      .evaluate((list) => [
        getComputedStyle(list).borderBottomStyle,
        getComputedStyle(list).borderBottomWidth,
      ]),
    ["solid", "1px"],
  );
  assert.deepEqual(errors, []);
});

test("DebugTemporary_HistoryLayout", async (t) => {
  const { page } = await openRepository(t, "history");
  await page.setViewportSize({ width: 1230, height: 740 });
  await page.getByTestId("history-commit").first().waitFor();
  console.log(
    JSON.stringify(
      await page.evaluate(() => {
        const list = document.querySelector(".history-commit-list")!;
        const head = document.querySelector(".history-list-head")!;
        const main = document.querySelector(".history-toolbar-main")!;
        const picker = main.querySelector(".ui-ref-picker")!;
        const count = main.querySelector(".history-count")!;
        const probe = count.cloneNode(true) as HTMLElement;
        probe.style.cssText = "position:absolute;white-space:nowrap;visibility:hidden";
        document.body.append(probe);
        const rules = [...document.styleSheets].flatMap((sheet) =>
          [...sheet.cssRules].map((rule) => rule.cssText).filter((text) => text.includes("history-commit-list")),
        );
        return {
          listBorder: getComputedStyle(list).borderBottom,
          headBorder: getComputedStyle(head).borderBottom,
          rootBorderToken: getComputedStyle(document.documentElement).getPropertyValue("--border"),
          listBorderToken: getComputedStyle(list).getPropertyValue("--border"),
          rules,
          mainWidth: main.getBoundingClientRect().width,
          pickerWidth: picker.getBoundingClientRect().width,
          pickerCssWidth: getComputedStyle(picker).width,
          pickerFlex: getComputedStyle(picker).flex,
          countWidth: count.getBoundingClientRect().width,
          countHeight: count.getBoundingClientRect().height,
          countWhiteSpace: getComputedStyle(count).whiteSpace,
          countFlex: getComputedStyle(count).flex,
          countMaxContent: probe.getBoundingClientRect().width,
        };
      }),
    ),
  );
});

test("Sidebar_FileOpenedDuringPoll_OpensTheSelectedFile", { timeout: 20_000 }, async (t) => {
  const { page, projectId, beforeRequest, errors } = await openRepository(t, "sidebar");
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const file = page.getByRole("treeitem", { name: "README.md" });
  await file.waitFor();
  const started = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const poll = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<unknown>();
  t.after(() => read.resolve());
  let reading = false;
  beforeRequest(({ method, input }) => {
    if (method === "repositories.tree" && input.path === "" && !reading) {
      reading = true;
      started.resolve();
      return read.promise;
    }
    if (reading && method === "repositories.get") poll.resolve();
    if (method === "workspace.openFile") opened.resolve(input.uri);
  });

  await file.click();
  await started.promise;
  await poll.promise;
  read.resolve();

  assert.equal(await opened.promise, `agw-cloud://local/${projectId}/workspace/project/README.md`);
  assert.deepEqual(errors, []);
});

test("MergeDialog_LocalSource_SubmitsTargetSourceModeAndMessage", async (t) => {
  const { page, errors, rpcRequests, projectId, git } = await openRepository(t, "merge");
  await page.getByLabel("Message", { exact: true }).fill("Merge B into A after review");
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(rpcRequests.at(-1), {
    method: "repositories.merge",
    input: {
      projectId,
      repository: "project",
      target: "A",
      source: "B",
      fastForward: "never",
      message: "Merge B into A after review",
    },
  });
  assert.equal(git("log", "-1", "--format=%s", "A"), "Merge B into A after review");
  assert.deepEqual(errors, []);
});

test("Sidebar_FeatureWithoutCommitsAhead_DisablesMergeIntoDefaultBranch", async (t) => {
  const { page, errors } = await openRepository(t, "sidebar-feature");
  await page.locator('[data-branch="261130-feature"]').click({ button: "right" });
  const merge = page.getByRole("menuitem", { name: "Merge into main…" });
  assert.equal(await merge.isDisabled(), true);
  assert.equal(await merge.getAttribute("title"), "No commits ahead of main.");
  assert.deepEqual(errors, []);
});

test("Sidebar_ContextMenuInNarrowView_StaysInsideTheView", async (t) => {
  const { page, errors, row } = await openNarrowSidebarWithLongBranch(t);
  const box = (await row.boundingBox())!;
  await row.click({ button: "right", position: { x: 140 - box.x, y: box.height / 2 } });
  await assertMenuInsideViewport(page);
  assert.deepEqual(errors, []);
});

test("Sidebar_BranchActionsInNarrowView_StaysInsideTheView", async (t) => {
  const { page, errors, branch } = await openNarrowSidebarWithLongBranch(t);
  await page.getByRole("button", { name: `Actions for ${branch}` }).click();
  await assertMenuInsideViewport(page);
  assert.deepEqual(errors, []);
});

test("UpdateRemoteDialog_FetchesWithProxyThenFastForwards", async (t) => {
  const { page, errors, rpcRequests, projectId, proxyUrl, requests, git, newer } =
    await openRepository(t, "update-fast-forward");
  await page.getByRole("button", { name: "Update", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method !== "repositories.branches"),
    [
      {
        method: "repositories.fetch",
        input: { projectId, repository: "project", proxyUrl },
      },
      {
        method: "repositories.compare",
        input: { projectId, repository: "project", left: "A", right: "origin/A" },
      },
      {
        method: "repositories.merge",
        input: {
          projectId,
          repository: "project",
          target: "A",
          source: "origin/A",
          fastForward: "only",
        },
      },
    ],
  );
  assert.ok(requests.length > 0);
  assert.equal(git("rev-parse", "A"), newer);
  assert.deepEqual(errors, []);
});

test("UpdateRemoteDialog_DivergedBranches_SubmitsChosenRebaseAfterFetch", async (t) => {
  const { page, errors, rpcRequests, projectId, proxyUrl, newer, git } = await openRepository(
    t,
    "update-rebase",
  );
  await page.getByText(/2 incoming commits/).waitFor();
  assert.equal(await page.getByRole("radio", { name: /Fast-forward only/ }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Update", exact: true }).isDisabled(), true);
  await page.getByRole("radio", { name: "Rebase", exact: true }).click();
  await page.getByRole("button", { name: "Update", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method !== "repositories.branches"),
    [
      {
        method: "repositories.fetch",
        input: { projectId, repository: "project", proxyUrl },
      },
      {
        method: "repositories.compare",
        input: { projectId, repository: "project", left: "A", right: "origin/A" },
      },
      {
        method: "repositories.rebase",
        input: { projectId, repository: "project", target: "A", upstream: "origin/A" },
      },
    ],
  );
  assert.equal(git("rev-parse", "A^"), newer);
  assert.equal(git("show", "A:local.txt"), "Local");
  assert.deepEqual(errors, []);
});

test("CherryPickDialog_OrderedCommits_PreservesApplicationOrderDespiteAuthorDates", async (t) => {
  const { page, errors, rpcRequests, projectId, older, newer, git } = await openRepository(
    t,
    "cherry-pick",
  );
  await page.getByRole("button", { name: "Cherry-pick 2" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(rpcRequests.slice(-1), [
    {
      method: "repositories.cherry-pick",
      input: {
        projectId,
        repository: "project",
        target: "A",
        commits: [older, newer],
      },
    },
  ]);
  assert.equal(git("log", "-2", "--format=%s", "A"), "Newer commit\nOlder commit");
  assert.deepEqual(errors, []);
});

test("NewBranchDialog_SelectedStartPoint_SubmitsNameAndRef", async (t) => {
  const { page, errors, rpcRequests, projectId, git, newer } = await openRepository(
    t,
    "create-branch",
  );
  await page.getByRole("button", { name: "Start point" }).click();
  const picker = page.locator(".ui-ref-picker-content");
  const dialog = page.locator(".ui-dialog-sm");
  assert.ok(
    Number(await picker.evaluate((element) => getComputedStyle(element).zIndex)) >
      Number(await dialog.evaluate((element) => getComputedStyle(element).zIndex)),
  );
  await page.getByRole("option", { name: /^B\b/ }).click();
  await page.getByLabel("Name", { exact: true }).fill("C");
  await page.getByRole("button", { name: "Create branch" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(rpcRequests.slice(-1), [
    {
      method: "repositories.create-branch",
      input: { projectId, repository: "project", name: "C", startPoint: "B" },
    },
  ]);
  assert.equal(git("rev-parse", "C"), newer);
  assert.deepEqual(errors, []);
});

test("MergeDialog_TargetOutsideProject_DisablesSubmission", async (t) => {
  const { page, errors } = await openRepository(t, "external-target");
  await page.getByText("Branch A is checked out outside the Project.").waitFor();
  await page.getByLabel("Merge preview").waitFor();
  assert.equal(await page.getByRole("button", { name: "Merge", exact: true }).isDisabled(), true);
  assert.deepEqual(errors, []);
});

test("NewBranchDialog_OpenedFromCommit_KeepsCommitAsStartPoint", async (t) => {
  const { page, errors, rpcRequests, projectId, git, newer } = await openRepository(
    t,
    "create-from-commit",
  );
  const startPoint = page.getByRole("button", { name: "Start point" });
  await startPoint.waitFor();
  assert.equal(await startPoint.isDisabled(), true);
  assert.equal(await startPoint.textContent(), `Commit ${newer.slice(0, 7)}`);
  await page.getByLabel("Name", { exact: true }).fill("from-commit");
  await page.getByRole("button", { name: "Create branch" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(rpcRequests.slice(-1), [
    {
      method: "repositories.create-branch",
      input: {
        projectId,
        repository: "project",
        name: "from-commit",
        startPoint: newer,
      },
    },
  ]);
  assert.equal(git("rev-parse", "from-commit"), newer);
  assert.deepEqual(errors, []);
});

test("ProjectWorkspace_Sync_FetchesWithSavedProxyThenFastForwards", async (t) => {
  const { page, errors, rpcRequests, projectId, proxyUrl, requests, git, newer } =
    await openRepository(t, "sync");
  const sync = page.getByRole("button", { name: "Sync", exact: true });
  await sync.waitFor();
  rpcRequests.length = 0;
  requests.length = 0;

  await sync.click();
  await page.getByText("project synced with origin/main.").waitFor();

  assert.deepEqual(
    rpcRequests.filter(({ method }) =>
      ["repositories.fetch", "repositories.merge"].includes(method),
    ),
    [
      { method: "repositories.fetch", input: { projectId, repository: "project", proxyUrl } },
      {
        method: "repositories.merge",
        input: {
          projectId,
          repository: "project",
          target: "main",
          source: "origin/main",
          fastForward: "only",
        },
      },
    ],
  );
  assert.ok(requests.length > 0);
  assert.equal(git("rev-parse", "main"), newer);
  assert.deepEqual(errors, []);
});

test(
  "ProjectWorkspace_SyncWithDivergedMain_BroadcastsTheSuccessfulFetch",
  { timeout: 20_000 },
  async (t) => {
    const { page, errors, projectId, older, newer, git } = await openRepository(t, "sync-diverged");
    const sync = page.getByRole("button", { name: "Sync", exact: true });
    await sync.waitFor();
    assert.equal(git("rev-parse", "origin/main"), older);
    const before = git("rev-parse", "main");
    const notified = Promise.withResolvers<unknown>();
    await page.exposeFunction("onRepositoryRefsChanged", (data: unknown) => notified.resolve(data));
    await page.evaluate((id) => {
      const channel = new BroadcastChannel(`bare-repository:local:${id}`);
      channel.onmessage = (event) => {
        void window.onRepositoryRefsChanged(event.data);
        channel.close();
      };
    }, projectId);

    await sync.click();
    await page.getByText(/diverged/i).waitFor();

    assert.deepEqual(await notified.promise, { type: "refs-changed", repository: "project" });
    assert.equal(git("rev-parse", "origin/main"), newer);
    assert.equal(git("rev-parse", "main"), before);
    assert.deepEqual(errors, []);
  },
);
