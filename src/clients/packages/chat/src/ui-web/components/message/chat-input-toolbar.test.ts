import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import type { AgentCommandSuggestion, CommandSource } from "../../../lib/chat/search-command";
import type { AgentMode, PermissionMode } from "@agw/chat-runtime";
import type { ExtensionMenuItem } from "./chat-extension-types";
import type { AgentflowNodePermissionMode } from "@agw/execution-core";
import type {
  AgentNodeCapability,
  AgentSuggestionGroup,
  NodeModeState,
} from "./chat-input-toolbar";

const { React, act, fireEvent, render, screen } = await setupDomEnvironment();
const { ChatInputToolbar } = await import("./chat-input-toolbar.tsx");

const modeCommand: AgentCommandSuggestion = { text: "/mode_set", kind: "tool", description: "" };
const skillCommand: AgentCommandSuggestion = {
  text: "/review",
  kind: "skill",
  description: "Review the current diff",
};
const toolCommand: AgentCommandSuggestion = {
  text: "/search",
  kind: "tool",
  description: "Search the workspace",
};

function systemSource(suggestions: AgentCommandSuggestion[]): CommandSource {
  return { mode: "system", suggestions } as CommandSource;
}

type ToolbarOptions = {
  commandSource?: CommandSource;
  agentMode?: AgentMode;
  permissionMode?: PermissionMode;
  activePermissionMode?: PermissionMode | null;
  permissionChangePending?: boolean;
  supportedPermissionModes?: readonly PermissionMode[];
  permissionReason?: string;
  permissionUnavailable?: string;
  isExecuting?: boolean;
  isTransitioning?: boolean;
  commands?: string[];
  permissionModes?: PermissionMode[];
  agentModes?: AgentMode[];
  composerActions?: ExtensionMenuItem<Record<string, never>>[];
  agentflowId?: string;
  agentNodes?: AgentNodeCapability[];
  nodeModes?: NodeModeState[];
  nodePermissionModes?: AgentflowNodePermissionMode[];
  suggestionGroups?: AgentSuggestionGroup[];
  nodeModeChanges?: { nodePath: string; agentId: string; mode: AgentMode }[];
  nodePermissionChanges?: {
    agentflowId: string;
    nodePath: string;
    agentId: string;
    permissionMode: PermissionMode | null;
  }[];
};

function renderToolbar(options: ToolbarOptions = {}) {
  return render(
    React.createElement(ChatInputToolbar, {
      commandSource:
        options.commandSource ?? systemSource([modeCommand, skillCommand, toolCommand]),
      isExecuting: options.isExecuting ?? false,
      isTransitioning: options.isTransitioning ?? false,
      permissionMode: options.permissionMode ?? "alwaysAsk",
      activePermissionMode: options.activePermissionMode,
      permissionChangePending: options.permissionChangePending,
      supportedPermissionModes: options.supportedPermissionModes,
      permissionReason: options.permissionReason,
      permissionUnavailable: options.permissionUnavailable,
      agentMode: options.agentMode ?? "execute",
      onCommandSelect: (command: string) => options.commands?.push(command),
      onPermissionModeChange: (mode: PermissionMode) => options.permissionModes?.push(mode),
      onAgentModeChange: (mode: AgentMode) => options.agentModes?.push(mode),
      composerActions: options.composerActions,
      agentflowId: options.agentflowId,
      agentNodes: options.agentNodes,
      nodeModes: options.nodeModes,
      nodePermissionModes: options.nodePermissionModes,
      suggestionGroups: options.suggestionGroups,
      onNodeModeChange: (nodePath: string, agentId: string, mode: AgentMode) =>
        options.nodeModeChanges?.push({ nodePath, agentId, mode }),
      onNodePermissionModeChange: (
        agentflowId: string,
        nodePath: string,
        agentId: string,
        permissionMode: PermissionMode | null,
      ) => options.nodePermissionChanges?.push({ agentflowId, nodePath, agentId, permissionMode }),
    }),
  );
}

async function openAddMenu() {
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Add" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
  });
  return screen.findByRole("menu");
}

async function openPermissionMenu() {
  await act(async () => {
    fireEvent.click(screen.getByRole("combobox", { name: "Tool permission mode" }));
  });
  return screen.findByRole("listbox");
}

async function openNodePermissionMenu() {
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Node permission modes" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
  });
  return screen.findByRole("menu");
}

test("the Add menu groups plan mode, skills, and tools", async () => {
  renderToolbar();
  await openAddMenu();

  assert.ok(screen.getByText("Plan mode"));
  assert.ok(screen.getByText("Skills"));
  assert.ok(screen.getByText("Tools"));
  assert.ok(screen.getByText("/review"));
  assert.ok(screen.getByText("/search"));
});

test("composer actions follow Skills and Tools as the Extensions group", async () => {
  const selections: Record<string, never>[] = [];
  renderToolbar({
    composerActions: [
      {
        id: "extension:snippet",
        title: "Insert snippet",
        icon: null,
        onSelect: (args) => selections.push(args),
      },
    ],
  });
  const menu = await openAddMenu();

  assert.deepEqual(
    Array.from(menu.querySelectorAll('[data-slot="dropdown-menu-label"]'), (label) =>
      label.textContent?.trim(),
    ),
    ["Add", "Skills", "Tools", "Extensions"],
  );
  await act(async () => {
    fireEvent.click(screen.getByText("Insert snippet"));
  });
  assert.deepEqual(selections, [{}]);
});

test("composer actions alone replace the empty-menu notice", async () => {
  renderToolbar({
    commandSource: { mode: "agent", suggestions: [] } as unknown as CommandSource,
    composerActions: [
      { id: "extension:snippet", title: "Insert snippet", icon: null, onSelect() {} },
    ],
  });
  await openAddMenu();

  assert.ok(screen.getByText("Insert snippet"));
  assert.equal(screen.queryByText("No actions are available for this target."), null);
});

test("without composer actions the Add menu has no Extensions group", async () => {
  renderToolbar();
  const menu = await openAddMenu();

  assert.equal(menu.textContent?.includes("Extensions"), false);
});

test("mode commands stay out of the tool list", async () => {
  renderToolbar({
    commandSource: systemSource([
      modeCommand,
      { text: "/mode_get", kind: "tool", description: "" },
      toolCommand,
    ]),
  });
  await openAddMenu();

  assert.equal(screen.queryByText("/mode_set"), null);
  assert.equal(screen.queryByText("/mode_get"), null);
  assert.ok(screen.getByText("/search"));
});

test("selecting a capability reports its command", async () => {
  const commands: string[] = [];
  renderToolbar({ commands });
  await openAddMenu();

  await act(async () => {
    fireEvent.click(screen.getByText("/review"));
  });

  assert.deepEqual(commands, ["/review"]);
});

test("node mode options are shown per supported node with pending state", async () => {
  const nodeModeChanges: NonNullable<ToolbarOptions["nodeModeChanges"]> = [];
  renderToolbar({
    agentflowId: "flow-a",
    agentNodes: [
      {
        agentId: "agent-writer",
        nodePath: "writer",
        nodeName: "Writer",
        supportsMode: true,
        defaultMode: "execute",
        supportedPermissionModes: ["alwaysAsk"],
      },
      {
        agentId: "agent-reviewer",
        nodePath: "reviewer",
        nodeName: "Reviewer",
        supportsMode: false,
        defaultMode: "execute",
        supportedPermissionModes: ["fullAccess"],
      },
    ],
    nodeModes: [{ nodePath: "writer", mode: "plan", pending: true }],
    nodeModeChanges,
  });
  await openAddMenu();

  assert.ok(screen.getByText("Node mode"));
  assert.ok(screen.getByText("Writer"));
  assert.ok(screen.getByText("Plan · Next execution"));
  assert.equal(screen.queryByText("Reviewer"), null);
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: /Writer/ }));
  });
  assert.deepEqual(nodeModeChanges, [
    { nodePath: "writer", agentId: "agent-writer", mode: "execute" },
  ]);
});

test("node permission options include Follow Turn and explain fixed modes", async () => {
  const nodePermissionChanges: NonNullable<ToolbarOptions["nodePermissionChanges"]> = [];
  renderToolbar({
    agentflowId: "flow-a",
    agentNodes: [
      {
        agentId: "agent-writer",
        nodePath: "writer",
        nodeName: "Writer",
        supportsMode: false,
        defaultMode: "execute",
        supportedPermissionModes: ["alwaysAsk", "allowSameArguments"],
      },
      {
        agentId: "agent-codex",
        nodePath: "codex",
        nodeName: "Codex",
        supportsMode: false,
        defaultMode: "execute",
        supportedPermissionModes: ["fullAccess"],
        reason: "Codex requires full access.",
      },
    ],
    nodePermissionModes: [
      {
        agentflowId: "flow-b",
        nodePath: "writer",
        agentId: "agent-writer",
        permissionMode: "allowSameArguments",
      },
    ],
    nodePermissionChanges,
  });
  await openNodePermissionMenu();

  assert.ok(screen.getByText("Follow Turn · Always ask"));
  assert.ok(screen.getByText("Codex requires full access."));
  assert.ok(screen.getByText("Full access"));
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Follow Turn/ }));
  });
  assert.deepEqual(nodePermissionChanges, [
    {
      agentflowId: "flow-a",
      nodePath: "writer",
      agentId: "agent-writer",
      permissionMode: null,
    },
  ]);
});

test("suggestion capabilities are grouped by Agentflow node", async () => {
  renderToolbar({
    suggestionGroups: [
      {
        nodeName: "Writer",
        commandSource: systemSource([skillCommand]),
      },
      {
        nodeName: "Reviewer",
        commandSource: systemSource([toolCommand]),
      },
    ],
  });
  await openAddMenu();

  assert.ok(screen.getByText("Writer"));
  assert.ok(screen.getByText("Reviewer"));
  assert.ok(screen.getByText("/review"));
  assert.ok(screen.getByText("/search"));
});

test("plan mode toggles from the Add menu", async () => {
  const agentModes: AgentMode[] = [];
  const view = renderToolbar({ agentModes, agentMode: "execute" });
  await openAddMenu();
  assert.ok(screen.getByText("Turn plan mode on"));

  await act(async () => {
    fireEvent.click(screen.getByText("Plan mode"));
  });
  assert.deepEqual(agentModes, ["plan"]);
  view.unmount();

  renderToolbar({ agentModes, agentMode: "plan" });
  await openAddMenu();
  assert.ok(screen.getByText("Turn plan mode off"));
});

test("a target without capabilities says so", async () => {
  renderToolbar({ commandSource: { mode: "agent", suggestions: [] } as unknown as CommandSource });
  await openAddMenu();

  assert.ok(screen.getByText("No actions are available for this target."));
  assert.equal(screen.queryByText("Plan mode"), null);
});

test("the permission control shows the current mode and offers all three", async () => {
  renderToolbar({ permissionMode: "fullAccess" });

  assert.ok(screen.getByRole("combobox", { name: "Tool permission mode" }));
  assert.ok(screen.getByText("Full access"));
  await openPermissionMenu();

  assert.deepEqual(
    screen.getAllByRole("option").map((option) => option.textContent),
    ["Full access", "Always ask", "Allow same arguments"],
  );
});

test("choosing a supported permission mode reports it", async () => {
  const permissionModes: PermissionMode[] = [];
  renderToolbar({ permissionModes });
  await openPermissionMenu();
  const option = screen.getByRole("option", { name: "Full access" });

  await act(async () => {
    fireEvent.click(option);
  });

  assert.deepEqual(permissionModes, ["fullAccess"]);
});

test("an unsupported permission mode cannot be chosen", async () => {
  const permissionModes: PermissionMode[] = [];
  renderToolbar({ permissionModes, supportedPermissionModes: ["fullAccess"] });
  await openPermissionMenu();

  const option = screen.getByRole("option", { name: "Always ask" });
  assert.equal(option.getAttribute("aria-disabled"), "true");
  await act(async () => {
    fireEvent.click(option);
  });

  assert.deepEqual(permissionModes, []);
});

test("a pending permission change announces the current and next turn modes", () => {
  renderToolbar({
    permissionMode: "fullAccess",
    activePermissionMode: "alwaysAsk",
    permissionChangePending: true,
  });

  assert.match(
    screen.getByRole("status").textContent ?? "",
    /Current: Always ask · Next turn: Full access/,
  );
});

test("an unavailable permission control explains why", () => {
  renderToolbar({ permissionUnavailable: "Codex supports full access only" });

  assert.ok(screen.getByText("Codex supports full access only"));
});

test("a transition blocks the permission control", () => {
  renderToolbar({ isTransitioning: true });

  assert.equal(
    screen.getByRole("combobox", { name: "Tool permission mode" }).hasAttribute("disabled"),
    true,
  );
});

test("a running execution keeps the permission control usable", () => {
  renderToolbar({ isExecuting: true });

  assert.equal(
    screen.getByRole("combobox", { name: "Tool permission mode" }).hasAttribute("disabled"),
    false,
  );
});

test("plan mode shows a status chip that turns it off", () => {
  const agentModes: AgentMode[] = [];
  renderToolbar({ agentModes, agentMode: "plan" });

  assert.ok(screen.getByText("Plan"));
  fireEvent.click(screen.getByRole("button", { name: "Turn plan mode off" }));

  assert.deepEqual(agentModes, ["execute"]);
});

test("execute mode shows no plan status chip", () => {
  renderToolbar({ agentMode: "execute" });

  assert.equal(screen.queryByRole("button", { name: "Turn plan mode off" }), null);
});
