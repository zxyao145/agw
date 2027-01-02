import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, resolve } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import {
  type BrowserFixture,
  startBrowserFixture,
} from "../../packages/test-harness/src/browser-fixture";
import { readApiResult, startStandaloneHost } from "../../web/e2e/standalone-host";
import { DETACHED_FEATURE, openLiveRepository } from "./bare-repository-workspace/live-repository";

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

test("FeatureDialog_CheckedRepository_CentresTheCheckMark", async (t) => {
  const { page, errors } = await fixture.newPage();
  t.after(() => page.close());
  await page.goto(`${fixture.origin}/?view=multi-feature`);
  const checkbox = page.getByRole("checkbox", { name: "project main" });
  await checkbox.check();
  const layout = await checkbox.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const mark = element.querySelector("svg")!.getBoundingClientRect();
    return {
      size: [box.width, box.height],
      offset: [
        mark.left + mark.width / 2 - (box.left + box.width / 2),
        mark.top + mark.height / 2 - (box.top + box.height / 2),
      ],
      label: getComputedStyle(
        element.closest(".ui-checkbox-option")!.querySelector(":scope > span")!,
      ).fontSize,
    };
  });
  assert.deepEqual(layout.size, [16, 16]);
  assert.ok(
    layout.offset.every((value) => Math.abs(value) <= 0.5),
    JSON.stringify(layout),
  );
  assert.equal(layout.label, "14px");
  assert.deepEqual(errors, []);
});

async function openRepository(t: TestContext, view: string) {
  const { page, errors } = await fixture.newPage();
  t.after(async () => {
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
  });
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

test("History_SearchBlameAndTags_UsesSelectedCommit", async (t) => {
  const { page, errors, git, newer } = await openRepository(t, "history");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  await page.getByRole("button", { name: "Search history" }).click();
  await page.getByRole("textbox", { name: "Author" }).fill("Agw Tests");
  await page.getByRole("textbox", { name: "Commit message" }).fill("newer");
  await page.getByRole("textbox", { name: "File path" }).fill("newer.txt");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByText("1 matching commit").waitFor();
  const row = page.locator(`[data-commit-id="${newer}"]`);
  await row.click();
  await page.getByRole("button", { name: "Blame", exact: true }).click();
  await page.locator(".git-blame").filter({ hasText: "Newer" }).waitFor();
  await page.getByRole("button", { name: "Done" }).click();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Create tag…" }).click();
  await page.getByLabel("Name", { exact: true }).fill("test-tag");
  await page.getByRole("button", { name: "Create tag", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("rev-parse", "refs/tags/test-tag"), newer);
  assert.deepEqual(errors, []);
});

test("History_InteractiveRebaseAndRevert_ChangesOnlyTargetBranch", async (t) => {
  const { page, errors, git, older } = await openRepository(t, "history");
  const base = git("rev-parse", "main");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  await page.locator(`[data-commit-id="${older}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Interactive rebase from here…" }).click();
  await page.getByRole("combobox", { name: "Action for Newer commit" }).click();
  await page.getByRole("option", { name: "squash" }).click();
  await page.getByRole("button", { name: "Start rebase" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("rev-parse", "B^"), base);
  const tip = git("rev-parse", "B");
  await page.locator(`[data-commit-id="${tip}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Revert…" }).click();
  await page.getByRole("button", { name: "Revert", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("rev-parse", "B^"), tip);
  assert.equal(git("diff", "main", "B"), "");
  assert.equal(git("rev-parse", "main"), base);
  assert.deepEqual(errors, []);
});

test("Sidebar_StageLinesInLargeFile_TransfersTheDiffAndStagesOnlyTheSelection", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "openapi.json");
  const original = await readFile(
    resolve(import.meta.dirname, "../../packages/api/openapi.json"),
    "utf8",
  );
  await writeFile(path, original);
  git("add", "openapi.json");
  await writeFile(path, "first change\n" + original + "\nlast change\n");
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "openapi.json (Modified)" }).click();
  const stage = page.getByRole("button", { name: "Stage hunk" });
  await stage.nth(1).waitFor();
  await stage.first().click();
  await stage.nth(1).waitFor({ state: "detached" });
  assert.equal(git("show", ":openapi.json"), "first change\n" + original.trimEnd());
  assert.equal(await readFile(path, "utf8"), "first change\n" + original + "\nlast change\n");
  assert.deepEqual(errors, []);
});

test("Sidebar_InlineStagedSelection_UnstagesOnlySelectedLinesAndKeepsWorkingChanges", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  await writeFile(path, "Base\nfirst\nsecond\nthird\n");
  git("add", "README.md");
  await writeFile(path, "Base\nfirst\nsecond\nthird\nworking only\n");
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).first().click();
  await page.getByRole("button", { name: "Unstage hunk" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Discard hunk" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Stage hunk", exact: true }).count(), 0);
  await page.locator(".editor.modified .line-numbers").getByText("3", { exact: true }).click();
  await page.getByRole("button", { name: "Unstage selected lines" }).click();
  await page
    .locator(".editor.modified .view-line")
    .filter({ hasText: "second" })
    .waitFor({ state: "detached" });
  assert.equal(git("show", ":README.md"), "Base\nfirst\nthird");
  assert.equal(await readFile(path, "utf8"), "Base\nfirst\nsecond\nthird\nworking only\n");
  assert.deepEqual(errors, []);
});

test("Sidebar_InlineReftableWorktree_PreviewsOnlyTheSelectedFile", async (t) => {
  const help = spawnSync("git", ["refs", "migrate", "-h"], { encoding: "utf8" });
  if (!(help.stdout + help.stderr).includes("--no-reflog"))
    return t.skip("Git does not support migrating repositories with reflogs.");
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const directory = ".worktrees/topic/project";
  const checkout = resolve(workspace, directory);
  git("refs", "migrate", "--ref-format=reftable");
  git("worktree", "add", checkout, "A");
  await writeFile(resolve(checkout, "README.md"), "Base\nfirst\nsecond\n");
  await page.reload();
  await page.getByRole("region", { name: "Worktrees" }).locator('[data-branch="A"]').click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).click();
  await page.locator(".editor.modified .line-numbers").getByText("2", { exact: true }).click();
  const requests: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/files/repositories") && request.method() === "GET")
      requests.push(url);
  });
  const staged = page.waitForResponse((response) =>
    response.url().endsWith("/repositories/stage-lines"),
  );
  await page.getByRole("button", { name: "Stage selected lines" }).click();
  assert.equal((await staged).status(), 200);
  assert.deepEqual(
    requests.map((url) => url.pathname),
    ["/api/files/repositories/file-line-diff"],
  );
  assert.equal(requests[0]!.searchParams.get("path"), `${directory}/README.md`);
  assert.equal(git("-C", checkout, "show", ":README.md"), "Base\nfirst");
  assert.equal(git("show", ":README.md"), "Base");
  assert.equal(await readFile(resolve(checkout, "README.md"), "utf8"), "Base\nfirst\nsecond\n");
  assert.deepEqual(errors, []);
});

test("Sidebar_InlineStagedNavigation_JumpsBetweenHunksAndUnstagesInPlace", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  const base = Array.from({ length: 320 }, (_, i) => `row ${i + 1}\n`).join("");
  await writeFile(path, base);
  git("add", "README.md");
  git("commit", "-m", "Baseline");
  const text = base
    .replace("row 10\n", "first\n")
    .replace("row 160\n", "middle\n")
    .replace("row 310\n", "last\n");
  await writeFile(path, text);
  git("add", "README.md");
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).click();
  const unstage = page.getByRole("button", { name: "Unstage hunk" });
  await unstage.first().waitFor();
  await page.getByRole("button", { name: "Show full file" }).click();
  await page.locator(".diff-hidden-lines").first().waitFor({ state: "detached" });
  const modified = page.locator(".editor.modified .view-line");
  const previous = page.getByRole("button", { name: "Previous hunk" });
  const next = page.getByRole("button", { name: "Next hunk" });
  await modified.filter({ hasText: "first" }).click();
  await next.click();
  await modified.filter({ hasText: "middle" }).waitFor();
  await next.click();
  await modified.filter({ hasText: "last" }).waitFor();
  await previous.click();
  await modified.filter({ hasText: "middle" }).waitFor();
  await unstage.click();
  await unstage.waitFor({ state: "detached" });
  assert.equal(git("show", ":README.md"), text.replace("middle\n", "row 160\n").trimEnd());
  assert.equal(await readFile(path, "utf8"), text);
  await page.getByRole("button", { name: "Show changes only" }).waitFor();
  await next.click();
  await modified.filter({ hasText: "last" }).waitFor();
  assert.deepEqual(errors, []);
});

test("Sidebar_InlineFullFile_StagesWithoutReloadingOrLosingScroll", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  const original = Array.from({ length: 200 }, (_, i) => `row ${i + 1}\n`).join("");
  await writeFile(path, original);
  git("add", "README.md");
  const modified = original.replace("row 5\n", "earlier\n").replace("row 195\n", "later\n");
  await writeFile(path, modified);
  let reads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/files/diff") reads++;
  });
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).last().click();
  const hidden = page.locator(".diff-hidden-lines");
  await hidden.first().waitFor({ state: "attached" });
  const full = page.getByRole("button", { name: "Show full file" });
  await full.click();
  await hidden.first().waitFor({ state: "detached" });
  const editor = page.locator('[data-code-view="diff"] .editor.modified');
  const sameEditor = await editor.elementHandle();
  await editor.locator(".view-line").filter({ hasText: "earlier" }).click();
  await page.getByRole("button", { name: "Next hunk" }).click();
  const lastLine = editor.locator(".view-line").filter({ hasText: "later" });
  await lastLine.waitFor();
  await page.locator(".editor.original .line-numbers").getByText("200", { exact: true }).waitFor();
  const before = await lastLine.boundingBox();
  await page.getByRole("button", { name: "Stage hunk", exact: true }).click();
  await page.locator(".editor.original .view-line").filter({ hasText: "later" }).waitFor();
  await page.getByRole("button", { name: "Stage hunk" }).waitFor({ state: "detached" });
  assert.equal(await sameEditor!.evaluate((node) => node.isConnected), true);
  assert.equal(await hidden.count(), 0);
  assert.equal((await lastLine.boundingBox())?.y, before?.y);
  assert.equal(reads, 1);
  assert.equal(git("show", ":README.md"), original.replace("row 195\n", "later\n").trimEnd());
  await page.getByRole("button", { name: "Previous hunk" }).click();
  await editor.locator(".view-line").filter({ hasText: "earlier" }).waitFor();
  await page.getByRole("button", { name: "Show changes only" }).click();
  await hidden.first().waitFor({ state: "attached" });
  await full.waitFor();
  assert.deepEqual(errors, []);
});

test("Sidebar_InlineSelection_StagesOneReplacementThenDiscardsTheOther", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  await writeFile(path, "before\nold A\nold B\nafter\n");
  git("add", "README.md");
  await writeFile(path, "before\nnew A\nnew B\nafter\n");
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).last().click();
  const hunk = page.getByRole("button", { name: "Stage hunk" });
  await hunk.waitFor();
  const bounds = await hunk.boundingBox();
  const left = await page.locator('[data-diff-side="original"]').boundingBox();
  assert.ok(bounds && left && Math.abs(left.x + left.width - bounds.x - bounds.width) < 14);
  await page.locator(".editor.modified .line-numbers").getByText("2", { exact: true }).click();
  const staged = page.waitForResponse((response) =>
    response.url().endsWith("/repositories/stage-lines"),
  );
  await page.getByRole("button", { name: "Stage selected lines" }).click();
  assert.equal((await staged).status(), 200);
  assert.equal(git("show", ":README.md"), "before\nnew A\nold B\nafter");
  await page.getByRole("button", { name: "Discard hunk" }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await page.getByText("No changes detected").waitFor();
  assert.equal(await readFile(path, "utf8"), "before\nnew A\nold B\nafter\n");
  assert.deepEqual(errors, []);
});

test("Sidebar_InlineSelection_StagesTwoDeletedLinesFromOriginal", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  await writeFile(path, "before\none\ntwo\nthree\nafter\n");
  git("add", "README.md");
  await writeFile(path, "before\nafter\n");
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).last().click();
  const stage = page.getByRole("button", { name: "Stage hunk" });
  await stage.waitFor();
  await page.locator(".editor.original .line-numbers").getByText("2", { exact: true }).click();
  await page.keyboard.press("Shift+ArrowDown");
  const staged = page.waitForResponse((response) =>
    response.url().endsWith("/repositories/stage-lines"),
  );
  await page.getByRole("button", { name: "Stage selected lines" }).click();
  assert.equal((await staged).status(), 200);
  await page.locator(".editor.original .view-line").filter({ hasText: "three" }).waitFor();
  assert.equal(git("show", ":README.md"), "before\nthree\nafter");
  assert.equal(await readFile(path, "utf8"), "before\nafter\n");
  assert.deepEqual(errors, []);
});

test("Sidebar_StageLargeHunk_TransfersAllSelectedLineNumbers", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  const added = "new line\n".repeat(16000);
  await writeFile(path, "Base\n" + added);
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).click();
  await page.getByRole("button", { name: "Stage hunk" }).click();
  await page.getByText("No changes detected").waitFor();
  assert.equal(git("show", ":README.md"), "Base\n" + added.trimEnd());
  assert.equal(git("diff", "--name-only"), "");
  assert.deepEqual(errors, []);
});

test("Sidebar_StageLinesAndDiscard_KeepsIndexAndOtherHunks", async (t) => {
  const { page, errors, git, workspace } = await openRepository(t, "sidebar-inline");
  const path = resolve(workspace, "project", "README.md");
  const original = "Base\n" + "context\n".repeat(12);
  await writeFile(path, original);
  git("add", "README.md");
  await writeFile(path, "start\n" + original + "end\n");
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md (Modified)" }).last().click();
  const stage = page.getByRole("button", { name: "Stage hunk" });
  await stage.nth(1).waitFor();
  await stage.first().click();
  await stage.nth(1).waitFor({ state: "detached" });
  assert.equal(git("show", ":README.md"), ("start\n" + original).trim());
  assert.match(await readFile(path, "utf8"), /end\n$/);
  await page.getByRole("button", { name: "Discard changes to README.md" }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await readFile(path, "utf8"), "start\n" + original);
  assert.deepEqual(errors, []);
});

test("History_DropAndReset_ConfirmsAndUpdatesCheckedOutBranch", async (t) => {
  const { page, errors, git, older } = await openRepository(t, "history");
  const base = git("rev-parse", "main");
  git("switch", "B");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  await page.locator(`[data-commit-id="${older}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Drop commit…" }).click();
  await page.getByRole("button", { name: "Drop commit", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("rev-parse", "B^"), base);
  assert.equal(git("diff", "--name-only", "main", "B"), "newer.txt");
  await page.locator(`[data-commit-id="${git("rev-parse", "B")}"]`).waitFor();
  await page.locator(`[data-commit-id="${base}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reset to this commit…" }).click();
  await page.getByRole("radio", { name: /^Soft\b/ }).click();
  await page.getByRole("button", { name: "Reset (soft)" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("rev-parse", "B"), base);
  assert.equal(git("diff", "--cached", "--name-only"), "newer.txt");
  assert.deepEqual(errors, []);
});

test("Sidebar_RemotesAndUpstream_RenamesBranchAndSelectsPushDestination", async (t) => {
  const { page, errors, git, older } = await openRepository(t, "sidebar");
  await page.locator('[data-branch="A"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename branch…" }).click();
  await page.getByLabel("New name").fill("topic");
  await page.getByRole("button", { name: "Rename branch", exact: true }).click();
  await page.locator('[data-branch="topic"]').waitFor();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Remotes…" }).click();
  await page.getByLabel("Name", { exact: true }).fill("team");
  await page.getByLabel("Repository URL").fill("https://example.com/team.git");
  await page.getByRole("button", { name: "Add remote", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("remote"), "origin\nteam");
  git("update-ref", "refs/remotes/team/other", older);
  await page.locator('[data-branch="team/other"]').waitFor();
  await page.locator('[data-branch="topic"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Set upstream…" }).click();
  await page.getByRole("button", { name: "Upstream", exact: true }).click();
  await page.getByRole("option", { name: /other/ }).click();
  await page.getByRole("button", { name: "Set upstream", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(git("rev-parse", "--abbrev-ref", "topic@{u}"), "team/other");
  await page.locator('[data-branch="topic"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Push…" }).click();
  assert.equal(await page.getByRole("combobox", { name: "Remote" }).textContent(), "team");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByText('Push "topic" to "team/other"?').waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(errors, []);
});

test("History_BranchRebased_ReloadsCommitsAndKeepsSelection", { timeout: 20_000 }, async (t) => {
  const { page, errors, git, older, newer, rpcRequests } = await openRepository(t, "history");
  const picker = page.getByRole("button", { name: "History reference" });
  await picker.click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  await page.locator(`[data-commit-id="${newer}"]`).waitFor();
  const base = page.locator(`[data-commit-id="${git("rev-parse", "A")}"]`);
  await base.click();
  rpcRequests.length = 0;

  git("rebase", "--onto", "A", older, "B");
  const head = git("rev-parse", "B");
  await page.locator(`[data-commit-id="${head}"]`).waitFor();
  assert.equal(await page.locator(`[data-commit-id="${newer}"]`).count(), 0);
  assert.equal(await base.getAttribute("aria-pressed"), "true");
  assert.equal(await picker.textContent(), "B");
  assert.equal(rpcRequests.filter(({ method }) => method === "repositories.log").length, 1);
  assert.deepEqual(errors, []);
});

test("History_BranchRenamedDuringReload_KeepsCommitsForRetry", { timeout: 20_000 }, async (t) => {
  const { page, errors, git, newer, beforeRequest } = await openRepository(t, "history");
  const commits = page.getByTestId("history-commit");
  await commits.first().waitFor();
  beforeRequest(({ method }) => {
    if (method !== "repositories.log") return;
    beforeRequest(undefined);
    git("branch", "-m", "A", "renamed");
  });
  git("branch", "-f", "A", "B");
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  assert.equal(await commits.first().getAttribute("data-commit-id"), git("rev-parse", "main"));

  beforeRequest(({ method }) => {
    if (method !== "repositories.log") return;
    beforeRequest(undefined);
    git("branch", "-m", "renamed", "A");
  });
  await retry.click();
  await page.locator(`[data-commit-id="${newer}"]`).waitFor();
  assert.equal(await retry.count(), 0);
  assert.deepEqual(errors, []);
});

test("History_Fetch_ReusesReturnedBranchPage", async (t) => {
  const { page, errors, rpcRequests, git, proxyUrl, disconnect } = await openRepository(
    t,
    "history",
  );
  git("config", "http.proxy", proxyUrl);
  await page.getByTestId("history-commit").first().waitFor();
  // 暂停文件通知，单独检查 Fetch 和视图广播。Isolate Fetch and its broadcast from file notifications.
  disconnect();
  await page.getByText("Reconnecting. History may be out of date.").waitFor();
  const fetch = page.getByRole("button", { name: "Fetch", exact: true });
  rpcRequests.length = 0;
  await fetch.click();
  await page.locator('button[aria-label="Fetch"]:enabled').waitFor();
  assert.ok(rpcRequests.some(({ method }) => method === "repositories.fetch"));
  assert.ok(rpcRequests.some(({ method, input }) => method === "repositories.log" && input.fresh));
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method === "repositories.branches"),
    [],
  );
  assert.deepEqual(errors, []);
});

test("History_FailedFetch_ReloadsAfterReconnect", { timeout: 20_000 }, async (t) => {
  const { page, git, beforeRequest, rpcRequests, disconnect } = await openRepository(t, "history");
  git("remote", "set-url", "origin", "http://127.0.0.1:1/");
  await page.reload();
  await page.getByTestId("history-commit").first().waitFor();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reloaded = Promise.withResolvers<void>();
  beforeRequest(({ method }) => {
    if (method === "repositories.branches") reloaded.resolve();
    if (method !== "repositories.fetch") return;
    started.resolve();
    return resume.promise;
  });
  await page.getByRole("button", { name: "Fetch", exact: true }).click();
  await started.promise;
  rpcRequests.length = 0;
  try {
    disconnect();
    const offline = page.getByText("Reconnecting. History may be out of date.");
    await offline.waitFor();
    await offline.waitFor({ state: "hidden" });
    assert.equal(
      rpcRequests.some(({ method }) => method === "repositories.branches"),
      false,
    );
  } finally {
    resume.resolve();
  }
  await page.getByText(/git fetch failed/i).waitFor();
  await reloaded.promise;
});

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

test("Compare_Toolbar_KeepsActionsClearOfReferencePickers", async (t) => {
  const { page, errors } = await openRepository(t, "compare");
  await page.getByTestId("compare-commit").first().waitFor();
  for (const width of [1070, 640, 480, 340]) {
    await page.setViewportSize({ width, height: 640 });
    const left = (await page.getByRole("button", { name: "Left reference" }).boundingBox())!;
    const right = (await page.getByRole("button", { name: "Right reference" }).boundingBox())!;
    const label = (await page.getByText("Hide equivalent").boundingBox())!;
    const checkbox = (await page.getByRole("checkbox").boundingBox())!;
    const refresh = (await page.getByRole("button", { name: "Refresh comparison" }).boundingBox())!;
    assert.equal(left.y, right.y);
    assert.ok(Math.abs(left.width - right.width) < 1);
    assert.ok(right.x + right.width <= checkbox.x || right.y + right.height <= checkbox.y);
    assert.ok(label.height <= right.height);
    assert.ok(refresh.x + refresh.width <= width);
  }
  assert.deepEqual(errors, []);
});

test("Compare_ResizePanels_AdaptsColumnsAndRemembersTheSplit", async (t) => {
  const { page, errors } = await openRepository(t, "compare");
  await page.setViewportSize({ width: 1080, height: 640 });
  const commit = page.getByTestId("compare-commit").first();
  await commit.waitFor();
  const left = page.getByRole("region", { name: "Only in A" });
  const right = page.getByRole("region", { name: "Only in B" });
  const separator = page.getByRole("separator", { name: "Resize panels" });
  assert.ok(await separator.isVisible());
  const width = async () => (await right.boundingBox())!.width;
  const initial = await width();
  assert.ok(Math.abs(initial - (await left.boundingBox())!.width) < 1);
  await dragSeparator(page, "Resize panels", 280);
  const resized = await width();
  assert.ok(resized < initial - 200);
  assert.ok(await left.getByText("Date", { exact: true }).isVisible());
  assert.ok(await commit.locator(".compare-date").isHidden());
  assert.ok(await commit.locator(".compare-message").isVisible());
  assert.ok(await commit.evaluate((row) => row.scrollWidth <= row.clientWidth));
  await page.reload();
  await commit.waitFor();
  assert.ok(Math.abs((await width()) - resized) < 1);
  await separator.press("ArrowLeft");
  assert.ok((await width()) > resized);
  await separator.dblclick();
  assert.ok(Math.abs((await width()) - initial) < 1);
  await page.reload();
  await commit.waitFor();
  assert.ok(Math.abs((await width()) - initial) < 1);
  assert.deepEqual(errors, []);
});

test("Compare_Separator_ShowsWidthAndLimitsWhileDragging", async (t) => {
  const { page, errors } = await openRepository(t, "compare");
  await page.getByTestId("compare-commit").first().waitFor();
  const separator = page.getByRole("separator", { name: "Resize panels" });
  const box = (await separator.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height - 12;
  const grip = () => separator.evaluate((el) => getComputedStyle(el, "::after").height);
  assert.equal(await grip(), "24px");
  await page.mouse.move(x, y);
  assert.equal(await grip(), "32px");
  await page.mouse.down();
  await page.mouse.move(x + 40, y);
  const hint = separator.locator(".ui-resize-hint");
  const width = (await page.getByRole("region", { name: "Only in A" }).boundingBox())!.width;
  await hint.filter({ hasText: `${Math.round(width)}px` }).waitFor();
  assert.equal(await grip(), "36px");
  const activeColor = await hint.evaluate((el) => getComputedStyle(el).borderColor);
  const viewport = page.viewportSize()!;
  for (const [target, limit] of [
    [-20, "Min"],
    [viewport.width + 20, "Max"],
  ] as const) {
    await page.mouse.move(target, y);
    await hint.filter({ hasText: limit }).waitFor();
    assert.notEqual(await hint.evaluate((el) => getComputedStyle(el).borderColor), activeColor);
    const bounds = (await hint.boundingBox())!;
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height);
  }
  await page.mouse.up();
  await hint.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
});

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
  // 测试页没有主题样式表，按宿主主题的方式提供 `--border`。
  // The test page has no theme stylesheet, so it provides `--border` the way the host theme does.
  await page.evaluate(() => document.documentElement.style.setProperty("--border", "rgb(1, 2, 3)"));
  assert.equal(
    await page
      .locator(".history-commit-list")
      .evaluate((list) => getComputedStyle(list).borderBottom),
    "1px solid rgb(1, 2, 3)",
  );
  assert.deepEqual(errors, []);
});

test("History_LongBranchNames_ShowOnHoverAndWrapInCommitDetails", async (t) => {
  const { page, errors, git } = await openRepository(t, "history");
  const branch = "feature/extension-history-with-a-long-branch-name-that-wraps-in-narrow-views";
  git("branch", branch, "A");
  git("branch", "feature/second-long-branch-name", "A");
  await page.reload();

  const row = page.getByTestId("history-commit").first();
  const label = row.getByText(branch, { exact: true });
  assert.ok(await label.evaluate((name) => name.scrollWidth > name.clientWidth));
  await label.hover();
  const tooltip = page.getByRole("tooltip");
  await tooltip.waitFor({ state: "attached" });
  assert.equal(await tooltip.textContent(), branch);

  await row.click();
  const refs = page.locator(".history-detail-refs");
  await refs.getByText(branch, { exact: true }).waitFor();
  assert.equal(await refs.locator(".ui-ref-chip").count(), 4);
  for (const width of [1200, 340]) {
    await page.setViewportSize({ width, height: 720 });
    assert.ok(
      await refs.evaluate((element) =>
        [element, ...element.querySelectorAll(".ui-ref-chip > span:last-child")].every(
          (name) => name.scrollWidth <= name.clientWidth,
        ),
      ),
    );
  }
  assert.deepEqual(errors, []);
});

test("History_CommitDetails_ShowsIdentityBeforeMessageAndKeepsCopyAndParents", async (t) => {
  const { page, errors, git, beforeRequest, newer } = await openRepository(t, "history");
  const root = git("rev-parse", "A");
  const author = `Author${"LongName".repeat(14)}`;
  const message = "Commit subject\n\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8";
  git("switch", "A");
  git("commit", "--allow-empty", `--author=${author} <author@agw.local>`, "-m", message);
  const longCommit = git("rev-parse", "HEAD");
  git("tag", "long-message", longCommit);
  git("merge", "--no-ff", "-m", "Merge topic", "B");
  const merge = git("rev-parse", "HEAD");
  git("switch", "main");
  await page.reload();

  const selectCommit = (id: string) => page.locator(`[data-commit-id="${id}"]`).click();
  await selectCommit(longCommit);
  const details = page.getByRole("region", { name: "Commit details" });
  const header = details.locator(".history-detail-header");
  const paragraph = header.locator(".history-detail-message");
  const showMore = header.getByRole("button", { name: "Show more" });
  const collapse = header.getByRole("button", { name: "Collapse commit details" });
  const expand = header.getByRole("button", { name: "Expand commit details" });
  await showMore.waitFor();
  const identity = header.locator(".history-detail-identity");
  assert.equal(
    await collapse.evaluate((button) => button.matches(".history-detail-identity > :first-child")),
    true,
  );
  const hash = header.locator(".history-full-hash code");
  assert.equal(await hash.textContent(), longCommit);
  assert.equal(await paragraph.textContent(), "Commit subject\n\nLine 3\nLine 4\nLine 5\nLine 6");
  assert.equal(await header.getByText("Commit subject", { exact: false }).count(), 1);
  assert.equal(await identity.getByText("Author", { exact: true }).count(), 1);
  assert.equal(await identity.getByText(author, { exact: true }).count(), 1);
  assert.equal(await identity.getByText("Committer", { exact: true }).count(), 1);
  assert.equal(await identity.getByText("Agw Tests", { exact: true }).count(), 1);
  assert.equal(await header.getByText("long-message", { exact: true }).count(), 1);
  assert.equal(await showMore.getAttribute("aria-controls"), await paragraph.getAttribute("id"));
  assert.equal(await showMore.getAttribute("aria-expanded"), "false");

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const copyHash = header.getByRole("button", { name: "Copy commit hash" });
  await copyHash.press("Enter");
  await page.waitForFunction(
    async (id) => (await navigator.clipboard.readText()) === id,
    longCommit,
  );
  await page.locator(`[data-commit-id="${longCommit}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy message" }).click();
  await page.waitForFunction(
    async (value) => (await navigator.clipboard.readText()) === value,
    message,
  );
  await showMore.press("Enter");
  assert.equal(await paragraph.textContent(), message);
  const showLess = header.getByRole("button", { name: "Show less" });
  assert.equal(await showLess.getAttribute("aria-expanded"), "true");
  await showLess.press("Enter");
  assert.equal(await showMore.getAttribute("aria-expanded"), "false");

  await page.addStyleTag({ url: "/__agw/theme-defaults.css" });
  assert.equal(
    await copyHash.evaluate((button) => getComputedStyle(button).borderColor),
    "rgba(0, 0, 0, 0)",
  );
  assert.equal(await header.evaluate((element) => getComputedStyle(element).padding), "0px");
  const messageColors = [];
  for (const [width, dark] of [
    [1100, false],
    [340, true],
  ] as const) {
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate(
      (enabled) => document.documentElement.classList.toggle("dark", enabled),
      dark,
    );
    await showMore.press("Space");
    assert.equal(await showLess.evaluate((button) => getComputedStyle(button).outlineWidth), "2px");
    await showLess.press("Space");
    messageColors.push(await paragraph.evaluate((element) => getComputedStyle(element).color));
    assert.equal(
      await header.evaluate((element, narrow) => {
        const authors = element.querySelector(".history-detail-authors")!;
        const hash = element.querySelector(".history-full-hash")!;
        const message = element.querySelector(".history-detail-message")!;
        const authorsRect = authors.getBoundingClientRect();
        const hashRect = hash.getBoundingClientRect();
        return (
          Boolean(authors.compareDocumentPosition(hash) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Boolean(hash.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          (narrow ? authorsRect.bottom <= hashRect.top : authorsRect.top === hashRect.top) &&
          Math.max(authorsRect.bottom, hashRect.bottom) <= message.getBoundingClientRect().top &&
          element.scrollWidth === element.clientWidth
        );
      }, width === 340),
      true,
    );

    await collapse.scrollIntoViewIfNeeded();
    const avatar = identity.locator(".ui-avatar").first();
    const authorLabel = identity.getByText("Author", { exact: true });
    const expandedAvatar = await avatar.boundingBox();
    const expandedLabel = await authorLabel.boundingBox();
    await collapse.press("Space");
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    assert.deepEqual(await avatar.boundingBox(), expandedAvatar);
    assert.deepEqual(await authorLabel.boundingBox(), expandedLabel);
    assert.equal(await paragraph.isVisible(), false);
    assert.equal(await identity.getByText("Committer", { exact: true }).isVisible(), false);
    assert.equal(await header.getByText("long-message", { exact: true }).isVisible(), false);
    assert.equal(await details.getByRole("tab", { name: "Changes" }).isVisible(), true);
    assert.equal(
      await header.evaluate((element) => {
        const author = element.querySelector(".history-detail-authors > div")!;
        const hash = element.querySelector(".history-full-hash")!;
        const authorRect = author.getBoundingClientRect();
        const hashRect = hash.getBoundingClientRect();
        const authorCenter = authorRect.top + authorRect.height / 2;
        const hashCenter = hashRect.top + hashRect.height / 2;
        return (
          Math.abs(authorCenter - hashCenter) < 1 &&
          author.scrollWidth === author.clientWidth &&
          hash.scrollWidth === hash.clientWidth &&
          element.scrollWidth === element.clientWidth
        );
      }),
      true,
    );
    await expand.press("Space");
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await avatar.boundingBox(), expandedAvatar);
    assert.deepEqual(await authorLabel.boundingBox(), expandedLabel);
    assert.equal(await paragraph.isVisible(), true);
  }
  assert.notEqual(messageColors[0], messageColors[1]);
  await showMore.press("Enter");

  const pending = Promise.withResolvers<void>();
  beforeRequest(({ method, input }) => {
    if (method === "repositories.commit" && input.commit === merge) return pending.promise;
  });
  try {
    await collapse.click();
    await selectCommit(merge);
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    assert.equal(await hash.textContent(), merge);
    await header.getByRole("button", { name: "Copy commit hash" }).press("Enter");
    await page.waitForFunction(async (id) => (await navigator.clipboard.readText()) === id, merge);
    await expand.press("Enter");
    assert.equal(await paragraph.textContent(), "Merge topic");
    assert.equal(await header.locator(".history-parents").count(), 0);
    assert.equal(await details.getByText("Loading commit…").isVisible(), true);
  } finally {
    pending.resolve();
  }
  await header.getByRole("button", { name: newer.slice(0, 7) }).waitFor();
  assert.equal(await header.locator(".history-parents button").count(), 2);
  await collapse.click();
  assert.equal(await header.getByText("Parents", { exact: true }).isVisible(), false);
  await expand.press("Enter");
  await header.getByRole("button", { name: longCommit.slice(0, 7) }).click();
  await showMore.waitFor();
  assert.equal(await showMore.getAttribute("aria-expanded"), "false");
  await header.getByRole("button", { name: root.slice(0, 7) }).click();
  await details.getByTestId("history-file").waitFor();
  assert.equal(await header.locator(".history-parents").count(), 0);
  await details.getByRole("tab", { name: "File tree" }).click();
  await details.getByRole("button", { name: "README.md", exact: true }).waitFor();
  await page.locator(`[data-commit-id="${merge}"]`).click({ modifiers: ["ControlOrMeta"] });
  await page.getByRole("button", { name: "Copy hashes" }).waitFor();
  assert.deepEqual(errors, []);
});

/** 表头各列与第一行各单元格的左右边界。The left and right edges of the header columns and the first row's cells. */
async function historyColumns(page: Page) {
  // 页面中执行的函数不能定义具名函数：tsx 会插入页面中不存在的 `__name`。
  // Functions evaluated in the page cannot define named functions: tsx inserts `__name`, which the page lacks.
  return page.evaluate(() => {
    const list = document.querySelector<HTMLElement>(".history-commit-virtual-list")!;
    const row = document.querySelector('[data-testid="history-commit"]')!;
    const code = row.querySelector(".history-commit-hash code")!;
    return {
      head: [...document.querySelectorAll(".history-list-head > .history-column")].map(
        (element) => element.getBoundingClientRect().toJSON() as DOMRect,
      ),
      row: [...row.children].map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
      graph: row.querySelector(".commit-graph")!.getBoundingClientRect().width,
      hashTruncated: code.scrollWidth > code.clientWidth,
      gutter: list.offsetWidth - list.clientWidth,
    };
  });
}

function assertColumnsAligned(columns: Awaited<ReturnType<typeof historyColumns>>) {
  assert.equal(columns.head.length, 5);
  columns.head.forEach((head, index) => {
    const cell = columns.row[index]!;
    assert.ok(
      Math.abs(head.left - cell.left) <= 0.5 && Math.abs(head.right - cell.right) <= 0.5,
      `column ${index}: ${JSON.stringify({ head, cell })}`,
    );
  });
}

async function dragSeparator(page: Page, name: string, distance: number) {
  const separator = page.getByRole("separator", { name });
  const box = (await separator.boundingBox())!;
  const horizontal = (await separator.getAttribute("aria-orientation")) === "horizontal";
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(horizontal ? x : x + distance, horizontal ? y + distance : y, { steps: 5 });
  await page.mouse.up();
}

test("History_RowSeparators_ShowHeightAndLimitsWhileDragging", async (t) => {
  const { page, errors } = await openRepository(t, "history");
  await page.getByTestId("history-commit").first().click();
  await page.getByRole("tab", { name: "Changes" }).waitFor();
  const viewport = page.viewportSize()!;
  for (const [pane, separator] of [
    [
      page.locator(".history-detail-header"),
      page.getByRole("separator", { name: "Resize commit details" }),
    ],
    [page.locator(".history-commit-list"), page.locator(".history-main-split > [role=separator]")],
  ] as const) {
    const box = (await separator.boundingBox())!;
    const x = box.x + box.width - 12;
    const y = box.y + box.height / 2;
    const grip = () => separator.evaluate((el) => getComputedStyle(el, "::after").width);
    assert.equal(await grip(), "24px");
    await page.mouse.move(x, y);
    assert.equal(await grip(), "32px");
    const height = Math.round((await pane.boundingBox())!.height);
    await page.mouse.down();
    const hint = separator.locator(".ui-resize-hint");
    await page.mouse.move(x, y + 30);
    await hint.filter({ hasText: `${height + 30}px` }).waitFor();
    const activeColor = await hint.evaluate((el) => getComputedStyle(el).borderColor);
    for (const [target, limit] of [
      [-20, "Min"],
      [viewport.height + 20, "Max"],
    ] as const) {
      await page.mouse.move(x, target);
      await hint.filter({ hasText: limit }).waitFor();
      assert.notEqual(await hint.evaluate((el) => getComputedStyle(el).borderColor), activeColor);
      const bounds = (await hint.boundingBox())!;
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height);
    }
    await page.mouse.up();
    await hint.waitFor({ state: "detached" });
  }
  assert.deepEqual(errors, []);
});

test("History_CommitDetails_ResizeAboveTabsAndRestoreAutomaticHeight", async (t) => {
  const { page, errors, newer, older } = await openRepository(t, "history");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  const select = async (id: string) => {
    await page.locator(`[data-commit-id="${id}"]`).click();
    await page.getByRole("tab", { name: "Changes" }).waitFor();
  };
  await select(newer);
  const header = page.locator(".history-detail-header");
  const height = async () => (await header.boundingBox())!.height;
  const separator = page.getByRole("separator", { name: "Resize commit details" });
  const tabs = page.getByRole("tablist", { name: "Commit details" });
  const tabsHeight = (await tabs.boundingBox())!.height;
  const initial = await height();
  const tabsTop = (await tabs.boundingBox())!.y;
  await dragSeparator(page, "Resize commit details", 60);
  assert.equal(await height(), initial + 60);
  assert.equal((await tabs.boundingBox())!.y, tabsTop + 60);
  await separator.press("ArrowUp");
  assert.equal(await height(), initial + 52);

  await page.getByRole("button", { name: "Collapse commit details" }).click();
  assert.equal(await separator.isVisible(), false);
  assert.equal(await height(), tabsHeight);
  await page.getByRole("button", { name: "Expand commit details" }).click();
  assert.equal(await height(), initial + 52);
  await select(older);
  assert.equal(await height(), initial + 52);
  await page.getByRole("tab", { name: "File tree" }).click();
  await dragSeparator(page, "Resize commit details", -40);
  assert.equal(await height(), initial + 12);
  await page.reload();
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  await select(newer);
  assert.equal(await height(), initial + 12);
  await dragSeparator(page, "Resize commit details", 600);
  const pane = (await page.locator(".history-detail").boundingBox())!;
  assert.ok((await tabs.boundingBox())!.y <= pane.y + pane.height - 99);
  await dragSeparator(page, "Resize commit details", -600);
  assert.equal(await height(), tabsHeight);
  const toggle = page.getByRole("button", { name: "Collapse commit details" });
  const button = (await toggle.boundingBox())!;
  assert.ok(button.y + button.height <= (await tabs.boundingBox())!.y);
  await separator.dblclick();
  assert.equal(await height(), initial);
  assert.deepEqual(errors, []);
});

test(
  "History_ColumnBoundaries_ResizeColumnsKeepRowsAlignedAndPersist",
  { timeout: 30_000 },
  async (t) => {
    const { page, errors, git } = await openRepository(t, "history");
    git("switch", "A");
    for (let index = 0; index < 60; index += 1)
      git("commit", "--allow-empty", "-m", `Filler ${index}`);
    git("switch", "main");
    await page.reload();
    await page.getByTestId("history-commit").first().waitFor();
    assertColumnsAligned(await historyColumns(page));
    // 滚动条占用宽度时表头必须预留同样的宽度。With scrollbars that take width the header must reserve the same gutter.
    await page.addStyleTag({
      content: `
        .history-list-head, .history-commit-virtual-list { scrollbar-width: auto; scrollbar-color: auto }
        ::-webkit-scrollbar { width: 12px }
        ::-webkit-scrollbar-thumb { background: gray }
      `,
    });

    const initial = await historyColumns(page);
    assert.ok(initial.gutter > 0, `gutter ${initial.gutter}`);
    assertColumnsAligned(initial);
    assert.deepEqual(
      initial.head.slice(2).map((column) => column.width),
      [170, 152, 100],
    );
    assert.equal(initial.hashTruncated, false);

    await dragSeparator(page, "Resize Author column", -40);
    await dragSeparator(page, "Resize Graph column", 20);
    await dragSeparator(page, "Resize Commit column", -30);
    await page.getByRole("separator", { name: "Resize Date column" }).focus();
    await page.keyboard.press("ArrowLeft");
    const resized = await historyColumns(page);
    assertColumnsAligned(resized);
    assert.deepEqual(
      resized.head.map((column, index) => Math.round(column.width - initial.head[index]!.width)),
      [20, -98, 40, 8, 30],
    );
    assert.equal(resized.graph, resized.head[0]!.width);

    await page.getByRole("separator", { name: "Resize Author column" }).dblclick();
    assert.equal((await historyColumns(page)).head[2]!.width, 170);
    await dragSeparator(page, "Resize Author column", -2000);
    const widest = await historyColumns(page);
    assertColumnsAligned(widest);
    assert.ok(Math.abs(widest.head[1]!.width - 160) <= 1, JSON.stringify(widest.head[1]));

    // 重新加载后保留 Graph、Author、Date 与 Commit 的宽度。Reloading keeps the Graph, Author, Date and Commit widths.
    const fixed = (columns: Awaited<ReturnType<typeof historyColumns>>) =>
      [0, 2, 3, 4].map((index) => columns.head[index]!.width);
    await page.reload();
    await page.getByTestId("history-commit").first().waitFor();
    const reloaded = await historyColumns(page);
    assertColumnsAligned(reloaded);
    assert.deepEqual(fixed(reloaded), fixed(widest));
    assert.deepEqual(errors, []);
  },
);

test("History_DateColumn_ShowsCommitSecondsAndRemainsVisibleWhenScrolled", async (t) => {
  const { page, errors, git } = await openRepository(t, "history");
  git("switch", "A");
  for (let index = 0; index < 45; index += 1)
    git("commit", "--allow-empty", "--date=2024-01-02T03:04:05+08:00", "-m", `Date ${index}`);
  const id = git("rev-parse", "HEAD");
  const committedAt = git("show", "-s", "--format=%cI", id);
  const authoredAt = git("show", "-s", "--format=%aI", id);
  git("switch", "main");
  await page.evaluate(() =>
    localStorage.setItem(
      "bare-repository:history:columns",
      JSON.stringify({
        graph: 48,
        author: 190,
        date: 110,
        commit: 104,
      }),
    ),
  );
  await page.reload();

  const list = page.locator(".history-commit-list");
  const row = list.locator(`[data-commit-id="${id}"]`);
  const date = row.locator("time.history-date-column");
  await date.waitFor();
  const expected = await page.evaluate(
    (value) =>
      new Intl.DateTimeFormat("sv-SE", {
        dateStyle: "short",
        timeStyle: "medium",
        hourCycle: "h23",
      }).format(new Date(value)),
    committedAt,
  );
  assert.notEqual(Date.parse(authoredAt), Date.parse(committedAt));
  assert.equal(Date.parse((await date.getAttribute("datetime"))!), Date.parse(committedAt));
  assert.match(expected, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
  assert.equal(await date.textContent(), expected);

  const stored = await historyColumns(page);
  assertColumnsAligned(stored);
  assert.deepEqual(
    [0, 2, 3, 4].map((column) => stored.head[column]!.width),
    [48, 190, 144, 104],
  );
  const separator = page.getByRole("separator", { name: "Resize Date column" });
  await separator.press("ArrowRight");
  assert.equal(await separator.getAttribute("aria-valuenow"), "144");
  await separator.press("ArrowLeft");
  await separator.press("ArrowLeft");
  assert.equal(await separator.getAttribute("aria-valuenow"), "160");
  await separator.dblclick();
  assert.equal(await separator.getAttribute("aria-valuenow"), "152");

  await page.reload();
  await date.waitFor();
  assert.equal(await separator.getAttribute("aria-valuenow"), "152");
  await page.setViewportSize({ width: 340, height: 600 });
  const status = list.getByRole("status").filter({ hasText: "End of history" });
  await status.waitFor();
  const horizontal = await list.locator(".history-commit-columns").evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
    return element.scrollLeft;
  });
  assert.ok(horizontal > 0);
  assertColumnsAligned(await historyColumns(page));
  assert.equal(
    await status.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      return text.width > 0 && text.left >= 0 && text.right <= innerWidth;
    }),
    true,
  );
  assert.equal(
    await date.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return (
        element.scrollWidth === element.clientWidth && rect.left >= 0 && rect.right <= innerWidth
      );
    }),
    true,
  );
  const virtualList = list.locator(".history-commit-virtual-list");
  await virtualList.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const firstCommit = list.locator(`[data-commit-id="${git("rev-list", "--max-parents=0", "A")}"]`);
  await firstCommit.click();
  assert.equal(await firstCommit.getAttribute("aria-pressed"), "true");
  assert.deepEqual(errors, []);
});

test("History_Toolbar_StaysOneRowAndTheEmptyDetailIsAPlainHint", async (t) => {
  const { page, errors } = await openRepository(t, "history");
  await page.setViewportSize({ width: 1230, height: 740 });
  await page.getByTestId("history-commit").first().waitFor();
  const toolbar = await page.locator(".history-toolbar").evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    countHeight: element.querySelector(".history-count")!.getBoundingClientRect().height,
    centres: [".ui-ref-picker", ".history-count", 'button[aria-label="Fetch"]'].map((selector) => {
      const box = element.querySelector(selector)!.getBoundingClientRect();
      return (box.top + box.bottom) / 2;
    }),
  }));
  assert.ok(toolbar.height <= 41, JSON.stringify(toolbar));
  assert.ok(toolbar.countHeight <= 20, JSON.stringify(toolbar));
  assert.ok(
    toolbar.centres.every((centre) => Math.abs(centre - toolbar.centres[0]!) <= 1),
    JSON.stringify(toolbar),
  );
  assert.equal(
    await page
      .getByRole("heading", { name: "Select a commit to see its changes" })
      .evaluate((heading) => getComputedStyle(heading).fontWeight),
    "400",
  );
  assert.deepEqual(errors, []);
});

test("History_Toolbar_ShowsTheWholeCommitCountWhenTheRowHasRoom", async (t) => {
  const { page, errors } = await openRepository(t, "history");
  await page.setViewportSize({ width: 1230, height: 740 });
  await page.getByTestId("history-commit").first().waitFor();
  const count = await page.locator(".history-count").evaluate((element) => ({
    text: element.textContent,
    hiddenWidth: element.scrollWidth - element.clientWidth,
    pickerWidth: document.querySelector(".history-toolbar .ui-ref-picker")!.getBoundingClientRect()
      .width,
  }));
  assert.match(count.text ?? "", /^\d+ commits loaded$/u);
  assert.equal(count.hiddenWidth, 0, JSON.stringify(count));
  assert.equal(count.pickerWidth, 320, JSON.stringify(count));
  assert.deepEqual(errors, []);
});

test("Sidebar_ManyRemoteBranches_PagesAndSearchesInSidebarAndDialog", async (t) => {
  const { page, errors, rpcRequests } = await openRepository(t, "sidebar-pages");
  const rows = page.locator('[data-branch^="origin/topic/"]');
  const more = page.getByRole("button", { name: "Load more branches" });
  await more.waitFor();
  assert.equal(await rows.count(), 61);
  assert.equal(
    rpcRequests.some(({ method }) => method === "repositories.branches"),
    false,
  );
  await more.click();
  await page.locator('[data-branch="origin/topic/0124"]').waitFor();
  assert.equal(await rows.count(), 125);
  assert.equal(
    rpcRequests.find(({ method }) => method === "repositories.branches")?.input.skip,
    61,
  );
  const filter = page.getByRole("searchbox", { name: "Filter branches" });
  await filter.fill("TOPIC/1023");
  const last = page.locator('[data-branch="origin/topic/1023"]');
  await last.waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await more.count(), 0);

  await last.click({ button: "right" });
  await page.getByRole("menuitem", { name: "New branch", exact: true }).click();
  const start = page.getByRole("button", { name: "Start point" });
  await start.click();
  await page.getByRole("combobox", { name: "Filter start point references" }).fill("topic/0987");
  await page.getByRole("option", { name: /topic\/0987/u }).click();
  assert.match(await start.innerText(), /topic\/0987/u);
  await page.getByRole("button", { name: "Cancel" }).click();
  await filter.clear();
  await more.waitFor();
  assert.equal(await rows.count(), 61);
  assert.deepEqual(errors, []);
});

test("Sidebar_MixedBranchPages_LoadsLocalTargetsAndResolvesOffPageUpstream", async (t) => {
  const { page, errors, rpcRequests } = await openRepository(t, "sidebar-mixed-pages");
  await page.getByRole("button", { name: "Load more branches" }).waitFor();
  assert.equal(await page.locator('[data-branch^="local/"]').count(), 67);
  assert.equal(await page.locator('[data-branch^="origin/topic/"]').count(), 58);
  await page.locator('[data-branch="main"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Update from remote…" }).click();
  await page
    .getByRole("button", { name: "Remote", exact: true })
    .getByText("origin/topic/1023")
    .waitFor();
  assert.ok(
    rpcRequests.some(
      ({ method, input }) =>
        method === "repositories.branches" && input.exact && input.query === "origin/topic/1023",
    ),
  );
  assert.deepEqual(errors, []);
});

test("Sidebar_Header_PlacesRepositoryAndActionsInOneRowAboveInsetTabs", async (t) => {
  const { page, errors } = await openRepository(t, "sidebar");
  await page.locator('[data-branch="main"][aria-current="true"]').waitFor();
  const branches = page.locator(".sidebar-branch-groups");
  assert.equal(
    await branches.evaluate((element) => getComputedStyle(element).scrollbarWidth),
    "thin",
  );
  const [repository, fetch, refresh, add, more, tabs, filter] = await page.evaluate(() =>
    [
      'button[aria-label="Repository"]',
      'button[aria-label="Fetch"]',
      'button[aria-label="Refresh"]',
      'button[aria-label="New"]',
      'button[aria-label="More"]',
      '[role="tablist"][aria-label="Repository views"]',
      'input[aria-label="Filter branches"]',
    ].map(
      (selector) => document.querySelector(selector)!.getBoundingClientRect().toJSON() as DOMRect,
    ),
  );
  const layout = {
    repository: repository!,
    actions: [fetch!, refresh!, add!, more!],
    tabs: tabs!,
    filter: filter!,
  };
  const centre = (box: { top: number; bottom: number }) => (box.top + box.bottom) / 2;
  for (const action of layout.actions)
    assert.ok(Math.abs(centre(action) - centre(layout.repository)) <= 1, JSON.stringify(layout));
  assert.ok(fetch!.right <= refresh!.left && refresh!.right <= add!.left, JSON.stringify(layout));
  assert.ok(layout.tabs.top >= layout.repository.bottom + 4, JSON.stringify(layout));
  assert.deepEqual(
    [layout.tabs.left, layout.tabs.right],
    [layout.filter.left, layout.filter.right],
  );

  const row = page.locator('[data-branch="main"]');
  const highlight = () =>
    row.evaluate((element) => {
      const container = element.parentElement!;
      const trigger = container.querySelector(".branch-row-menu-trigger")!;
      return {
        background: getComputedStyle(container).backgroundColor,
        shadow: getComputedStyle(container).boxShadow,
        padding: getComputedStyle(container).paddingBlock,
        rowRight: element.getBoundingClientRect().right,
        triggerRight: trigger.getBoundingClientRect().right,
        containerRight: container.getBoundingClientRect().right,
        opacity: getComputedStyle(trigger).opacity,
      };
    });
  const before = await highlight();
  assert.equal(before.background, "rgb(246, 245, 250)");
  assert.equal(before.shadow, "none");
  assert.equal(before.padding, "2px");
  const other = page.locator('[data-branch="A"]').first();
  await other.hover();
  assert.equal(
    await other.evaluate((button) => getComputedStyle(button.parentElement!).backgroundColor),
    before.background,
  );
  assert.equal(before.opacity, "0");
  assert.ok(before.triggerRight <= before.containerRight, JSON.stringify(before));
  await row.hover();
  assert.equal((await highlight()).opacity, "1");

  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md" }).waitFor();
  assert.equal(await page.locator(".location .location-branch").textContent(), "main");
  assert.match((await page.locator(".location").textContent())!, /On disk/u);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Manage repositories", exact: true }).waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "Refresh", exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test("Sidebar_NarrowWorktreeRow_ShowsTheBranchNameBeforeItsLocation", async (t) => {
  const { page, errors } = await openRepository(t, "sidebar-feature");
  await page.setViewportSize({ width: 300, height: 600 });
  const row = page.locator('[data-branch="261130-feature"]');
  await row.waitFor();
  const [name, path] = await row.evaluate((element) =>
    [".branch-row-name", ".branch-row-path"].map((selector) => {
      const part = element.querySelector(selector)!;
      return { scroll: part.scrollWidth, client: part.clientWidth };
    }),
  );
  const parts = { name: name!, path: path! };
  assert.ok(parts.name.scroll <= parts.name.client, JSON.stringify(parts));
  assert.ok(parts.path.client > 0, JSON.stringify(parts));
  assert.deepEqual(errors, []);
});

test(
  "Sidebar_IdleAndReconnect_RefreshesOnlyAfterChangesOrReconnect",
  { timeout: 30_000 },
  async (t) => {
    const { page, workspace, git, rpcRequests, disconnect, errors } = await openRepository(
      t,
      "sidebar",
    );
    await page.locator('[data-branch="main"]').waitFor();
    const reads = () => rpcRequests.filter(({ method }) => method.startsWith("repositories."));
    // 跨过原来的刷新周期，检查空闲时的实际请求数。Observe idle traffic across a full refresh interval.
    await new Promise((resolve) => setTimeout(resolve, 5500));
    assert.deepEqual(
      reads().map(({ method }) => method),
      ["repositories.snapshot"],
    );
    git("branch", "created-outside");
    await page.locator('[data-branch="created-outside"]').waitFor();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    disconnect();
    const offline = page.getByText("Reconnecting.", { exact: false });
    await offline.waitFor();
    await writeFile(resolve(workspace, "project", "offline.txt"), "new\n");
    await offline.waitFor({ state: "detached" });
    await page.getByRole("treeitem", { name: "offline.txt (Untracked)" }).waitFor();
    assert.deepEqual(errors, []);
  },
);

test("History_SwitchDetailTabs_ReadsOnlyVisibleContent", async (t) => {
  const { page, newer, older, rpcRequests, errors } = await openRepository(t, "history");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  const reads = (action: string) =>
    rpcRequests.filter(({ method }) => method === `repositories.${action}`);
  await page.locator(`[data-commit-id="${newer}"]`).click();
  await page.getByRole("list", { name: "Diff for newer.txt" }).waitFor();
  assert.equal(reads("tree").length, 0);
  assert.equal(reads("blob").length, 0);

  await page.getByRole("tab", { name: "File tree" }).click();
  const tree = page.getByRole("tree", { name: "Files at this commit" });
  await tree.getByRole("button", { name: "newer.txt" }).waitFor();
  await page.locator(`[data-commit-id="${older}"]`).click();
  await page.locator(".history-full-hash code").filter({ hasText: older }).waitFor();
  await tree.getByRole("button", { name: "older.txt" }).waitFor();
  assert.deepEqual(
    reads("tree").map(({ input }) => input.ref),
    [newer, older],
  );
  assert.deepEqual(
    reads("commit-diff").map(({ input }) => input.commit),
    [newer],
  );

  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("list", { name: "Diff for older.txt" }).waitFor();
  assert.deepEqual(
    reads("commit-diff").map(({ input }) => input.commit),
    [newer, older],
  );
  assert.equal(reads("blob").length, 0);
  assert.deepEqual(errors, []);
});

test("History_SelectCommitAgain_ReusesDetailsAndDiff", { timeout: 25_000 }, async (t) => {
  const { page, newer, older, rpcRequests, errors } = await openRepository(t, "history");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  async function select(id: string, text: string) {
    await page.locator(`[data-commit-id="${id}"]`).click();
    await page.locator(".history-full-hash code").filter({ hasText: id }).waitFor();
    await page.locator(".diff-code").filter({ hasText: text }).first().waitFor();
  }
  await select(newer, "Newer");
  await select(older, "Older");
  const start = rpcRequests.length;
  await select(newer, "Newer");
  assert.deepEqual(
    rpcRequests.slice(start).filter(({ method }) => method.startsWith("repositories.")),
    [],
  );
  assert.deepEqual(errors, []);
});

test("History_CodeDiff_HighlightsBothVersionsAndTheCommittedFile", async (t) => {
  const { page, git, workspace, rpcRequests, errors } = await openRepository(t, "history");
  git("switch", "A");
  const path = resolve(workspace, "project", "value.ts");
  await writeFile(path, "const value = 1;\n");
  git("add", "value.ts");
  git("commit", "-m", "Add value");
  const before = git("rev-parse", "HEAD");
  await writeFile(path, "const value = 2;\n");
  git("commit", "-am", "Change value");
  const after = git("rev-parse", "HEAD");
  await page.reload();
  await page.locator(`[data-commit-id="${after}"]`).click();
  await page.locator(".diff-line-deletion .hljs-keyword").waitFor();
  await page.locator(".diff-line-addition .hljs-keyword").waitFor();
  assert.deepEqual(
    rpcRequests
      .filter(({ method }) => method === "repositories.blob")
      .map(({ input }) => input.ref),
    [before, after],
  );
  await page.getByRole("tab", { name: "File tree" }).click();
  await page.getByRole("button", { name: "value.ts", exact: true }).click();
  await page.locator(".file-line .hljs-keyword").waitFor();
  assert.deepEqual(errors, []);
});

test("History_MultipleCommits_SkipsHiddenCommitDetails", async (t) => {
  const { page, newer, older, rpcRequests, errors } = await openRepository(t, "history");
  await page.getByRole("button", { name: "History reference" }).click();
  await page.getByRole("option", { name: /^B\b/ }).click();
  await page.locator(`[data-commit-id="${newer}"]`).click();
  await page.getByRole("list", { name: "Diff for newer.txt" }).waitFor();
  const row = page.locator(`[data-commit-id="${older}"]`);
  await row.click({ modifiers: ["Shift"] });
  await page.getByText("2 commits selected").waitFor();
  assert.deepEqual(
    rpcRequests
      .filter(({ method }) => method === "repositories.commit")
      .map(({ input }) => input.commit),
    [newer],
  );
  await row.click();
  await page.getByRole("list", { name: "Diff for older.txt" }).waitFor();
  assert.deepEqual(errors, []);
});

test("Sidebar_FileOpenedFromSnapshot_DoesNotReadRootAgain", { timeout: 20_000 }, async (t) => {
  const { page, projectId, beforeRequest, rpcRequests, errors } = await openRepository(
    t,
    "sidebar",
  );
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const file = page.getByRole("treeitem", { name: "README.md" });
  await file.waitFor();
  const opened = Promise.withResolvers<unknown>();
  beforeRequest(({ method, input }) => {
    if (method === "workspace.openFile") opened.resolve(input.uri);
  });

  await file.click();
  assert.equal(await opened.promise, `agw-cloud://local/${projectId}/workspace/project/README.md`);
  assert.deepEqual(
    rpcRequests.filter((r) => r.method.startsWith("repositories.")).map((r) => r.method),
    ["repositories.snapshot"],
  );
  assert.deepEqual(errors, []);
});

test(
  "Sidebar_ChangesTree_PreservesFileActionsAndDirectoryStateAcrossUpdates",
  { timeout: 35_000 },
  async (t) => {
    const { page, workspace, projectId, git, beforeRequest, rpcRequests, errors } =
      await openRepository(t, "sidebar");
    const checkout = resolve(workspace, "project");
    await Promise.all(
      ["alpha/deep", "beta", "many"].map((path) =>
        mkdir(resolve(checkout, path), { recursive: true }),
      ),
    );
    const paths = [
      "alpha/deep/same.txt",
      "beta/same.txt",
      "z-root.txt",
      ...Array.from({ length: 100 }, (_, index) => `many/file${index}.txt`),
    ];
    await Promise.all(paths.map((path) => writeFile(resolve(checkout, path), `${path}\n`)));
    git("rm", "README.md");
    await page.reload();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    assert.equal(await page.getByRole("group", { name: "Changes view" }).count(), 0);

    const tree = page.getByRole("tree", { name: "Uncommitted changes" });
    const alpha = tree.getByRole("treeitem", { name: "alpha/deep (1 file)" });
    const file = tree.getByRole("treeitem", { name: "alpha/deep/same.txt (Untracked)" });
    const activePath = () =>
      tree.evaluate(
        (element) =>
          document.getElementById(element.getAttribute("aria-activedescendant")!)?.dataset.path,
      );
    const focusFirstUnstagedDirectory = async () => {
      await tree.press("Home");
      await tree.press("ArrowDown");
      await tree.press("ArrowDown");
      await tree.press("ArrowRight");
    };
    await alpha.waitFor();
    await focusFirstUnstagedDirectory();
    assert.equal(await activePath(), "alpha");
    await tree.press("ArrowRight");
    assert.equal(await activePath(), "alpha/deep/same.txt");
    await tree.press("ArrowLeft");
    await tree.press("ArrowLeft");
    assert.equal(await activePath(), "alpha");
    assert.equal(await alpha.getAttribute("aria-expanded"), "false");
    const beta = tree.getByRole("treeitem", { name: "beta (1 file)" });
    await beta.click();

    await tree.press("End");
    assert.equal(await activePath(), "z-root.txt");
    assert.ok(await tree.evaluate((element) => element.scrollTop > 0));
    await tree.evaluate((element) => {
      element.scrollTop = 0;
    });
    await alpha.waitFor();
    assert.equal(await activePath(), "z-root.txt");
    await tree.press("Home");
    await tree.press("ArrowRight");
    const deleted = tree.getByRole("treeitem", { name: "README.md (Deleted)" });
    assert.equal(await activePath(), "README.md");
    const openedDeletion = Promise.withResolvers<Record<string, unknown>>();
    beforeRequest(({ method, input }) => {
      if (method === "workspace.openFile") openedDeletion.resolve(input);
    });
    await tree.press("Enter");
    assert.deepEqual(await openedDeletion.promise, {
      uri: `agw-cloud://local/${projectId}/workspace/project/README.md`,
      options: { preview: true, diffScope: "staged" },
    });
    assert.equal(await deleted.getAttribute("aria-selected"), "true");
    assert.equal(
      rpcRequests.some(({ method, input }) => method === "repositories.tree" && input.path !== ""),
      false,
    );

    const opened = Promise.withResolvers<Record<string, unknown>>();
    const pinned = Promise.withResolvers<Record<string, unknown>>();
    beforeRequest(({ method, input }) => {
      if (method !== "workspace.openFile") return;
      if ((input.options as { preview: boolean }).preview) opened.resolve(input);
      else pinned.resolve(input);
    });
    await focusFirstUnstagedDirectory();
    await tree.press("ArrowRight");
    await tree.press("ArrowRight");
    await tree.press("Enter");
    const uri = `agw-cloud://local/${projectId}/workspace/project/alpha/deep/same.txt`;
    assert.equal((await opened.promise).uri, uri);
    await file.dblclick();
    assert.equal((await pinned.promise).uri, uri);
    assert.equal(await file.getAttribute("aria-selected"), "true");

    await page.getByRole("tab", { name: "Files", exact: true }).click();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    assert.equal(await file.getAttribute("aria-selected"), "true");
    const longName = `another-${"name".repeat(25)}.txt`;
    await writeFile(resolve(checkout, "beta", longName), "Another\n");
    const updated = tree.getByRole("treeitem", { name: "beta (2 files)" });
    await updated.waitFor();
    assert.equal(await updated.getAttribute("aria-expanded"), "false");
    const longFile = tree.getByRole("treeitem", { name: `beta/${longName} (Untracked)` });
    assert.equal(await longFile.count(), 0);
    await page.addStyleTag({ url: "/__agw/theme-defaults.css" });
    await page.setViewportSize({ width: 280, height: 600 });
    await updated.click();
    await longFile.waitFor();
    assert.equal(await longFile.getAttribute("title"), `beta/${longName}`);
    assert.equal(
      await longFile
        .locator(".name")
        .evaluate((element) => element.scrollWidth > element.clientWidth),
      true,
    );
    await tree.press("ArrowRight");
    assert.equal(await activePath(), `beta/${longName}`);
    const status = longFile.locator(".status");
    const lightColor = await status.evaluate((element) => getComputedStyle(element).color);
    assert.equal(
      await longFile.evaluate((element) => getComputedStyle(element).outlineWidth),
      "2px",
    );
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    assert.notEqual(
      await status.evaluate((element) => getComputedStyle(element).color),
      lightColor,
    );
    assert.equal(
      await longFile.evaluate((element) => getComputedStyle(element).outlineWidth),
      "2px",
    );
    assert.deepEqual(errors, []);
  },
);

test("Sidebar_ChangesTree_RecreatedPathCanBeOpenedByKeyboard", { timeout: 20_000 }, async (t) => {
  const { page, workspace, projectId, git, beforeRequest, errors } = await openRepository(
    t,
    "sidebar",
  );
  git("rm", "README.md");
  await writeFile(resolve(workspace, "project/README.md"), "Recreated\n");
  await page.reload();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const tree = page.getByRole("tree", { name: "Uncommitted changes" });
  const deleted = tree.getByRole("treeitem", { name: "README.md (Deleted)" });
  const recreated = tree.getByRole("treeitem", { name: "README.md (Untracked)" });
  await recreated.waitFor();
  await tree.press("Home");
  await tree.press("ArrowRight");
  assert.equal(await tree.getAttribute("aria-activedescendant"), await deleted.getAttribute("id"));
  const stagedDiff = Promise.withResolvers<Record<string, unknown>>();
  const unstagedDiff = Promise.withResolvers<Record<string, unknown>>();
  beforeRequest(({ method, input }) => {
    if (method !== "workspace.openFile") return;
    const options = input.options as { diffScope: string };
    if (options.diffScope === "staged") stagedDiff.resolve(input);
    else unstagedDiff.resolve(input);
  });
  const uri = `agw-cloud://local/${projectId}/workspace/project/README.md`;
  await tree.press("Enter");
  assert.deepEqual(await stagedDiff.promise, {
    uri,
    options: { preview: true, diffScope: "staged" },
  });
  await tree.press("ArrowDown");
  await tree.press("ArrowRight");
  assert.equal(
    await tree.getAttribute("aria-activedescendant"),
    await recreated.getAttribute("id"),
  );
  await tree.press("Enter");
  assert.deepEqual(await unstagedDiff.promise, {
    uri,
    options: { preview: true, diffScope: "unstaged" },
  });
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await recreated.waitFor();
  assert.equal(await recreated.getAttribute("aria-selected"), "true");
  assert.equal(
    await tree.getAttribute("aria-activedescendant"),
    await recreated.getAttribute("id"),
  );
  assert.deepEqual(errors, []);
});

test(
  "Sidebar_CommitMessage_CommitsTheStagedVersionWithTheShortcut",
  { timeout: 30_000 },
  async (t) => {
    const { page, workspace, git, beforeRequest, rpcRequests, errors } = await openRepository(
      t,
      "sidebar",
    );
    const directory = resolve(workspace, "project/src");
    await mkdir(directory);
    await writeFile(resolve(directory, "both.txt"), "Staged\n");
    git("add", "src/both.txt");
    await writeFile(resolve(directory, "both.txt"), "Unstaged\n");
    await page.reload();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();

    const tree = page.getByRole("tree", { name: "Uncommitted changes" });
    const stagedGroup = tree.getByRole("treeitem", { name: "Staged (1 file)", exact: true });
    const unstagedGroup = tree.getByRole("treeitem", { name: "Unstaged (1 file)", exact: true });
    const staged = tree.getByRole("treeitem", { name: "src/both.txt (Added)" });
    const unstaged = tree.getByRole("treeitem", { name: "src/both.txt (Modified)" });
    await staged.waitFor();
    await unstaged.waitFor();
    await stagedGroup.click();
    await staged.waitFor({ state: "detached" });
    assert.equal(await unstagedGroup.getAttribute("aria-expanded"), "true");

    const message = page.getByRole("textbox", { name: "Commit message", exact: true });
    const generate = page.getByRole("button", { name: "Generate commit message" });
    const commit = page.getByRole("button", { name: "Commit", exact: true });
    assert.equal(await commit.isDisabled(), true);

    const missingModel = Promise.withResolvers<void>();
    beforeRequest(({ method, input }) => {
      if (
        method === "ui.notify" &&
        input.message === "Choose a commit message model in Git settings."
      )
        missingModel.resolve();
    });
    await generate.click();
    await missingModel.promise;
    assert.ok(!rpcRequests.some(({ method }) => method === "repositories.generate-commit-message"));

    await message.fill("Wrapped text ".repeat(300));
    const size = await message.evaluate((element: HTMLTextAreaElement) => {
      const style = getComputedStyle(element);
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      return {
        visibleLines: (element.clientHeight - padding) / parseFloat(style.lineHeight),
        scrolls: element.scrollHeight > element.clientHeight,
        scrollbarWidth: style.scrollbarWidth,
      };
    });
    assert.deepEqual(size, { visibleLines: 10, scrolls: true, scrollbarWidth: "none" });
    await message.fill("Add staged version");
    const head = git("rev-parse", "HEAD");
    await message.press("Enter");
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(await message.inputValue(), "Add staged version\n");
    const multiline = "Add staged version\n\nKeep the original staged contents.";
    await message.fill(multiline);
    assert.equal(await commit.isEnabled(), true);
    await message.press("ControlOrMeta+Enter");
    await tree.getByRole("treeitem", { name: "Staged (0 files)", exact: true }).waitFor();
    assert.equal(await message.inputValue(), "");
    assert.equal(await generate.isDisabled(), true);
    assert.equal(git("log", "-1", "--format=%B"), multiline);
    assert.equal(git("show", "HEAD:src/both.txt"), "Staged");
    assert.match(git("diff", "--", "src/both.txt"), /\+Unstaged/u);
    assert.deepEqual(errors, []);
  },
);

test(
  "Sidebar_CommitRejectedAfterHide_KeepsDraftAndDoesNotRetry",
  { timeout: 30_000 },
  async (t) => {
    const { page, workspace, git, beforeRequest, rpcRequests } = await openRepository(t, "sidebar");
    const checkout = resolve(workspace, "project");
    const initial = git("rev-parse", "HEAD");
    await writeFile(resolve(checkout, "README.md"), "Staged change\n");
    git("add", "README.md");
    git("config", "core.hooksPath", ".git/hooks");
    await writeFile(
      resolve(checkout, ".git/hooks/pre-commit"),
      "#!/bin/sh\necho rejected >&2\nexit 1\n",
      {
        mode: 0o700,
      },
    );
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    const message = page.getByRole("textbox", { name: "Commit message", exact: true });
    await message.fill("Edit README");
    const failed = Promise.withResolvers<unknown>();
    beforeRequest(async ({ method, input }) => {
      if (method === "repositories.commit-changes")
        await page.evaluate(() => window.openRepositoryView());
      if (method === "ui.notify" && input.type === "error") failed.resolve(input.message);
    });
    await page.getByRole("button", { name: "Commit", exact: true }).click();
    assert.match(String(await failed.promise), /rejected/u);
    assert.equal(await message.inputValue(), "Edit README");
    assert.equal(git("rev-parse", "HEAD"), initial);
    assert.equal(
      rpcRequests.filter(({ method }) => method === "repositories.commit-changes").length,
      1,
    );
  },
);

test(
  "Sidebar_CommitOptions_AmendsAndSkipsHooksOnlyWhenSelected",
  { timeout: 30_000 },
  async (t) => {
    const { page, workspace, git, beforeRequest, errors } = await openRepository(t, "sidebar");
    const checkout = resolve(workspace, "project");
    const hooks = resolve(checkout, ".git/hooks");
    const hookLog = resolve(checkout, ".git/commit-hooks");
    await mkdir(hooks, { recursive: true });
    git("config", "core.hooksPath", ".git/hooks");
    for (const hook of ["pre-commit", "commit-msg"]) {
      await writeFile(
        resolve(hooks, hook),
        `#!/bin/sh\nprintf '%s\\n' '${hook}' >> .git/commit-hooks\n`,
        {
          mode: 0o700,
        },
      );
    }

    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    const message = page.getByRole("textbox", { name: "Commit message", exact: true });
    const options = page.getByRole("button", { name: "Commit options" });
    const staged = page.getByRole("treeitem", { name: "Staged (1 file)", exact: true });
    const file = resolve(checkout, "README.md");
    const initial = git("rev-parse", "HEAD");

    async function stage(content: string) {
      await writeFile(file, content);
      git("add", "README.md");
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await staged.waitFor();
    }

    async function commit(label: string, draft: string, successMessage: string) {
      await message.fill(draft);
      const done = Promise.withResolvers<void>();
      beforeRequest(({ method, input }) => {
        if (method === "ui.notify" && input.message === successMessage) done.resolve();
      });
      await options.click();
      const item = page.getByRole("menuitem", { name: label, exact: true });
      await item.click();
      await done.promise;
      assert.equal(await message.inputValue(), "");
    }

    await stage("First version\n");
    await commit("Commit", "Update README", "Changes committed.");
    assert.equal(git("rev-parse", "HEAD^"), initial);
    assert.equal(git("log", "-1", "--format=%B"), "Update README");

    await writeFile(file, "Unstaged version\n");
    await commit("Commit (Amend)", "Rename the README commit", "Commit amended.");
    assert.equal(git("rev-parse", "HEAD^"), initial);
    assert.equal(git("show", "HEAD:README.md"), "First version");
    assert.equal(git("log", "-1", "--format=%B"), "Rename the README commit");

    const amended = git("rev-parse", "HEAD");
    await stage("Second version\n");
    await commit("Commit (No Verify)", "Update README again", "Changes committed.");
    assert.equal(git("rev-parse", "HEAD^"), amended);
    assert.equal(git("log", "-1", "--format=%B"), "Update README again");

    await stage("Amended version\n");
    await writeFile(file, "Unstaged version\n");
    await commit("Commit (Amend, No Verify)", "", "Commit amended.");
    assert.equal(git("rev-parse", "HEAD^"), amended);
    assert.equal(git("log", "-1", "--format=%B"), "Update README again");
    assert.equal(git("show", "HEAD:README.md"), "Amended version");
    assert.match(git("diff", "--", "README.md"), /\+Unstaged version/u);
    assert.equal(
      await readFile(hookLog, "utf8"),
      "pre-commit\ncommit-msg\npre-commit\ncommit-msg\n",
    );
    assert.deepEqual(errors, []);
  },
);

test("GitSettings_DefaultInstructions_FillWideAndNarrowWindows", async (t) => {
  const { page, errors } = await openRepository(t, "settings");
  const instructions = page.getByRole("textbox", { name: "Commit message instructions" });
  await page.getByRole("combobox", { name: "Generate commit message model" }).waitFor();
  const prompt = await instructions.inputValue();
  assert.ok(prompt.includes("Return only the commit message as plain text."));
  assert.ok(prompt.includes("Markdown formatting, or code fences"));
  assert.doesNotMatch(prompt, /git commit|```/iu);

  await instructions.fill(prompt.repeat(5));
  for (const viewport of [
    { width: 1580, height: 886 },
    { width: 320, height: 600 },
  ]) {
    await page.setViewportSize(viewport);
    const layout = await instructions.evaluate((element) => ({
      width: element.clientWidth,
      height: element.clientHeight,
      scrolls: element.scrollHeight > element.clientHeight,
      fits:
        document.documentElement.scrollWidth <= innerWidth &&
        document.documentElement.scrollHeight <= innerHeight,
    }));
    assert.ok(layout.width >= viewport.width - 48);
    assert.ok(layout.height >= viewport.height - 300);
    assert.ok(layout.scrolls);
    assert.ok(layout.fits);
  }
  assert.deepEqual(errors, []);
});

test("GitSettings_CommitMessageSettings_RestoresLegacyModelAndPersistsInstructions", async (t) => {
  const { page, errors } = await openRepository(t, "settings");
  const { requestToken } = await readApiResult<{ requestToken: string }>(
    await page.request.get(`${host.origin}/api/auth/antiforgery`),
  );
  const headers = { "X-CSRF-TOKEN": requestToken };
  const { id: providerId } = await readApiResult<{ id: string }>(
    await page.request.post(`${host.origin}/api/providers`, {
      headers,
      data: {
        name: "Local Ollama",
        providerType: "OllamaNative",
        endpoint: "http://127.0.0.1:11434",
        authConfigs: [],
      },
    }),
  );
  const { id: modelId } = await readApiResult<{ id: string }>(
    await page.request.post(`${host.origin}/api/models`, {
      headers,
      data: { name: "qwen3:0.6b", maxContextWindowTokens: 8192, maxOutputTokens: 512 },
    }),
  );
  const { id: modelProviderId } = await readApiResult<{ id: string }>(
    await page.request.post(`${host.origin}/api/model-providers`, {
      headers,
      data: {
        providerId,
        modelId,
        inputPrice: 0,
        outputPrice: 0,
        cacheRead: 0,
        cacheWrite: 0,
        rpsLimit: 0,
      },
    }),
  );

  const storage = fileURLToPath(new URL(page.url()).searchParams.get("storageUri")!);
  await writeFile(resolve(storage, "commit-message-model-local.txt"), modelProviderId);
  await page.reload();
  const model = page.getByRole("combobox", { name: "Generate commit message model" });
  const selectedModel = model.filter({ hasText: "qwen3:0.6b · Local Ollama" });
  const instructions = page.getByRole("textbox", { name: "Commit message instructions" });
  const restore = page.getByRole("button", { name: "Restore default" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  const saved = page.getByRole("status").filter({ hasText: "Saved." });
  const prompt = "Write the commit subject in Chinese.\nBegin with a verb.";
  await selectedModel.waitFor();
  const defaultPrompt = await instructions.inputValue();
  assert.ok(defaultPrompt.includes("Follow the Conventional Commits specification."));
  assert.ok(await restore.isDisabled());
  await instructions.fill(prompt);
  await save.click();
  await saved.waitFor();
  await page.reload();
  await selectedModel.waitFor();
  assert.equal(await instructions.inputValue(), prompt);

  await restore.click();
  assert.equal(await instructions.inputValue(), defaultPrompt);
  await save.click();
  await saved.waitFor();
  await page.reload();
  await selectedModel.waitFor();
  assert.equal(await instructions.inputValue(), defaultPrompt);

  await instructions.fill("");
  await save.click();
  await saved.waitFor();
  assert.equal(await instructions.inputValue(), defaultPrompt);
  await page.reload();
  await selectedModel.waitFor();
  assert.equal(await instructions.inputValue(), defaultPrompt);
  assert.deepEqual(errors, []);
});

test("Sidebar_LargeChangeSet_LoadsAndStagesEveryFile", { timeout: 30_000 }, async (t) => {
  const { page, workspace, projectId, git, beforeRequest, errors } = await openRepository(
    t,
    "sidebar",
  );
  const directory = resolve(workspace, "project", "changes");
  await mkdir(directory);
  const count = 1200;
  const file = (index: number) => `file-${String(index).padStart(4, "0")}.txt`;
  for (let index = 0; index < count; index++)
    await writeFile(resolve(directory, file(index)), `change ${index}\n`);
  const opened = Promise.withResolvers<unknown>();
  beforeRequest(({ method, input }) => {
    if (method === "ui.notify" && input.type === "error") errors.push(String(input.message));
    if (method === "workspace.openFile") opened.resolve(input.uri);
  });
  await page.reload();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const files = page.getByRole("tree", { name: "Files", exact: true });
  await files.locator('[data-path="changes"]').click();
  await files.locator(`[data-path="changes/${file(0)}"] .status.untracked`).waitFor();
  assert.ok((await files.getByRole("treeitem").count()) < count);
  await files.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  const last = `changes/${file(count - 1)}`;
  await files.locator(`[data-path="${last}"]`).click();
  assert.equal(await opened.promise, `agw-cloud://local/${projectId}/workspace/project/${last}`);
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const tree = page.getByRole("tree", { name: "Uncommitted changes" });
  await tree.locator(`[data-path="${last}"][aria-selected="true"]`).waitFor();
  await tree.press("Home");
  await tree.getByRole("treeitem", { name: `Unstaged (${count} files)`, exact: true }).waitFor();
  await tree.getByRole("button", { name: "Stage All", exact: true }).click();
  await page.locator('main.sidebar[aria-busy="false"]').waitFor();
  await tree.press("Home");
  await tree.getByRole("treeitem", { name: `Staged (${count} files)`, exact: true }).waitFor();
  assert.equal(git("diff", "--cached", "--name-only").split("\n").length, count);
  assert.deepEqual(errors, []);
});

test("Sidebar_ChangesIndex_StagesFilesDirectoriesAndGroupsWithExplorerColors", async (t) => {
  const { page, workspace, git, errors } = await openRepository(t, "sidebar");
  const checkout = resolve(workspace, "project");
  const directory = resolve(checkout, "src/nested");
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "one.txt"), "One\n");
  await writeFile(resolve(directory, "two.txt"), "Two\n");
  await writeFile(resolve(checkout, "pending.txt"), "Pending\n");
  await writeFile(resolve(checkout, "README.md"), "Index\n");
  git("add", "README.md");
  await writeFile(resolve(checkout, "README.md"), "Working\n");

  await page.reload();
  await page.addStyleTag({ url: "/__agw/theme-defaults.css" });
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const tree = page.getByRole("tree", { name: "Uncommitted changes" });
  const folder = tree.getByRole("treeitem", { name: "src/nested (2 files)", exact: true });
  const colors = await folder.locator(".changes-tree-folder-icon").evaluate((element) => {
    const reference = document.createElement("span");
    reference.style.color = "var(--color-blue-500)";
    element.after(reference);
    const folder = getComputedStyle(element).color;
    const expectedFolder = getComputedStyle(reference).color;
    reference.style.color = "var(--foreground)";
    const expectedAction = getComputedStyle(reference).color;
    reference.remove();
    return { folder, expectedFolder, expectedAction };
  });
  const stageDirectory = folder.getByRole("button", { name: "Stage src/nested", exact: true });
  assert.equal(colors.folder, colors.expectedFolder);
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const files = page.getByRole("tree", { name: "Files", exact: true });
  const src = files.locator('[data-path="src"]');
  assert.equal(
    await files
      .locator('[data-path="README.md"] .name')
      .evaluate((name) => getComputedStyle(name).color),
    colors.expectedAction,
  );
  assert.equal(
    await src.locator(".lucide-folder").evaluate((icon) => getComputedStyle(icon).color),
    colors.expectedFolder,
  );
  await src.click();
  assert.equal(
    await src.locator(".lucide-folder-open").evaluate((icon) => getComputedStyle(icon).color),
    colors.expectedFolder,
  );
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  assert.equal(
    await stageDirectory.locator("svg").evaluate((element) => getComputedStyle(element).color),
    colors.expectedAction,
  );
  await stageDirectory.click();
  await tree.getByRole("treeitem", { name: "Staged (3 files)", exact: true }).waitFor();
  // 等待预览对应的写入完成。Wait for the write behind the staging preview.
  const idle = page.locator('main.sidebar[aria-busy="false"]');
  await idle.waitFor();
  assert.equal(git("show", ":README.md"), "Index");
  assert.equal(
    git("diff", "--cached", "--name-only"),
    "README.md\nsrc/nested/one.txt\nsrc/nested/two.txt",
  );
  await folder.getByRole("button", { name: "Unstage src/nested", exact: true }).click();
  await tree.getByRole("treeitem", { name: "Staged (1 file)", exact: true }).waitFor();

  const stage = tree.getByRole("button", { name: "Stage pending.txt", exact: true });
  const unstage = tree.getByRole("button", { name: "Unstage pending.txt", exact: true });
  await stage.press("Enter");
  await unstage.click();
  await stage.waitFor();
  await tree.getByRole("button", { name: "Stage All", exact: true }).click();
  await tree.getByRole("treeitem", { name: "Staged (4 files)", exact: true }).waitFor();
  await idle.waitFor();
  assert.equal(git("show", ":README.md"), "Working");
  await tree.getByRole("button", { name: "Unstage All", exact: true }).click();
  await tree.getByRole("treeitem", { name: "Unstaged (4 files)", exact: true }).waitFor();
  await idle.waitFor();
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.match(git("diff", "README.md"), /\+Working/u);
  assert.deepEqual(errors, []);
});

test(
  "Sidebar_ChangesTree_KeepsKeyboardFocusWhenGitStatusChanges",
  { timeout: 20_000 },
  async (t) => {
    const { page, workspace, projectId, git, beforeRequest, errors } = await openRepository(
      t,
      "sidebar",
    );
    const checkout = resolve(workspace, "project");
    await writeFile(resolve(checkout, "first.txt"), "First\n");
    await writeFile(resolve(checkout, "target.txt"), "Target\n");
    await page.reload();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    const tree = page.getByRole("tree", { name: "Uncommitted changes" });
    const untracked = tree.getByRole("treeitem", { name: "target.txt (Untracked)" });
    await untracked.waitFor();
    await tree.press("Home");
    await tree.press("ArrowDown");
    await tree.press("ArrowRight");
    await tree.press("ArrowDown");
    assert.equal(
      await tree.getAttribute("aria-activedescendant"),
      await untracked.getAttribute("id"),
    );

    git("add", "target.txt");
    const staged = tree.getByRole("treeitem", { name: "target.txt (Added)" });
    await staged.waitFor();
    assert.equal(await tree.getAttribute("aria-activedescendant"), await staged.getAttribute("id"));
    const opened = Promise.withResolvers<unknown>();
    beforeRequest(({ method, input }) => {
      if (method === "workspace.openFile") opened.resolve(input.uri);
    });
    await tree.press("Enter");
    assert.equal(
      await opened.promise,
      `agw-cloud://local/${projectId}/workspace/project/target.txt`,
    );
    assert.deepEqual(errors, []);
  },
);

test(
  "Sidebar_ChangesTree_ShowsSlowResponseWhileNextSnapshotIsPending",
  { timeout: 25_000 },
  async (t) => {
    const { page, workspace, afterRequest, errors } = await openRepository(t, "sidebar");
    const checkout = resolve(workspace, "project");
    await writeFile(resolve(checkout, "initial.txt"), "Initial\n");
    await page.reload();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    const tree = page.getByRole("tree", { name: "Uncommitted changes" });
    await tree.getByRole("treeitem", { name: "initial.txt (Untracked)" }).waitFor();

    const captured = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    let received = 0;
    afterRequest(async ({ method }, response) => {
      if (method !== "repositories.snapshot") return;
      const { changes } = response as { changes: { path: string }[] };
      if (!changes.some(({ path }) => path === "during-poll.txt")) return;
      const index = received++;
      captured[index]?.resolve();
      await (release[index] ?? release[1]).promise;
    });
    try {
      await writeFile(resolve(checkout, "during-poll.txt"), "During poll\n");
      await captured[0].promise;
      await writeFile(resolve(checkout, "later.txt"), "Later\n");
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await captured[1].promise;
      release[0].resolve();
      await tree
        .getByRole("treeitem", { name: "during-poll.txt (Untracked)" })
        .waitFor({ timeout: 3000 });
    } finally {
      for (const pending of release) pending.resolve();
    }
    assert.deepEqual(errors, []);
  },
);

test(
  "Sidebar_ChangesTree_DelayedResponseKeepsNewerChangesAndCollapsedDirectory",
  { timeout: 25_000 },
  async (t) => {
    const { page, workspace, afterRequest, errors } = await openRepository(t, "sidebar");
    const checkout = resolve(workspace, "project");
    const beta = resolve(checkout, "beta");
    const parked = resolve(workspace, "beta-away");
    await mkdir(beta);
    await writeFile(resolve(beta, "original.txt"), "Original\n");
    await page.reload();
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    const tree = page.getByRole("tree", { name: "Uncommitted changes" });
    await tree.getByRole("treeitem", { name: "beta (1 file)" }).click();
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    const staleCaptured = Promise.withResolvers<void>();
    const releaseStale = Promise.withResolvers<void>();
    afterRequest(async ({ method }, response) => {
      if (
        method !== "repositories.snapshot" ||
        (response as { changes: unknown[] }).changes.length > 0
      )
        return;
      staleCaptured.resolve();
      await releaseStale.promise;
    });
    try {
      await rename(beta, parked);
      await refresh.click();
      await staleCaptured.promise;
      await rename(parked, beta);
      await writeFile(resolve(beta, "second.txt"), "Second\n");
      await refresh.click();
      const newest = tree.getByRole("treeitem", { name: "beta (2 files)" });
      await newest.waitFor();
      assert.equal(await newest.getAttribute("aria-expanded"), "false");
    } finally {
      releaseStale.resolve();
    }
    await writeFile(resolve(beta, "third.txt"), "Third\n");
    const next = tree.getByRole("treeitem", { name: "beta (3 files)" });
    await next.waitFor();
    assert.equal(await next.getAttribute("aria-expanded"), "false");
    assert.deepEqual(errors, []);
  },
);

test("History_ChangesModes_RemainClickableInNarrowFilePanel", async (t) => {
  const { page, git, errors } = await openRepository(t, "history");
  await page.setViewportSize({ width: 340, height: 600 });
  const commit = page.locator(`[data-commit-id="${git("rev-parse", "A")}"]`);
  const group = page.getByRole("group", { name: "Changes view" });
  const list = group.getByRole("button", { name: "List" });
  const button = group.getByRole("button", { name: "Tree" });
  for (const [first, expectedWidth] of [
    [20, 72],
    [30, 101],
  ] as const) {
    await page.evaluate(
      (size) =>
        localStorage.setItem(
          "bare-repository:split-pane:history-files:project",
          JSON.stringify({ first: size, second: 100 - size }),
        ),
      first,
    );
    await page.reload();
    await commit.click();
    const name = page
      .getByRole("tree", { name: "Changed files" })
      .getByTestId("history-file")
      .locator(".name");
    assert.equal(await name.textContent(), "README.md");
    const pane = (await page.locator(".history-file-list").boundingBox())!;
    const listBox = (await list.boundingBox())!;
    const treeBox = (await button.boundingBox())!;
    assert.ok(Math.abs(pane.width - expectedWidth) <= 1, JSON.stringify(pane));
    assert.ok(treeBox.y >= listBox.y + listBox.height, JSON.stringify({ listBox, treeBox }));
    for (const box of [listBox, treeBox])
      assert.ok(box.x >= pane.x && box.x + box.width <= pane.x + pane.width);
    const nameBox = await name.boundingBox();
    assert.ok(
      nameBox && nameBox.width >= 24 && nameBox.x + nameBox.width <= pane.x + pane.width,
      JSON.stringify(nameBox),
    );
    await list.click();
    await page.getByRole("list", { name: "Changed files" }).getByTestId("history-file").waitFor();
    await button.click();
    await name.waitFor();
  }
  assert.deepEqual(errors, []);
});

test(
  "History_ChangesTree_FiltersAndNavigatesChangesWithTheExistingDiff",
  { timeout: 20_000 },
  async (t) => {
    const { page, git, workspace, beforeRequest, rpcRequests, errors } = await openRepository(
      t,
      "history",
    );
    const checkout = resolve(workspace, "project");
    git("switch", "A");
    await Promise.all(
      ["alpha/nested", "beta"].map((path) => mkdir(resolve(checkout, path), { recursive: true })),
    );
    for (const path of ["alpha/original.txt", "beta/same.txt", "deleted.txt", "z-root.txt"])
      await writeFile(resolve(checkout, path), `${path}\n`);
    git("add", ".");
    git("commit", "-m", "Base for changes tree");
    const base = git("rev-parse", "HEAD");
    git("mv", "alpha/original.txt", "alpha/nested/same.txt");
    git("rm", "deleted.txt");
    await writeFile(resolve(checkout, "beta/same.txt"), "Updated in beta\n");
    await writeFile(resolve(checkout, "z-root.txt"), "Updated at the root\n");
    git("add", ".");
    git("commit", "-m", "Test changes tree");
    const changed = git("rev-parse", "HEAD");
    git("switch", "main");
    await page.reload();
    await page.addStyleTag({ url: "/__agw/theme-defaults.css" });

    const select = (id: string) => page.locator(`[data-commit-id="${id}"]`).click();
    const renameDiffRequested = Promise.withResolvers<unknown>();
    beforeRequest(({ method, input }) => {
      if (method === "repositories.commit-diff" && input.path === "alpha/nested/same.txt") {
        renameDiffRequested.resolve(input.oldPath);
      }
    });
    await select(changed);
    const view = page.getByRole("group", { name: "Changes view" });
    assert.equal(
      await view.getByRole("button", { name: "Tree" }).getAttribute("aria-pressed"),
      "true",
    );
    const tree = page.getByRole("tree", { name: "Changed files", exact: true });
    const alpha = tree.getByRole("treeitem", { name: "alpha/nested (1 file)" });
    const beta = tree.getByRole("treeitem", { name: "beta (1 file)" });
    const colors = await alpha.locator(".lucide-folder-open").evaluate((element) => {
      const reference = document.createElement("span");
      reference.style.color = "var(--color-blue-500)";
      element.after(reference);
      const actual = getComputedStyle(element).color;
      const expected = getComputedStyle(reference).color;
      reference.remove();
      return { actual, expected };
    });
    assert.equal(colors.actual, colors.expected);
    const renamed = tree
      .getByTestId("history-file")
      .and(tree.locator('[data-path="alpha/nested/same.txt"]'));
    const previous = page.getByRole("button", { name: "Previous file" });
    const next = page.getByRole("button", { name: "Next file" });
    await renamed.click();
    await page.getByText("alpha/original.txt → alpha/nested/same.txt").waitFor();
    assert.equal(await renameDiffRequested.promise, "alpha/original.txt");
    assert.equal(await previous.isDisabled(), true);
    const rootTreeRequests = rpcRequests.filter(
      ({ method }) => method === "repositories.tree",
    ).length;
    await beta.click();
    await next.click();
    assert.equal(await beta.getAttribute("aria-expanded"), "true");
    await page
      .getByRole("list", { name: "Diff for beta/same.txt" })
      .getByText("Updated in beta")
      .waitFor();
    await next.click();
    assert.equal(
      await page.getByRole("button", { name: "Open file", exact: true }).isDisabled(),
      true,
    );
    await previous.click();
    assert.equal(
      await tree.locator('[data-path="beta/same.txt"]').getAttribute("aria-selected"),
      "true",
    );

    await alpha.click();
    await alpha.locator(".lucide-folder").waitFor();
    const filter = page.getByRole("textbox", { name: "Filter changed files" });
    await filter.fill("z-root");
    assert.equal(await tree.getByTestId("history-file").count(), 1);
    assert.equal(await tree.getByRole("treeitem", { name: /alpha/u }).count(), 0);
    assert.equal(await previous.isDisabled(), true);
    assert.equal(await next.isDisabled(), true);
    await filter.fill("same.txt");
    assert.equal(await tree.getByTestId("history-file").count(), 2);
    assert.equal(await alpha.getAttribute("aria-expanded"), "true");
    await filter.clear();
    assert.equal(await alpha.getAttribute("aria-expanded"), "false");
    assert.equal(
      rpcRequests.filter(({ method }) => method === "repositories.tree").length,
      rootTreeRequests,
    );
    await page.getByRole("tab", { name: "File tree" }).click();
    const files = page.getByRole("tree", { name: "Files at this commit" });
    const readme = files.getByRole("button", { name: "README.md", exact: true });
    assert.equal(
      await readme.evaluate((row) => getComputedStyle(row).backgroundColor),
      "rgba(0, 0, 0, 0)",
    );
    assert.equal(
      await files
        .locator('[data-path="alpha"] .lucide-folder')
        .evaluate((icon) => getComputedStyle(icon).color),
      colors.expected,
    );
    await page.getByRole("tab", { name: "Changes" }).click();
    assert.equal(await alpha.getAttribute("aria-expanded"), "false");
    await view.getByRole("button", { name: "List" }).click();
    // Git 扩展未加载测试页的 Tailwind Preflight。The Git extension runs without the fixture's Tailwind Preflight.
    await page.addStyleTag({ content: "@layer base { button { background-color: revert } }" });
    const unselected = page.locator(".history-file-item:not(.selected)").first();
    assert.equal(
      await unselected.evaluate((row) => getComputedStyle(row).backgroundColor),
      "rgba(0, 0, 0, 0)",
    );
    await view.getByRole("button", { name: "Tree" }).click();
    await select(base);
    await tree.getByRole("treeitem", { name: "alpha (1 file)" }).waitFor();
    assert.equal(
      await tree.getByRole("treeitem", { name: "alpha (1 file)" }).getAttribute("aria-expanded"),
      "true",
    );
    assert.deepEqual(errors, []);
  },
);

test("Sidebar_SelectBranch_KeepsTheBranchListWithoutLoadingIt", { timeout: 20_000 }, async (t) => {
  const { page, rpcRequests, errors } = await openRepository(t, "sidebar");
  const row = page.locator('[data-branch="A"]');
  await row.waitFor();
  const element = (await row.elementHandle())!;
  const start = rpcRequests.length;

  await row.click();
  await page.locator('[data-branch="A"][aria-current="true"]').waitFor();

  assert.equal(await element.evaluate((node) => node.isConnected), true);
  assert.deepEqual(
    rpcRequests
      .slice(start)
      .filter(
        ({ method }) =>
          method === "repositories.branches" ||
          method === "repositories.changes" ||
          method === "repositories.snapshot",
      ),
    [],
  );
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md" }).waitFor();
  await page.getByRole("tab", { name: "Branches", exact: true }).click();
  const returnStart = rpcRequests.length;
  await page.locator('[data-branch="main"]').click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md" }).waitFor();
  assert.deepEqual(
    rpcRequests.slice(returnStart).filter(({ method }) => method.startsWith("repositories.")),
    [],
  );
  assert.deepEqual(errors, []);
});

test("MergeDialog_LocalSource_SubmitsTargetSourceModeAndMessage", async (t) => {
  const { page, errors, rpcRequests, projectId, git } = await openRepository(t, "merge");
  await page.getByLabel("Message", { exact: true }).fill("Merge B into A after review");
  const submit = page.getByRole("button", { name: "Merge", exact: true });
  assert.equal(await submit.isEnabled(), true);
  await submit.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.ok(rpcRequests.every(({ method }) => method !== "repositories.compare"));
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

test("Sidebar_FeatureWithoutCommitsAhead_AllowsSubmittingMergeIntoDefaultBranch", async (t) => {
  const { page, errors, rpcRequests, git } = await openRepository(t, "sidebar-feature");
  const before = git("rev-parse", "main");
  await page.locator('[data-branch="261130-feature"]').click({ button: "right" });
  const merge = page.getByRole("menuitem", { name: "Merge into default branch", exact: true });
  await page.getByRole("menuitem", { name: "Delete Directory", exact: true }).waitFor();
  await page.getByRole("menuitem", { name: "Delete Directory & Branch", exact: true }).waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "Delete", exact: true }).count(), 0);
  assert.equal(await merge.isEnabled(), true);
  await merge.click();
  const submit = page.getByRole("button", { name: "Merge", exact: true });
  assert.equal(await submit.isEnabled(), true);
  await submit.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests
      .map(({ method }) => method)
      .filter((method) => method === "repositories.merge" || method === "repositories.compare"),
    ["repositories.merge"],
  );
  assert.equal(git("rev-parse", "main"), before);
  assert.deepEqual(errors, []);
});

test("RebaseDialog_ManyBranches_ScrollsOntoOptionsWithMouseWheel", async (t) => {
  const { page, git, errors } = await openRepository(t, "sidebar");
  for (let i = 0; i < 12; i++) git("branch", `topic-${i}`);
  await page.reload();
  await page.locator('[data-branch="A"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rebase", exact: true }).click();
  await page.getByRole("button", { name: "Onto", exact: true }).click();

  const options = page.getByRole("listbox", { name: "Onto references" });
  await options.hover();
  assert.ok(await options.evaluate((list) => list.scrollHeight > list.clientHeight));
  await page.mouse.wheel(0, 240);
  await page.waitForFunction((list) => list.scrollTop > 0, await options.elementHandle(), {
    timeout: 2000,
  });
  assert.deepEqual(errors, []);
});

for (const remote of ["origin", "upstream"]) {
  test(`RebaseDialog_StaleRemote_FetchesLatestFrom_${remote}`, async (t) => {
    const { page, git, older, newer, proxyUrl, rpcRequests, errors } = await openRepository(
      t,
      "sidebar",
    );
    if (remote !== "origin") git("remote", "rename", "origin", remote);
    git("config", "http.proxy", proxyUrl);
    git("update-ref", `refs/remotes/${remote}/main`, older);
    const localMain = git("rev-parse", "main");
    await page.reload();
    await page.locator('[data-branch="A"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rebase", exact: true }).click();
    const onto = page.getByRole("button", { name: "Onto", exact: true });
    await onto.click();
    await page.getByRole("option", { name: /Older commit/ }).click();
    assert.equal(await onto.textContent(), `${remote}/main`);
    assert.ok(!rpcRequests.some(({ method }) => method === "repositories.fetch"));
    await page.getByRole("button", { name: "Rebase", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.deepEqual(
      rpcRequests
        .map(({ method }) => method)
        .filter((method) => method === "repositories.fetch" || method === "repositories.rebase"),
      ["repositories.fetch", "repositories.rebase"],
    );
    assert.equal(git("rev-parse", `${remote}/main`), newer);
    assert.equal(git("rev-parse", "A"), newer);
    assert.equal(git("rev-parse", "main"), localMain);
    assert.deepEqual(errors, []);
  });
}

test("RebaseDialog_FetchFails_LeavesTargetUnchanged", { timeout: 20_000 }, async (t) => {
  const { page, git, older, rpcRequests, beforeRequest } = await openRepository(t, "sidebar");
  const failure = Promise.withResolvers<Record<string, unknown>>();
  beforeRequest(({ method, input }) => {
    if (method === "ui.notify" && input.type === "error") failure.resolve(input);
  });
  git("remote", "set-url", "origin", "http://127.0.0.1:1/");
  git("update-ref", "refs/remotes/origin/A", older);
  const before = git("rev-parse", "A");
  await page.reload();
  await page.locator('[data-branch="A"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rebase", exact: true }).click();
  await page.getByRole("button", { name: "Rebase", exact: true }).click();
  assert.match(String((await failure.promise).message), /git fetch failed/i);
  assert.ok(rpcRequests.some(({ method }) => method === "repositories.fetch"));
  assert.ok(!rpcRequests.some(({ method }) => method === "repositories.rebase"));
  assert.equal(git("rev-parse", "A"), before);
});

test("RebaseDialog_WorkspaceWidthPreservesUpstreamSelectionAndSubmission", async (t) => {
  const { page, errors, rpcRequests, projectId, git, newer } = await openRepository(t, "sidebar");
  git("branch", "feature/local", "B");
  await page.reload();
  await page.setViewportSize({ width: 760, height: 690 });
  const sidebar = page.locator("#root");
  await sidebar.evaluate((element) => {
    element.style.width = "220px";
  });
  await page.locator('[data-branch="A"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rebase", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Rebase A" });
  await dialog.waitFor();
  const bounds = (await dialog.boundingBox())!;
  const sidebarRight = await sidebar.evaluate((element) => element.getBoundingClientRect().right);
  assert.ok(bounds.x + bounds.width > sidebarRight);
  assert.equal(Math.round(bounds.x + bounds.width / 2), 380);
  await page.getByRole("button", { name: "Onto", exact: true }).click();
  await page.getByRole("option", { name: /^feature\/local\b/ }).click();
  const submit = page.getByRole("button", { name: "Rebase", exact: true });
  assert.equal(await submit.isEnabled(), true);
  await submit.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests.filter(
      ({ method }) =>
        method === "repositories.rebase" ||
        method === "repositories.fetch" ||
        method === "repositories.compare",
    ),
    [
      {
        method: "repositories.rebase",
        input: { projectId, repository: "project", target: "A", upstream: "feature/local" },
      },
    ],
  );
  assert.equal(git("rev-parse", "A"), newer);
  assert.deepEqual(errors, []);
});

test("PushDialog_LongBranch_KeepsBothPushModesInOneDialog", async (t) => {
  const { page, row, branch, rpcRequests, errors } = await openNarrowSidebarWithLongBranch(t);
  await row.click({ button: "right" });
  const push = page.getByRole("menuitem", { name: "Push…", exact: true });
  await push.waitFor();
  assert.equal(await page.getByRole("menuitem", { name: /Force Push/ }).count(), 0);
  await push.click();
  const dialog = page.getByRole("dialog", { name: "Push", exact: true });
  await dialog.getByText(`Push "${branch}" to "origin/${branch}"?`).waitFor();
  await dialog.getByRole("checkbox", { name: "Force Push" }).check();
  const submit = dialog.getByRole("button", { name: "Force Push", exact: true });
  await submit.hover();
  assert.ok(await submit.evaluate((button) => button.classList.contains("ui-button-destructive")));
  assert.ok(await dialog.evaluate((node) => node.scrollWidth === node.clientWidth));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.locator('main.sidebar[aria-busy="false"]').waitFor();
  assert.ok(!rpcRequests.some(({ method }) => method === "repositories.push"));
  assert.deepEqual(errors, []);
});

test("Sidebar_Push_ConfirmsSelectedLocalBranchAndRefreshesOrigin", async (t) => {
  const { page, git, remote, rpcRequests, beforeRequest, errors, newer } = await openRepository(
    t,
    "sidebar",
  );
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  probe.close();
  await once(probe, "close");
  const daemon = spawn("git", [
    "daemon",
    "--listen=127.0.0.1",
    `--port=${address.port}`,
    "--export-all",
    "--enable=receive-pack",
    `--base-path=${host.root}`,
    remote,
  ]);
  t.after(() => {
    daemon.kill();
  });
  await once(daemon, "spawn");
  git(
    "remote",
    "set-url",
    "--push",
    "origin",
    `git://127.0.0.1:${address.port}/${basename(remote)}`,
  );
  git("branch", "publish/topic", "B");
  git("fetch", remote, "refs/heads/A:refs/remotes/origin/A");
  await page.reload();
  const row = page.locator('[data-branch="publish/topic"]');
  await row.click();
  await row.and(page.locator('[aria-current="true"]')).waitFor();
  const push = page.getByRole("button", { name: "Push", exact: true });
  await push.click();
  const dialog = page.getByRole("dialog", { name: "Push", exact: true });
  const force = dialog.getByRole("checkbox", { name: "Force Push" });
  const confirmPush = dialog.getByRole("button", { name: "Push", exact: true });
  const confirmForce = dialog.getByRole("button", { name: "Force Push", exact: true });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  await dialog.getByText('Push "publish/topic" to "origin/publish/topic"?').waitFor();
  assert.ok(await cancel.evaluate((button) => document.activeElement === button));
  assert.equal(await force.isChecked(), false);
  assert.ok(await confirmPush.isVisible());
  assert.equal(await confirmForce.count(), 0);
  assert.equal(await dialog.getByText(/overwrite remote commits/).count(), 0);
  await force.check();
  await dialog.getByText(/overwrite remote commits/).waitFor();
  assert.ok(await confirmForce.isVisible());
  assert.equal(await confirmPush.count(), 0);
  await page.keyboard.press("Escape");
  await page.locator('main.sidebar[aria-busy="false"]').waitFor();
  assert.ok(!rpcRequests.some(({ method }) => method === "repositories.push"));
  const notification = Promise.withResolvers<Record<string, unknown>>();
  beforeRequest(({ method, input }) => {
    if (method === "ui.notify") notification.resolve(input);
  });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Push…", exact: true }).click();
  assert.equal(await force.isChecked(), false);
  await force.check();
  await force.uncheck();
  await confirmPush.click();
  const result = await notification.promise;
  assert.equal(result.type, "success", String(result.message));
  await page.locator('[data-branch="origin/publish/topic"]').waitFor();
  assert.equal(git(`--git-dir=${remote}`, "rev-parse", "publish/topic"), newer);
  assert.equal(git("branch", "--show-current"), "main");
  const pushes = rpcRequests.filter(({ method }) => method === "repositories.push");
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].input.forceWithLease, undefined);

  await page.locator('[data-branch="A"]').click();
  await page.locator('[data-branch="A"][aria-current="true"]').waitFor();
  await push.click();
  await dialog.getByText('Push "A" to "origin/A"?').waitFor();
  await force.check();
  await confirmForce.click();
  await page.locator('main.sidebar[aria-busy="false"]').waitFor();
  const forced = rpcRequests.findLast(({ method }) => method === "repositories.push")!.input;
  assert.equal(forced.branch, "A");
  assert.equal(forced.forceWithLease, newer);
  assert.equal(git(`--git-dir=${remote}`, "rev-parse", "A"), git("rev-parse", "A"));
  assert.equal(git(`--git-dir=${remote}`, "rev-parse", "publish/topic"), newer);
  await page.locator('[data-branch="origin/publish/topic"]').click();
  await page.locator('[data-branch="origin/publish/topic"][aria-current="true"]').waitFor();
  assert.ok(await push.isDisabled());
  assert.deepEqual(errors, []);
});

test("Sidebar_LocalBranch_UsesShortMenuLabelsAndDeletesAfterConfirmation", async (t) => {
  const { page, errors, rpcRequests, projectId, git, answerMessageBoxes, beforeRequest } =
    await openRepository(t, "sidebar");
  const row = page.locator('[data-branch="A"]');
  const deleteBranch = page.getByRole("menuitem", { name: "Delete", exact: true });
  await row.click();
  await page.locator('[data-branch="A"][aria-current="true"]').waitFor();
  await row.click({ button: "right" });
  for (const name of ["Merge into", "Rebase", "New branch"])
    await page.getByRole("menuitem", { name, exact: true }).waitFor();
  assert.ok(await deleteBranch.locator("svg.lucide-trash:first-child").isVisible());

  const confirmation = Promise.withResolvers<void>();
  beforeRequest(({ method }) => {
    if (method === "dialog.showMessageBox") return confirmation.promise;
  });
  try {
    answerMessageBoxes(0);
    await deleteBranch.click();
    await page.getByRole("menu").waitFor({ state: "hidden" });
    await page.locator('main.sidebar[aria-busy="true"]').waitFor();
  } finally {
    confirmation.resolve();
    beforeRequest(undefined);
  }
  await page.locator('main.sidebar[aria-busy="false"]').waitFor();
  assert.equal(rpcRequests.filter(({ method }) => method === "dialog.showMessageBox").length, 1);
  assert.equal(git("branch", "--list", "A"), "A");

  await row.click({ button: "right" });
  answerMessageBoxes(1);
  await deleteBranch.click();
  await row.waitFor({ state: "detached" });
  await page.locator('[data-branch="main"][aria-current="true"]').waitFor();
  assert.equal(git("branch", "--list", "A"), "");
  assert.equal(git("branch", "--show-current"), "main");
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method === "repositories.delete-branch"),
    [
      {
        method: "repositories.delete-branch",
        input: { projectId, repository: "project", name: "A", expectedWorktreePaths: [] },
      },
    ],
  );
  assert.deepEqual(errors, []);
});

test(
  "Sidebar_DeleteBranch_WorktreeChangesReportErrorToastThenAllowRetry",
  { timeout: 20_000 },
  async (t) => {
    const { page, errors, git, workspace, beforeRequest, answerMessageBoxes } =
      await openRepository(t, "sidebar");
    const checkout = resolve(workspace, ".worktrees", "late-checkout");
    const branch = page.locator('[data-branch="A"]');
    const tip = git("rev-parse", "A");
    const failure = Promise.withResolvers<Record<string, unknown>>();
    const success = Promise.withResolvers<Record<string, unknown>>();
    let checkoutAdded = false;
    beforeRequest(({ method, input }) => {
      if (method === "repositories.delete-branch" && !checkoutAdded) {
        git("worktree", "add", checkout, "A");
        checkoutAdded = true;
      }
      if (method === "ui.notify" && input.type === "error") failure.resolve(input);
      if (method === "ui.notify" && input.type === "success") success.resolve(input);
    });

    answerMessageBoxes(1);
    await branch.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const notification = await failure.promise;
    assert.match(String(notification.message), /4090025/u);
    assert.match(String(notification.message), /The worktrees for A changed/u);
    const worktree = page.getByRole("region", { name: "Worktrees" }).locator('[data-branch="A"]');
    await worktree.waitFor();
    await page.locator('main.sidebar[aria-busy="false"]').waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.equal(git("rev-parse", "A"), tip);

    await worktree.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete Directory & Branch", exact: true }).click();
    assert.deepEqual(await success.promise, { type: "success", message: "Branch A deleted." });
    await branch.waitFor({ state: "detached" });
    assert.equal(git("branch", "--list", "A"), "");
    await assert.rejects(access(checkout), { code: "ENOENT" });
    assert.deepEqual(errors, []);
  },
);

test(
  "Sidebar_NewBranch_InvalidNameReportsErrorToastAndKeepsInput",
  { timeout: 20_000 },
  async (t) => {
    const { page, errors, beforeRequest } = await openRepository(t, "sidebar");
    const failure = Promise.withResolvers<Record<string, unknown>>();
    beforeRequest(({ method, input }) => {
      if (method === "ui.notify" && input.type === "error") failure.resolve(input);
    });

    await page.locator('[data-branch="A"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "New branch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New branch" });
    const name = dialog.getByLabel("Name");
    await name.fill("invalid..name");
    await dialog.getByRole("button", { name: "Create branch" }).click();
    assert.match(
      String((await failure.promise).message),
      /A valid literal branch name is required/u,
    );
    assert.equal(await name.inputValue(), "invalid..name");
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.deepEqual(errors, []);
  },
);

test("Sidebar_ContextMenuByTheDivider_UsesTheWorkspaceViewport", async (t) => {
  const { page, errors, row } = await openNarrowSidebarWithLongBranch(t);
  await page.setViewportSize({ width: 640, height: 600 });
  const sidebar = page.locator("#root");
  await sidebar.evaluate((element) => {
    element.style.width = "200px";
  });
  const box = (await row.boundingBox())!;
  await row.click({ button: "right", position: { x: box.width - 6, y: box.height / 2 } });
  await assertMenuInsideViewport(page);
  const action = page.getByRole("menuitem", { name: "Show history" });
  const sidebarRight = await sidebar.evaluate((element) => element.getBoundingClientRect().right);
  const { x, width } = (await action.boundingBox())!;
  assert.ok(x + width / 2 > sidebarRight);
  assert.equal(
    await action.locator("span").evaluate((label) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return range.getClientRects().length;
    }),
    1,
  );
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });
  assert.equal(await row.evaluate((element) => document.activeElement === element), true);
  assert.deepEqual(errors, []);
});

test("Sidebar_BranchActionsInNarrowWorkspace_StaysInsideTheViewport", async (t) => {
  const { page, errors, branch } = await openNarrowSidebarWithLongBranch(t);
  await page.getByRole("button", { name: `Actions for ${branch}` }).click();
  await assertMenuInsideViewport(page);
  assert.deepEqual(errors, []);
});

test("Sidebar_LinkedWorktreeOutsideFeatureDirectory_OffersBothDeletionModes", async (t) => {
  const { page, errors, git, workspace, answerMessageBoxes } = await openRepository(t, "sidebar");
  const checkout = ".worktree/alternate";
  git("worktree", "add", resolve(workspace, checkout), "A");
  await page.reload();
  const worktree = page.getByRole("region", { name: "Worktrees" }).locator('[data-branch="A"]');
  await worktree.click({ button: "right" });
  for (const name of ["Delete Directory", "Delete Directory & Branch"]) {
    const action = page.getByRole("menuitem", { name, exact: true });
    await action.waitFor();
    assert.ok(await action.locator("svg.lucide-trash:first-child").isVisible());
  }
  assert.equal(await page.getByRole("menuitem", { name: "Delete", exact: true }).count(), 0);
  answerMessageBoxes(1);
  await page.getByRole("menuitem", { name: "Delete Directory", exact: true }).click();

  await worktree.waitFor({ state: "detached" });
  await page
    .getByRole("region", { name: "Local", exact: true })
    .locator('[data-branch="A"]')
    .waitFor();
  assert.equal(git("branch", "--list", "A"), "A");
  assert.doesNotMatch(git("worktree", "list", "--porcelain"), /\.worktree\/alternate/u);
  await assert.rejects(access(resolve(workspace, checkout)), { code: "ENOENT" });

  git("worktree", "add", resolve(workspace, checkout), "A");
  await page.reload();
  await worktree.click({ button: "right" });
  answerMessageBoxes(1);
  await page.getByRole("menuitem", { name: "Delete Directory & Branch", exact: true }).click();
  await worktree.waitFor({ state: "detached" });
  assert.equal(git("branch", "--list", "A"), "");
  await assert.rejects(access(resolve(workspace, checkout)), { code: "ENOENT" });
  assert.deepEqual(errors, []);
});

test("Sidebar_BranchCheckedOutOutsideProject_DeletesBranchAndWorktreeAfterConfirmation", async (t) => {
  const { page, errors, git, workspace, rpcRequests, answerMessageBoxes } = await openRepository(
    t,
    "sidebar",
  );
  const checkout = `${workspace}-external`;
  git("worktree", "add", checkout, "A");
  await page.reload();
  const branch = page
    .getByRole("region", { name: "Local", exact: true })
    .locator('[data-branch="A"]');
  await branch.click({ button: "right" });
  answerMessageBoxes(1);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await branch.waitFor({ state: "detached" });
  const confirmation = rpcRequests.find(({ method }) => method === "dialog.showMessageBox")!.input;
  assert.ok(String(confirmation.detail).includes(checkout.split("\\").join("/")));
  assert.equal(git("branch", "--list", "A"), "");
  await assert.rejects(access(checkout), { code: "ENOENT" });
  assert.deepEqual(errors, []);
});

test("Sidebar_BranchMenu_CheckoutComesFirstAndSwitchesTheMainDirectory", async (t) => {
  const { page, git, errors } = await openRepository(t, "sidebar");
  await page.locator('[data-branch="A"]').click({ button: "right" });
  const checkout = page.getByRole("menuitem").first();
  assert.equal((await checkout.textContent())?.trim(), "Checkout");
  await checkout.click();
  await page
    .getByRole("region", { name: "Worktrees" })
    .locator('[data-branch="A"][aria-current="true"]')
    .waitFor();
  assert.equal(git("branch", "--show-current"), "A");
  assert.deepEqual(errors, []);
});

test("Sidebar_DetachedFeatureWorktree_DeletesTheFeatureAfterConfirmation", async (t) => {
  const { page, errors, rpcRequests, projectId, git, answerMessageBoxes } = await openRepository(
    t,
    "sidebar-detached",
  );
  const row = page.locator('[data-branch="detached HEAD"]');
  await row.click({ button: "right", force: true });
  answerMessageBoxes(1);
  await page.getByRole("menuitem", { name: "Delete feature…" }).click();
  await row.waitFor({ state: "detached" });
  const box = rpcRequests.find(({ method }) => method === "dialog.showMessageBox")!.input;
  assert.deepEqual(box.buttons, ["Cancel", "Delete feature"]);
  assert.deepEqual(
    rpcRequests
      .filter(({ method }) => method === "repositories.delete-feature")
      .map(({ input }) => input),
    [{ projectId, feature: DETACHED_FEATURE, discardChanges: false }],
  );
  assert.doesNotMatch(git("worktree", "list", "--porcelain"), new RegExp(DETACHED_FEATURE, "u"));
  assert.deepEqual(errors, []);
});

test("Sidebar_DetachedFeatureWorktreeWithChanges_DiscardsChangesAfterConfirmation", async (t) => {
  const { page, errors, rpcRequests, projectId, git, workspace, answerMessageBoxes } =
    await openRepository(t, "sidebar-detached");
  await writeFile(resolve(workspace, ".worktrees", DETACHED_FEATURE, "project", "draft.txt"), "");
  await page.reload();
  await page.getByRole("button", { name: "Actions for detached HEAD" }).click();
  answerMessageBoxes(1);
  await page.getByRole("menuitem", { name: "Delete feature…" }).click();
  await page.locator('[data-branch="detached HEAD"]').waitFor({ state: "detached" });
  const box = rpcRequests.find(({ method }) => method === "dialog.showMessageBox")!.input;
  assert.match(String(box.detail), /Uncommitted changes in project will be discarded\./u);
  assert.deepEqual(box.buttons, ["Cancel", "Discard changes and delete"]);
  assert.deepEqual(
    rpcRequests
      .filter(({ method }) => method === "repositories.delete-feature")
      .map(({ input }) => input),
    [{ projectId, feature: DETACHED_FEATURE, discardChanges: true }],
  );
  assert.doesNotMatch(git("worktree", "list", "--porcelain"), new RegExp(DETACHED_FEATURE, "u"));
  assert.deepEqual(errors, []);
});

test("Sidebar_DetachedMainCheckout_OpensNoMenu", async (t) => {
  const { page, errors, git } = await openRepository(t, "sidebar");
  // 与克隆的仓库一致，detached HEAD 时由 origin/HEAD 确定默认分支。
  // As in a cloned repository, origin/HEAD names the default branch while HEAD is detached.
  git("update-ref", "refs/remotes/origin/main", "main");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("switch", "--detach");
  await page.reload();
  await page.locator('[data-branch="detached HEAD"]').click({ button: "right", force: true });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await page.getByRole("menu").count(), 0);
  assert.equal(await page.locator('[aria-label="Actions for detached HEAD"]').isDisabled(), true);
  assert.deepEqual(errors, []);
});

test("UpdateRemoteDialog_OnSubmit_FetchesWithProxyThenFastForwards", async (t) => {
  const { page, errors, rpcRequests, projectId, proxyUrl, requests, git, newer } =
    await openRepository(t, "update-fast-forward");
  const submit = page.getByRole("button", { name: "Update", exact: true });
  assert.equal(await submit.isEnabled(), true);
  assert.deepEqual(requests, []);
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method !== "repositories.branches"),
    [],
  );
  await submit.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method !== "repositories.branches"),
    [
      {
        method: "repositories.fetch",
        input: { projectId, repository: "project", proxyUrl },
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

test("UpdateRemoteDialog_DivergedBranches_ReportsConflictAfterSubmitAndAllowsRebase", async (t) => {
  const { page, errors, rpcRequests, projectId, proxyUrl, newer, git } = await openRepository(
    t,
    "update-rebase",
  );
  const before = git("rev-parse", "A");
  const submit = page.getByRole("button", { name: "Update", exact: true });
  assert.equal(await submit.isEnabled(), true);
  await submit.click();
  await page
    .getByRole("alert")
    .filter({ hasText: /have diverged/ })
    .waitFor();
  assert.equal(git("rev-parse", "A"), before);
  await page.getByRole("radio", { name: "Rebase", exact: true }).click();
  await submit.click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests.filter(({ method }) => method !== "repositories.branches"),
    [
      {
        method: "repositories.fetch",
        input: { projectId, repository: "project", proxyUrl },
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
      {
        method: "repositories.fetch",
        input: { projectId, repository: "project", proxyUrl, remoteBranch: "origin/A" },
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

test("UpdateRemoteDialog_ModeOptions_CentreTheMarkAndUse14pxText", async (t) => {
  const { page, errors } = await openRepository(t, "update-rebase");
  await page.getByRole("radio", { name: "Rebase", exact: true }).click();
  const dialog = await page.getByRole("dialog").evaluate((element) => ({
    options: [...element.querySelectorAll(".ui-radio-option")].map((option) => {
      const radio = option.querySelector('[role="radio"]')!.getBoundingClientRect();
      const mark = option.querySelector(".ui-radio-indicator")?.getBoundingClientRect();
      return {
        label: getComputedStyle(option.querySelector(":scope > span")!).fontSize,
        size: [radio.width, radio.height],
        markOffset: mark
          ? [
              mark.left + mark.width / 2 - (radio.left + radio.width / 2),
              mark.top + mark.height / 2 - (radio.top + radio.height / 2),
            ]
          : null,
      };
    }),
    fieldLabels: [...element.querySelectorAll("label.ui-field")].map(
      (label) => getComputedStyle(label).fontSize,
    ),
    buttons: [...element.querySelectorAll(".ui-dialog-footer button")].map(
      (button) => getComputedStyle(button).fontSize,
    ),
    explanation: getComputedStyle(element.querySelector(".ui-what-will-happen")!).fontSize,
  }));
  assert.deepEqual(
    dialog.options.map(({ label, size }) => [label, size]),
    [
      ["14px", [16, 16]],
      ["14px", [16, 16]],
      ["14px", [16, 16]],
    ],
  );
  const offsets = dialog.options.map(({ markOffset }) => markOffset);
  assert.deepEqual(
    offsets.map((offset) => offset !== null),
    [false, false, true],
  );
  assert.ok(
    offsets[2]!.every((value) => Math.abs(value) <= 0.5),
    JSON.stringify(offsets),
  );
  assert.deepEqual(dialog.fieldLabels, ["14px", "14px"]);
  assert.deepEqual(dialog.buttons, ["14px", "14px"]);
  assert.equal(dialog.explanation, "12px");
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

test("ProjectWorkspace_FeatureWithoutCommitsAhead_AllowsSubmittingMerge", async (t) => {
  const { page, errors, rpcRequests, git, workspace } = await openRepository(t, "sync-diverged");
  const before = git("rev-parse", "main");
  const feature = "261130-feature";
  git("worktree", "add", "-b", feature, resolve(workspace, ".worktrees", feature, "project"));
  await page.reload();
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: /261130-feature/ })
    .click();
  const merge = page.getByRole("button", { name: "Merge", exact: true });
  assert.equal(await merge.isEnabled(), true);
  await merge.click();
  const dialog = page.getByRole("dialog", { name: "Merge into main" });
  const submit = dialog.getByRole("button", { name: "Merge", exact: true });
  assert.equal(await submit.isEnabled(), true);
  await submit.click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(
    rpcRequests
      .map(({ method }) => method)
      .filter((method) => method === "repositories.merge" || method === "repositories.compare"),
    ["repositories.merge"],
  );
  assert.equal(git("rev-parse", "main"), before);
  assert.deepEqual(errors, []);
});

test("ProjectWorkspace_Restore_UsesReturnedWorkspace", async (t) => {
  const { page, errors, rpcRequests, git } = await openRepository(t, "sync");
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "main"));
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("switch", "B");
  await page.reload();
  const restore = page.getByRole("button", { name: "Restore main" });
  await restore.waitFor();
  rpcRequests.length = 0;
  await restore.click();
  await page.getByText("project is back on main.").waitFor();
  await restore.waitFor({ state: "detached" });
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(
    rpcRequests.some(({ method }) => method === "repositories.get"),
    false,
  );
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
