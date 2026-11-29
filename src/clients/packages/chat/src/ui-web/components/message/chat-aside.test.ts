import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_TOKEN_USAGE } from "@agw/api";
import { setupDomEnvironment } from "@agw/test-harness";

const { React, act, fireEvent, render, screen, waitFor } = await setupDomEnvironment();
const { TooltipProvider } = await import("@agw/components");
const { ChatAside } = await import("./chat-aside.tsx");

test("todo card shows the current items and completion count", () => {
  render(
    React.createElement(ChatAside, {
      usage: EMPTY_TOKEN_USAGE,
      agentflow: null,
      todos: [
        { id: 1, title: "Done", isComplete: true },
        { id: 2, title: "Current", isComplete: false },
      ],
    }),
  );

  assert.ok(screen.getByRole("region", { name: "Current turn todos" }));
  assert.ok(screen.getByText("1/2"));
  assert.ok(screen.getByText("Current"));
});

test("todo card stays hidden for an empty snapshot", () => {
  render(
    React.createElement(ChatAside, {
      usage: EMPTY_TOKEN_USAGE,
      agentflow: null,
      todos: [],
    }),
  );

  assert.equal(screen.queryByRole("region", { name: "Current turn todos" }), null);
});

test("todo description appears in a tooltip when its title receives focus", async () => {
  render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(ChatAside, {
        usage: EMPTY_TOKEN_USAGE,
        agentflow: null,
        todos: [
          {
            id: "todo-1",
            title: "Build the project",
            description: "Run dotnet build",
            isComplete: false,
          },
        ],
      }),
    ),
  );

  assert.equal(screen.queryByText("Run dotnet build"), null);

  await act(async () => {
    fireEvent.focus(screen.getByText("Build the project"));
  });

  await waitFor(() => {
    assert.match(screen.getByRole("tooltip").textContent ?? "", /Run dotnet build/);
  });
});
