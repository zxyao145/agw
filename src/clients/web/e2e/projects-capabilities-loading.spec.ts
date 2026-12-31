import { expect } from "@playwright/test";
import { createToolValue } from "@agw/tools";

import { readApiResult, standaloneHostTest } from "./standalone-host";

const capabilityPaths = new Set([
  "/api/tools",
  "/api/mcp-tool-servers",
  "/api/skills",
  "/api/integrations/connections",
]);

standaloneHostTest(
  "project capabilities load with their forms and keep selections during a pending refresh",
  async ({ page, standaloneHost }) => {
    const waitForApi = (path: string, method = "GET") =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === path && response.request().method() === method,
      );
    const capabilityRequests: string[] = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "GET" && capabilityPaths.has(pathname)) {
        capabilityRequests.push(pathname);
      }
    });

    const firstProjectList = waitForApi("/api/projects");
    await page.goto("/projects");
    await firstProjectList;
    await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    expect(capabilityRequests).toEqual([]);

    const createResponses = [...capabilityPaths].map((path) => waitForApi(path));
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Create project", exact: true })).toBeVisible();
    expect((await Promise.all(createResponses)).every((response) => response.ok())).toBe(true);
    expect(capabilityRequests).toHaveLength(capabilityPaths.size);

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    const { requestToken } = await readApiResult<{ requestToken: string }>(
      await page.request.get(standaloneHost.origin + "/api/auth/antiforgery"),
    );
    const projectName = "project-capability-query-test";
    const selectedTool = createToolValue("web_search");
    const createdProject = await readApiResult<{ id: string }>(
      await page.request.post(standaloneHost.origin + "/api/projects", {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: { name: projectName, workspace: standaloneHost.root, tools: [selectedTool] },
      }),
    );

    const projectListAfterCreate = waitForApi("/api/projects");
    await page.reload();
    await projectListAfterCreate;
    const projectRow = page.getByRole("row").filter({ hasText: projectName });
    await expect(projectRow).toBeVisible();

    const toolsRequestStarted = Promise.withResolvers<void>();
    const toolsRequestGate = Promise.withResolvers<void>();
    await page.context().route("**/api/tools", async (route) => {
      if (route.request().method() === "GET") {
        toolsRequestStarted.resolve();
        await toolsRequestGate.promise;
      }
      await route.fallback();
    });

    const editResponses = [...capabilityPaths]
      .filter((path) => path !== "/api/tools")
      .map((path) => waitForApi(path));
    const toolsResponse = waitForApi("/api/tools");
    try {
      await projectRow.getByRole("button", { name: "Edit project" }).click();
      const form = page.getByRole("heading", { name: "Edit project", exact: true });
      await expect(form).toBeVisible();
      await expect(page.locator("#edit-name")).toHaveValue(projectName);
      await toolsRequestStarted.promise;
      expect((await Promise.all(editResponses)).every((response) => response.ok())).toBe(true);
      await page.getByRole("tab", { name: "Tools", exact: true }).click();
      await expect(page.getByText("web_search", { exact: true })).toBeVisible();
      expect(capabilityRequests).toHaveLength(capabilityPaths.size * 2);

      const updateResponse = waitForApi("/api/projects/" + createdProject.id, "PUT");
      await page.getByRole("button", { name: "Update", exact: true }).click();
      expect((await updateResponse).ok()).toBe(true);
      await expect(form).toBeHidden();
    } finally {
      toolsRequestGate.resolve();
    }
    expect((await toolsResponse).ok()).toBe(true);

    const updatedProject = await readApiResult<{ tools: (typeof selectedTool)[] }>(
      await page.request.get(standaloneHost.origin + "/api/projects/" + createdProject.id),
    );
    expect(updatedProject.tools).toEqual([selectedTool]);
  },
);

standaloneHostTest(
  "sidebar navigation works both with keyboard focus and without prefetch",
  async ({ page, standaloneHost: _standaloneHost }, testInfo) => {
    const mobile = testInfo.project.name === "mobile-chromium";
    await page.goto("/projects");
    await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    if (mobile) await page.keyboard.press("Control+b");
    const dashboardLink = page.getByRole("link", { name: "Dashboard", exact: true });
    await expect(dashboardLink).toBeVisible();
    await expect(dashboardLink).not.toBeFocused();
    await dashboardLink.evaluate((link) => (link as HTMLAnchorElement).click());
    await expect(page).toHaveURL(/\/dashboard\/?$/u);
    if (mobile) await page.keyboard.press("Escape");
    await expect(
      page.getByRole("heading", { name: "Execution traces", exact: true }),
    ).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/projects\/?$/u);
    if (mobile) await page.keyboard.press("Control+b");
    const agentsLink = page.getByRole("link", { name: "Agents", exact: true });
    await agentsLink.focus();
    await agentsLink.press("Enter");
    await expect(page).toHaveURL(/\/agents\/?$/u);
    if (mobile) await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  },
);
