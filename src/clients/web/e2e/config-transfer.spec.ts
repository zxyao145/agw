import { expect } from "@playwright/test";
import { readApiResult, standaloneHostTest } from "./standalone-host";

standaloneHostTest(
  "ConfigurationTransfer_SelectionAndPassword_ProtectsCredentials",
  async ({ page, standaloneHost }) => {
    const yaml = `apiVersion: agw/v1
kind: Configuration
roots: [{kind: Agent, key: reviewer}, {kind: Agent, key: writer}]
providers:
  - key: team
    name: review-provider
    providerType: OpenAIResponses
    endpoint: https://example.com/v1
    authConfigs: [{authType: ApiKey, secretRef: review-key}]
models:
  - {key: model, name: review-model, maxContextWindowTokens: 8192, maxOutputTokens: 1024}
modelProviders:
  - {key: binding, modelRef: model, providerRef: team}
agents:
  - {key: reviewer, name: transfer-reviewer, displayName: Reviewer, modelProviderRef: binding}
  - {key: writer, name: transfer-writer, displayName: Writer, modelProviderRef: binding, skillRefs: [guide]}
skills:
  - {key: guide, name: remote-guide, kind: Remote, remoteUrl: https://unreachable.invalid/guide}`;
    await page.goto("/import-export/");
    const upload = async (buffer: Buffer) => {
      await page.getByRole("tab", { name: "Import", exact: true }).click();
      await page
        .getByLabel("YAML file")
        .setInputFiles({ name: "config.yaml", mimeType: "application/yaml", buffer });
    };
    await upload(Buffer.from(yaml));
    const checkbox = (name: string) => page.getByRole("checkbox", { name, exact: true });
    await expect(checkbox("remote-guide")).toBeChecked();
    await checkbox("transfer-writer").click();
    await expect(checkbox("remote-guide")).not.toBeChecked();
    await expect(checkbox("review-provider")).toBeChecked();
    const confirm = page.getByRole("button", { name: "Confirm import" });
    await expect(confirm).toBeDisabled();
    await page.getByLabel("Credential · review-key").fill("private-test-value");
    await page.getByRole("button", { name: "Review changes" }).click();
    await confirm.click();
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Import complete" })).toBeVisible();
    const stored = await readApiResult<Array<{ name: string }>>(
      await page.request.get(`${standaloneHost.origin}/api/agents`),
    );
    expect(
      stored.filter((agent) => agent.name.startsWith("transfer-")).map((agent) => agent.name),
    ).toEqual(["transfer-reviewer"]);
    await page.getByRole("tab", { name: "Export", exact: true }).click();
    const reviewer = checkbox("transfer-reviewer");
    await expect(reviewer).toBeVisible();
    const previewPath = "**/api/config-transfer/export-preview";
    await page.context().route(
      previewPath,
      async (route) => {
        expect(await reviewer.isEnabled()).toBe(true);
        await route.fallback();
      },
      { times: 1 },
    );
    const cleared = page.waitForResponse(previewPath);
    await page.getByRole("button", { name: "Clear Agents" }).click();
    await cleared;
    await reviewer.click();
    await expect(reviewer).toBeChecked();
    await expect(checkbox("review-provider")).toBeChecked();
    await expect(checkbox("transfer-writer")).toHaveCount(0);
    await page.getByRole("button", { name: "Review export" }).click();
    await checkbox("Include encrypted credentials").click();
    await page.getByLabel("Password", { exact: true }).fill("test-password");
    const download = page.getByRole("button", { name: "Download YAML" });
    await expect(download).toBeDisabled();
    await page.getByLabel("Confirm password").fill("test-password");
    const pending = page.waitForEvent("download");
    await download.click();
    const stream = await (await pending).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const encrypted = Buffer.concat(chunks);
    expect(encrypted.toString()).toContain("encryptedSecrets");
    expect(encrypted.toString()).not.toContain("private-test-value");
    await upload(encrypted);
    await expect(page.getByLabel("YAML password")).toBeVisible();
    await expect(confirm).toBeDisabled();
    await page.getByLabel("YAML password").fill("test-password");
    await page.getByRole("button", { name: "Review changes" }).click();
    await expect(confirm).toBeEnabled();
  },
);

standaloneHostTest(
  "ConfigurationExportAndImport_QuickExportAndReuseOrRename",
  async ({ page, standaloneHost }) => {
    const { origin } = standaloneHost;
    const { requestToken } = await readApiResult<{ requestToken: string }>(
      await page.request.get(`${origin}/api/auth/antiforgery`),
    );
    await readApiResult(
      await page.request.post(`${origin}/api/agents`, {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: {
          name: "code-reviewer",
          displayName: "Code reviewer",
          description: "",
          systemPrompt: "",
          type: 1,
          externalAgentKind: 2,
        },
      }),
    );
    const originalAgents = await readApiResult<Array<{ name: string }>>(
      await page.request.get(`${origin}/api/agents`),
    );

    await page.goto("/agents/");
    await page.getByRole("link", { name: "Export code-reviewer" }).click();
    await expect(page.getByRole("heading", { name: "Import & Export" })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "code-reviewer" })).toBeChecked();
    await page.getByRole("button", { name: "Review export" }).click();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download YAML" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^agw-config-\d{8}\.yaml$/);
    const stream = await download.createReadStream();
    expect(stream).toBeTruthy();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const yaml = Buffer.concat(chunks);
    expect(yaml.toString()).toContain("agw/v1");

    await page.getByRole("tab", { name: "Import" }).click();
    await page
      .getByLabel("YAML file")
      .setInputFiles({ name: "config.yaml", mimeType: "application/yaml", buffer: yaml });
    await expect(page.getByRole("button", { name: "Confirm import" })).toBeEnabled();
    await page.getByRole("button", { name: "Confirm import" }).click();
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Confirm import" }).click();
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Import complete" })).toBeVisible();
    await expect(page.getByText("code-reviewer · Reuse existing")).toBeVisible();

    await page.getByRole("button", { name: "Import another file" }).click();
    await page
      .getByLabel("YAML file")
      .setInputFiles({ name: "config.yaml", mimeType: "application/yaml", buffer: yaml });
    await page.getByRole("button", { name: "Create with new names (1)" }).click();
    await expect(page.getByRole("textbox", { name: "New name for code-reviewer" })).toHaveValue(
      "code-reviewer Copy",
    );
    await page
      .getByRole("textbox", { name: "New name for code-reviewer" })
      .fill("code-reviewer-copy");
    await expect(page.getByRole("button", { name: "Confirm import" })).toBeDisabled();
    await page.getByRole("button", { name: "Review changes" }).click();
    await expect(page.getByRole("button", { name: "Confirm import" })).toBeEnabled();
    await page.getByRole("button", { name: "Confirm import" }).click();
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Import complete" })).toBeVisible();
    const agents = await readApiResult<Array<{ name: string }>>(
      await page.request.get(`${origin}/api/agents`),
    );
    expect(agents.map((agent) => agent.name).sort()).toEqual(
      [...originalAgents.map((agent) => agent.name), "code-reviewer-copy"].sort(),
    );
  },
);
