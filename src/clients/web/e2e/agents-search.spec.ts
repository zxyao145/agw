import { expect } from "@playwright/test";
import { readApiResult, standaloneHostTest } from "./standalone-host";

standaloneHostTest(
  "SearchAgents_FromAnotherPage_MatchesNameAndDisplayName",
  async ({ page, standaloneHost }) => {
    const { origin } = standaloneHost;
    const { requestToken } = await readApiResult<{ requestToken: string }>(
      await page.request.get(`${origin}/api/auth/antiforgery`),
    );
    const agents = [
      { name: "code-reviewer", displayName: "Code Quality" },
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `planner-${index}`,
        displayName: index === 19 ? "Document Review" : `Planner ${index}`,
      })),
    ];
    for (const agent of agents) {
      await readApiResult(
        await page.request.post(`${origin}/api/agents`, {
          headers: { "X-CSRF-TOKEN": requestToken },
          data: { ...agent, description: "", systemPrompt: "", type: 1, externalAgentKind: 2 },
        }),
      );
    }

    await page.goto("/agents");
    const search = page.getByRole("searchbox", { name: "Search agents" });
    const nextPage = page.getByRole("button", { name: "Next page" });
    const nameMatch = page.getByRole("cell", { name: "Code Quality", exact: true });
    const displayNameMatch = page.getByRole("cell", { name: "Document Review", exact: true });

    await expect(displayNameMatch).toBeVisible();
    await expect(nameMatch).toHaveCount(0);
    await nextPage.click();
    await expect(nameMatch).toBeVisible();

    await search.fill(" ReViEW ");
    await expect(nameMatch).toBeVisible();
    await expect(displayNameMatch).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(2);

    await search.fill("no-matching-agent");
    await expect(page.getByText("No agents match your search.")).toBeVisible();

    await search.clear();
    await expect(displayNameMatch).toBeVisible();
    await expect(nameMatch).toHaveCount(0);
    await expect(nextPage).toBeEnabled();
  },
);
