import { expect } from "@playwright/test";
import {
  agentflowTest,
  agentNames,
  canvasNode,
  createFlow,
  graphEdge,
  openEditor,
  readFlow,
  sequentialDefinition,
} from "./agentflow-editor-fixture";
import { readApiResult } from "./standalone-host";

agentflowTest.skip(
  ({ viewport }) => !!viewport && viewport.width < 600,
  "Requires the editor's desktop viewport.",
);

agentflowTest(
  "AgentflowInspector_ChangesAgent_PreservesCustomNameAndUpdatesSyncedName",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    await createFlow(
      page,
      standaloneHost.origin,
      requestToken,
      "Reference editor",
      sequentialDefinition(agentIds[0]),
    );
    const dialog = await openEditor(page, "Reference editor");
    await canvasNode(dialog, "Draft").click();
    const inspector = dialog.locator("aside").filter({ hasText: "Outgoing" });
    const name = inspector.getByRole("textbox", { name: "Name", exact: true });
    const selectAgent = async (agentName: string) => {
      await inspector.getByRole("combobox", { name: "Agent", exact: true }).click();
      await page.getByRole("option").filter({ hasText: agentName }).click();
    };

    await selectAgent(agentNames[1]);
    await expect(name).toHaveValue("Draft");
    await name.fill(agentNames[1]);
    await selectAgent(agentNames[0]);
    await expect(name).toHaveValue(agentNames[0]);
  },
);

agentflowTest(
  "AgentflowInspector_ConditionChanges_UndoesEachEditSeparately",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    await createFlow(
      page,
      standaloneHost.origin,
      requestToken,
      "Condition history",
      sequentialDefinition(agentIds[0]),
    );
    const dialog = await openEditor(page, "Condition history");
    await canvasNode(dialog, "Draft").click();
    const inspector = dialog.locator("aside");
    const add = inspector.getByRole("button", { name: "Add condition" }).first();
    const value = inspector.getByRole("textbox", { name: "Condition value" });
    const undo = dialog.getByRole("button", { name: "Undo", exact: true });

    await add.click();
    await value.fill("reviewed");
    await inspector.getByRole("button", { name: "Remove condition" }).click();
    await expect(value).toHaveCount(0);
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(value).toHaveValue("reviewed");
    await undo.click();
    await expect(value).toHaveValue("");
    await undo.click();
    await expect(value).toHaveCount(0);
  },
);

agentflowTest(
  "AgentflowEditor_ValidationFails_ShowsRetryBeforeSaving",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    await createFlow(
      page,
      standaloneHost.origin,
      requestToken,
      "Validation recovery",
      sequentialDefinition(agentIds[0]),
    );
    const dialog = await openEditor(page, "Validation recovery");
    await expect(dialog.getByRole("button", { name: "No problems", exact: true })).toBeVisible();
    const routePattern = "**/api/agentflows/validate";
    await page.route(routePattern, (route) => route.abort());
    await dialog.getByRole("textbox", { name: "Agentflow name" }).fill("Updated name");
    await dialog.getByRole("textbox", { name: "Agentflow name" }).blur();
    const failed = dialog.getByRole("button", { name: "Validation failed", exact: true });
    await expect(failed).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save", exact: true })).toHaveAttribute(
      "title",
      "Retry validation before saving",
    );

    await failed.click();
    await page.unroute(routePattern);
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  },
);

agentflowTest(
  "AgentflowEditor_RunDraft_QueriesPermissionCapabilitiesForItsRevision",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    const flow = await createFlow(
      page,
      standaloneHost.origin,
      requestToken,
      "Draft permissions",
      sequentialDefinition(agentIds[0]),
    );
    const [response, dialog] = await Promise.all([
      page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/agents/permission-capabilities" &&
            url.searchParams.get("id") === flow.id
          );
        },
        { timeout: 45_000 },
      ),
      openEditor(page, "Draft permissions"),
    ]);
    await dialog.getByTitle("Run", { exact: true }).click();

    expect(new URL(response.url()).searchParams.get("agentflowRevision")).toBe("1");
    const result = await readApiResult<{ supportedPermissionModes: string[] }>(response);
    expect(result.supportedPermissionModes).toEqual(["fullAccess"]);
    await dialog.getByRole("combobox", { name: "Tool permission mode" }).click();
    await expect(page.getByRole("option", { name: "Full access" })).toBeEnabled();
    await expect(page.getByRole("option", { name: "Always ask" })).toBeDisabled();
  },
);

agentflowTest(
  "AgentflowInspector_GateWithSharedChoice_ShowsEveryEdgeAndAddsBlockMember",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    const definition = sequentialDefinition(agentIds[0]);
    definition.nodes.push(
      {
        nodeId: "review",
        name: "Review",
        kind: "humanGate",
        routingStrategy: "choice",
        position: { x: 400, y: 260 },
        humanPrompt: "Review the draft.",
        choices: [
          { choiceId: "approve", label: "Approve" },
          { choiceId: "stop", label: "Stop" },
        ],
        allowResponseText: false,
      },
      {
        nodeId: "team",
        name: "Review team",
        kind: "concurrentBlock",
        routingStrategy: "direct",
        position: { x: 720, y: 260 },
        instructions: null,
        members: [
          {
            memberId: "writer",
            kind: "agent",
            relateId: agentIds[0],
            name: agentNames[0],
            instructions: null,
            isManager: false,
          },
        ],
      },
    );
    definition.edges.splice(
      1,
      1,
      graphEdge("to-review", "draft", "review"),
      { ...graphEdge("to-output", "review", "output"), choiceId: "approve" },
      { ...graphEdge("to-team", "review", "team"), choiceId: "approve" },
    );

    await createFlow(page, standaloneHost.origin, requestToken, "Shared choice", definition);
    const dialog = await openEditor(page, "Shared choice");
    await canvasNode(dialog, "Review").click();
    const inspector = dialog.locator("aside").filter({ hasText: "Outgoing" });
    const approved = inspector.locator("div.rounded-md").filter({
      has: page.getByRole("heading", { name: "Approve", exact: true }),
    });
    await expect(approved.getByRole("button", { name: "Output", exact: true })).toBeVisible();
    await expect(approved.getByRole("button", { name: "Review team", exact: true })).toBeVisible();
    await expect(inspector.getByText("This path ends here.")).toBeVisible();

    const choices = inspector.getByRole("textbox", { name: "Choice label" });
    await inspector.getByTitle("Drag choice to reorder").last().dragTo(choices.first());
    await expect(choices.first()).toHaveValue("Stop");
    await expect(approved.getByLabel("Choice path")).toHaveCount(2);
    await expect(approved.getByLabel("Choice path").first()).toHaveValue("approve");
    await expect(approved.getByLabel("Choice path").last()).toHaveValue("approve");

    await approved.getByRole("button", { name: "Review team", exact: true }).click();
    const connection = dialog.locator("aside").filter({ hasText: "Label on the canvas" });
    await connection.getByRole("button", { name: "Review team", exact: true }).click();
    await inspector.getByRole("button", { name: "Add member", exact: true }).click();
    await page
      .locator('[data-slot="popover-content"]')
      .getByRole("button", { name: new RegExp(agentNames[1]) })
      .click();
    const member = dialog.locator("aside").filter({ hasText: "Block member" });
    await expect(member.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(
      agentNames[1],
    );
  },
);

agentflowTest(
  "AgentflowInspector_BranchWithWaitAndElse_EditsWaitConditionAndShowsElseFallback",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    const definition = sequentialDefinition(agentIds[0]);
    definition.nodes[1].routingStrategy = "switch";
    definition.nodes.push(
      {
        nodeId: "wait-target",
        name: "Wait target",
        kind: "clearMessages",
        routingStrategy: "direct",
        position: { x: 720, y: 260 },
      },
      {
        nodeId: "condition-target",
        name: "Matched branch",
        kind: "clearMessages",
        routingStrategy: "direct",
        position: { x: 720, y: 440 },
      },
      {
        nodeId: "other-target",
        name: "Other branch",
        kind: "clearMessages",
        routingStrategy: "direct",
        position: { x: 1000, y: 440 },
      },
    );
    definition.edges[1].isSwitchDefault = true;
    definition.edges.push(
      {
        ...graphEdge("to-wait", "draft", "wait-target"),
        isFanInBarrier: true,
      },
      {
        ...graphEdge("to-condition", "draft", "condition-target"),
        conditions: [{ field: "contains", value: "branch", path: "" }],
      },
      {
        ...graphEdge("to-other", "draft", "other-target"),
        switchCaseOrder: 1,
        conditions: [{ field: "contains", value: "other", path: "" }],
      },
      graphEdge("wait-to-output", "wait-target", "output"),
    );
    await createFlow(page, standaloneHost.origin, requestToken, "Wait and Else", definition);
    const dialog = await openEditor(page, "Wait and Else");
    await canvasNode(dialog, "Draft").click();
    const inspector = dialog.locator("aside").filter({ hasText: "Outgoing" });

    await inspector
      .getByTitle("Drag branch to reorder")
      .last()
      .dragTo(inspector.getByRole("button", { name: "Matched branch", exact: true }));
    await expect(
      dialog
        .locator(".react-flow__edgelabel-renderer")
        .getByText('if contains "other"', { exact: true }),
    ).toBeVisible();
    await expect(inspector.getByText("Wait target waits for this node.")).toBeVisible();
    await inspector.getByRole("button", { name: "Wait target", exact: true }).click();
    const connection = dialog.locator("aside").filter({ hasText: "Label on the canvas" });
    await expect(connection.getByPlaceholder("wait", { exact: true })).toBeVisible();
    await connection.getByRole("button", { name: "Add condition", exact: true }).click();
    await connection.getByRole("textbox", { name: "Condition value", exact: true }).fill("ready");
    await expect(
      connection.getByPlaceholder('else if contains "ready" · wait', { exact: true }),
    ).toBeVisible();
    await connection.getByRole("button", { name: "Draft", exact: true }).click();
    await inspector.getByRole("button", { name: "Output", exact: true }).click();
    await expect(connection.getByPlaceholder("else", { exact: true })).toBeVisible();
    await expect(connection.getByText("Else runs when no other branch matches.")).toBeVisible();
    await expect(connection.getByRole("button", { name: "Add condition" })).toHaveCount(0);
  },
);

agentflowTest(
  "AgentflowInspector_SearchesAndSavesManagerAndSummaryModels",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    const headers = { "X-CSRF-TOKEN": requestToken };
    const providerName = "Magentic manager provider";
    const { id: providerId } = await readApiResult<{ id: string }>(
      await page.request.post(`${standaloneHost.origin}/api/providers`, {
        headers,
        data: {
          name: providerName,
          providerType: "OllamaNative",
          endpoint: "http://127.0.0.1:11434",
          authConfigs: [],
        },
      }),
    );
    const createModelProvider = async (modelName: string) => {
      const { id: modelId } = await readApiResult<{ id: string }>(
        await page.request.post(`${standaloneHost.origin}/api/models`, {
          headers,
          data: { name: modelName, maxContextWindowTokens: 8192, maxOutputTokens: 512 },
        }),
      );
      const { id: modelProviderId } = await readApiResult<{ id: string }>(
        await page.request.post(`${standaloneHost.origin}/api/model-providers`, {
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
      return { id: modelProviderId, label: `${modelName}(${providerName})` };
    };
    const initialModelProvider = await createModelProvider("magentic-manager-initial");
    const selectedModelProvider = await createModelProvider("magentic-manager-selected");

    const definition = sequentialDefinition(agentIds[0]);
    definition.nodes[1] = {
      nodeId: "manager-team",
      kind: "magenticBlock",
      name: "Manager team",
      routingStrategy: "direct",
      position: { x: 400, y: 80 },
      instructions: "Coordinate the team.",
      members: [
        {
          memberId: "writer",
          kind: "agent",
          relateId: agentIds[0],
          name: agentNames[0],
          instructions: null,
        },
        {
          memberId: "reviewer",
          kind: "agent",
          relateId: agentIds[1],
          name: agentNames[1],
          instructions: null,
        },
      ],
      maxRounds: null,
      maxStalls: null,
      maxResets: null,
      requirePlanSignoff: null,
      managerModelProviderId: initialModelProvider.id,
      managerInstructions: "Initial manager instructions.",
    };
    definition.edges = [
      graphEdge("to-manager-team", "input", "manager-team"),
      graphEdge("manager-team-to-output", "manager-team", "output"),
    ];

    const flow = await createFlow(
      page,
      standaloneHost.origin,
      requestToken,
      "Magentic manager model",
      definition,
    );
    const dialog = await openEditor(page, "Magentic manager model");
    await canvasNode(dialog, "Manager team").getByText("Manager team", { exact: true }).click();
    const managerModel = dialog.getByRole("combobox", { name: "Manager model", exact: true });
    await expect(managerModel).toHaveText(initialModelProvider.label);
    await managerModel.click();
    const search = page.getByLabel("Search models or providers...", { exact: true });
    const initialOption = page.getByRole("option", {
      name: initialModelProvider.label,
      exact: true,
    });
    await search.fill("manager-selected");
    await expect(initialOption).toHaveCount(0);
    await page.getByRole("option", { name: selectedModelProvider.label, exact: true }).click();
    await expect(managerModel).toHaveText(selectedModelProvider.label);
    await dialog
      .getByRole("textbox", { name: "Manager instructions", exact: true })
      .fill("Select the next step and coordinate the reviewers.");

    await canvasNode(dialog, "Output").click();
    await dialog.getByRole("switch", { name: "Write a summary", exact: true }).click();
    const summaryModel = dialog.getByRole("combobox", { name: "Summary model", exact: true });
    await expect(summaryModel).toHaveText("Select a model");
    await summaryModel.click();
    await search.fill(providerName);
    await initialOption.click();
    await expect(summaryModel).toHaveText(initialModelProvider.label);

    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeEnabled();

    const savedResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === "POST" && url.pathname === "/api/agentflows/revisions";
    });
    await save.click();
    const savedResponse = await savedResponsePromise;
    const savedAgentflow = await readApiResult<{ latestRevision: number }>(savedResponse);
    const saved = await readFlow(
      page,
      standaloneHost.origin,
      flow.id,
      savedAgentflow.latestRevision,
    );
    const manager = saved.definition.nodes.find((node) => node.nodeId === "manager-team");

    expect(manager).toMatchObject({
      managerModelProviderId: selectedModelProvider.id,
      managerInstructions: "Select the next step and coordinate the reviewers.",
    });
    expect(saved.definition.nodes.find((node) => node.nodeId === "output")).toMatchObject({
      enableSummary: true,
      summaryModelProviderId: initialModelProvider.id,
    });
  },
);

agentflowTest(
  "AgentflowInspector_PublishEvents_RejectsInvalidJsonAndSavesFixedAndGeneratedFields",
  async ({ page, standaloneHost, requestToken, agentIds }) => {
    const headers = { "X-CSRF-TOKEN": requestToken };
    const providerName = "Publish Events model provider";
    const modelName = "publish-events-model";
    const { id: providerId } = await readApiResult<{ id: string }>(
      await page.request.post(`${standaloneHost.origin}/api/providers`, {
        headers,
        data: {
          name: providerName,
          providerType: "OllamaNative",
          endpoint: "http://127.0.0.1:11434",
          authConfigs: [],
        },
      }),
    );
    const { id: modelId } = await readApiResult<{ id: string }>(
      await page.request.post(`${standaloneHost.origin}/api/models`, {
        headers,
        data: { name: modelName, maxContextWindowTokens: 8192, maxOutputTokens: 512 },
      }),
    );
    const { id: modelProviderId } = await readApiResult<{ id: string }>(
      await page.request.post(`${standaloneHost.origin}/api/model-providers`, {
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

    const definition = sequentialDefinition(agentIds[0]);
    definition.nodes[1] = {
      nodeId: "publish",
      kind: "publishEvents",
      name: "Publish Events",
      routingStrategy: "direct",
      position: { x: 400, y: 80 },
      fixedFields: { type: "com.example.created", data: {} },
      generatedFields: [],
      modelProviderId: null,
      instructions: null,
    };
    definition.edges = [
      graphEdge("to-publish", "input", "publish"),
      graphEdge("publish-to-output", "publish", "output"),
    ];
    const flow = await createFlow(
      page,
      standaloneHost.origin,
      requestToken,
      "Publish Events inspector",
      definition,
    );
    const dialog = await openEditor(page, "Publish Events inspector");
    await canvasNode(dialog, "Publish Events").click();
    const inspector = dialog.locator("aside").filter({ hasText: "Outgoing" });
    const data = inspector.getByRole("textbox", { name: "Fixed Data JSON" });
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    const run = dialog.getByRole("button", { name: "Run", exact: true }).first();
    const waitForSavedRevision = () =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.request().method() === "POST" && url.pathname === "/api/agentflows/revisions"
        );
      });
    const readSavedPublishNode = async (
      response: Awaited<ReturnType<typeof waitForSavedRevision>>,
    ) => {
      const { latestRevision } = await readApiResult<{ latestRevision: number }>(response);
      const saved = await readFlow(page, standaloneHost.origin, flow.id, latestRevision);
      return saved.definition.nodes.find((node) => node.nodeId === "publish");
    };

    await data.fill('[1, "two"]');
    await data.blur();
    await expect(save).toBeEnabled();
    const fixedSavePromise = waitForSavedRevision();
    await save.click();
    const fixedNode = await readSavedPublishNode(await fixedSavePromise);
    expect(fixedNode?.fixedFields).toMatchObject({
      type: "com.example.created",
      data: [1, "two"],
    });
    expect(fixedNode?.generatedFields).toEqual([]);
    await expect(run).toBeEnabled();

    await data.fill("[3]");
    await data.blur();
    await data.fill("{");
    await expect(inspector.getByRole("alert")).toHaveText("Enter valid JSON.");
    await expect(save).toBeDisabled();
    await expect(run).toBeDisabled();

    const undo = dialog.getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(data).toHaveValue(JSON.stringify([1, "two"], null, 2));
    await expect(inspector.getByRole("alert")).toHaveCount(0);
    await expect(run).toBeEnabled();

    await data.fill('[1, "corrected"]');
    await data.blur();
    await expect(save).toBeEnabled();
    const correctedSavePromise = waitForSavedRevision();
    await save.click();
    const correctedNode = await readSavedPublishNode(await correctedSavePromise);
    expect(correctedNode?.fixedFields).toMatchObject({ data: [1, "corrected"] });

    await inspector.getByLabel("Subject mode").selectOption("generated");
    const generationModel = inspector.getByRole("combobox", {
      name: "Generation model",
      exact: true,
    });
    await generationModel.press("Enter");
    const search = page.getByLabel("Search models or providers...", { exact: true });
    await expect(search).toBeFocused();
    await search.fill(providerName);
    const modelLabel = `${modelName}(${providerName})`;
    await expect(page.getByRole("option", { name: modelLabel, exact: true })).toBeVisible();
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(generationModel).toHaveText(modelLabel);
    await inspector
      .getByRole("textbox", { name: "Instructions", exact: true })
      .fill("Generate the event subject.");
    await expect(save).toBeEnabled();
    const generatedSavePromise = waitForSavedRevision();
    await save.click();
    const generatedNode = await readSavedPublishNode(await generatedSavePromise);
    expect(generatedNode).toMatchObject({
      generatedFields: ["subject"],
      modelProviderId,
      instructions: "Generate the event subject.",
    });

    await inspector.getByLabel("Subject mode").selectOption("fixed");
    await expect(generationModel).toHaveCount(0);
    await expect(inspector.getByRole("textbox", { name: "Instructions", exact: true })).toHaveCount(
      0,
    );
    await expect(save).toBeEnabled();
    const fixedOnlySavePromise = waitForSavedRevision();
    await save.click();
    const fixedOnlyNode = await readSavedPublishNode(await fixedOnlySavePromise);
    expect(fixedOnlyNode?.generatedFields).toEqual([]);
    expect(fixedOnlyNode?.modelProviderId ?? null).toBeNull();
    expect(fixedOnlyNode?.instructions ?? null).toBeNull();

    await inspector.getByLabel("Subject mode").selectOption("generated");
    await expect(generationModel).toHaveText("Select a model");
    await expect(inspector.getByRole("textbox", { name: "Instructions", exact: true })).toHaveValue(
      "",
    );
  },
);
