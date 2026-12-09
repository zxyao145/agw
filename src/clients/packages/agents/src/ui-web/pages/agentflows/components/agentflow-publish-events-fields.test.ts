import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import type { ModelProviderDto } from "../../../../types/agentflow";
import { createPublishEventsConfig, setPublishEventsFixedValue } from "./agentflow-publish-events";

const { React, act, fireEvent, render, screen } = await setupDomEnvironment();
const { AgentflowPublishEventsFields } = await import("./agentflow-publish-events-fields");

const modelProviders: ModelProviderDto[] = [
  {
    id: "model-provider-1",
    modelId: "model-1",
    providerId: "provider-1",
    providerName: "Sample provider",
    providerType: "openai",
    modelName: "Sample model",
  },
  {
    id: "model-provider-2",
    modelId: "model-1",
    providerId: "provider-2",
    providerName: "Secondary provider",
    providerType: "openai",
    modelName: "Sample model",
  },
];

async function renderFields(context: TestContext) {
  let currentConfig = createPublishEventsConfig();
  let currentDraftProblems: Record<string, string> = {};
  function Harness() {
    const [config, setConfig] = React.useState(createPublishEventsConfig);
    const [nodeId, setNodeId] = React.useState("publish-events");
    const [draftProblems, setDraftProblems] = React.useState<Record<string, string>>({});
    const onDraftProblemChange = React.useCallback((field: string, message: string | null) => {
      setDraftProblems((current) => {
        const next = { ...current };
        if (message) next[field] = message;
        else delete next[field];
        return next;
      });
    }, []);
    currentConfig = config;
    currentDraftProblems = draftProblems;
    return React.createElement(
      "div",
      null,
      React.createElement(
        "button",
        { type: "button", onClick: () => setNodeId("another-node") },
        "Switch node",
      ),
      React.createElement(
        "button",
        {
          type: "button",
          onClick: () =>
            setConfig((current) => setPublishEventsFixedValue(current, "data", { restored: true })),
        },
        "Restore data",
      ),
      React.createElement(AgentflowPublishEventsFields, {
        config,
        modelProviders,
        nodeId,
        onChange: setConfig,
        onDraftProblemChange,
        commitHistoryGroup: () => {},
      }),
      React.createElement("output", { "data-testid": "config" }, JSON.stringify(config)),
      React.createElement(
        "output",
        { "data-testid": "draft-problems" },
        JSON.stringify(draftProblems),
      ),
    );
  }

  const view = render(React.createElement(Harness));
  context.after(() => view.unmount());
  return {
    currentConfig: () => currentConfig,
    currentDraftProblems: () => currentDraftProblems,
  };
}

test("fixed JSON supports arrays and numbers while generated fields reveal model controls", async (context) => {
  const { currentConfig, currentDraftProblems } = await renderFields(context);
  assert.equal(screen.queryByRole("combobox", { name: /Generation model/ }), null);
  assert.ok(screen.getByText("Publishes one event with the configured values."));
  assert.equal(
    screen.getByLabelText("Event type mode").querySelector('option[value="omitted"]'),
    null,
  );

  await act(async () => {
    fireEvent.change(screen.getByLabelText("Data mode"), { target: { value: "fixed" } });
  });
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Fixed Data JSON"), { target: { value: "{" } });
  });
  assert.ok(currentDraftProblems().data);
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Data mode"), { target: { value: "omitted" } });
  });
  assert.equal(currentDraftProblems().data, undefined);
  assert.equal(screen.queryByLabelText("Fixed Data JSON"), null);
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Data mode"), { target: { value: "fixed" } });
  });
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Fixed Data JSON"), { target: { value: '[1, "two"]' } });
  });
  assert.deepEqual(currentConfig().fixedFields.data, [1, "two"]);

  await act(async () => {
    fireEvent.change(screen.getByLabelText("Fixed Data JSON"), { target: { value: "42" } });
  });
  assert.equal(currentConfig().fixedFields.data, 42);

  await act(async () => {
    fireEvent.change(screen.getByLabelText("Subject mode"), { target: { value: "generated" } });
  });
  const model = screen.getByRole("combobox", { name: /Generation model/ });
  assert.equal(model.getAttribute("aria-required"), "true");
  assert.equal(model.textContent, "Select a model");
  assert.ok(screen.getByLabelText("Instructions"));
  assert.ok(
    screen.getByText("The model can return 0–20 events. An empty batch continues the flow."),
  );
  assert.equal(currentConfig().generatedFields[0], "subject");
});

test("generation model search distinguishes providers for the same model", async (context) => {
  const { currentConfig } = await renderFields(context);
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Subject mode"), { target: { value: "generated" } });
  });
  const model = screen.getByRole("combobox", { name: /Generation model/ });
  await act(async () => {
    fireEvent.click(model);
  });
  const search = await screen.findByLabelText("Search models or providers...");
  const firstOption = "Sample model(Sample provider)";
  const secondOption = "Sample model(Secondary provider)";
  assert.ok(screen.getByRole("option", { name: firstOption }));
  assert.ok(screen.getByRole("option", { name: secondOption }));

  await act(async () => {
    fireEvent.change(search, { target: { value: "secondary" } });
  });
  assert.equal(screen.queryByRole("option", { name: firstOption }), null);
  await act(async () => {
    fireEvent.click(screen.getByRole("option", { name: secondOption }));
  });
  assert.equal(currentConfig().modelProviderId, "model-provider-2");
  assert.equal(model.textContent, secondOption);

  await act(async () => {
    fireEvent.click(model);
  });
  const clearSelection = await screen.findByRole("button", { name: "Clear selection" });
  await act(async () => {
    fireEvent.click(clearSelection);
  });
  assert.equal(currentConfig().modelProviderId, null);
  assert.equal(model.textContent, "Select a model");
});

test("invalid fixed JSON remains in the editor and reports a validation message", async (context) => {
  const { currentDraftProblems } = await renderFields(context);
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Data mode"), { target: { value: "fixed" } });
  });
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Fixed Data JSON"), { target: { value: "{" } });
  });
  assert.ok(screen.getByText("Enter valid JSON."));
  assert.ok(currentDraftProblems().data);
  assert.equal((screen.getByLabelText("Fixed Data JSON") as HTMLTextAreaElement).value, "{");

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Switch node" }));
  });
  assert.equal(currentDraftProblems().data, undefined);
  assert.equal(screen.queryByText("Enter valid JSON."), null);
});

test("restoring the node value clears an invalid JSON draft", async (context) => {
  const { currentDraftProblems } = await renderFields(context);
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Data mode"), { target: { value: "fixed" } });
  });
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Fixed Data JSON"), { target: { value: "{" } });
  });
  assert.ok(currentDraftProblems().data);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Restore data" }));
  });

  assert.equal(currentDraftProblems().data, undefined);
  assert.equal(screen.queryByRole("alert"), null);
  assert.equal(
    (screen.getByLabelText("Fixed Data JSON") as HTMLTextAreaElement).value,
    JSON.stringify({ restored: true }, null, 2),
  );
});
