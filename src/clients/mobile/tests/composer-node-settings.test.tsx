import { fireEvent, render } from "@testing-library/react-native";
import React from "react";

import type { NativeAgentNodeCapability, NativeChatBindings } from "@agw/chat-native/provider";
import { NativeChatComposer } from "@agw/chat-native/composer";
import { NativeChatProvider } from "@agw/chat-native/provider";

jest.mock("expo-image", () => ({ Image: () => null }));
jest.mock("lucide-react-native", () => {
  const Icon = () => null;
  return {
    ArrowDown: Icon,
    ArrowUp: Icon,
    ChevronDown: Icon,
    ImagePlus: Icon,
    Lightbulb: Icon,
    Plus: Icon,
    ShieldAlert: Icon,
    Sparkles: Icon,
    Square: Icon,
    Wrench: Icon,
    X: Icon,
  };
});

const agentNodes: NativeAgentNodeCapability[] = [
  {
    nodePath: "writer",
    nodeName: "Writer",
    agentId: "agent-writer",
    supportsMode: true,
    defaultMode: "execute",
    receivesTurnInput: true,
    supportedPermissionModes: ["fullAccess", "alwaysAsk", "allowSameArguments"],
    supportsNoTools: true,
    reason: null,
  },
  {
    nodePath: "coder",
    nodeName: "Coder",
    agentId: "agent-coder",
    supportsMode: false,
    defaultMode: null,
    receivesTurnInput: false,
    supportedPermissionModes: ["fullAccess"],
    supportsNoTools: false,
    reason: "This engine supports Full access only.",
  },
];

function createBindings(overrides: Partial<NativeChatBindings> = {}): NativeChatBindings {
  const selectedTarget = { id: "flow-1", label: "Flow", type: "agentflow" as const };
  return {
    projects: [],
    conversations: [],
    targets: [selectedTarget],
    selectedProjectId: "project-1",
    selectedDirectoryId: null,
    selectedConversationId: null,
    readyConversationId: "conversation-1",
    selectedTargetValue: "agentflow:flow-1",
    selectedTarget,
    selectedProject: null,
    permissionMode: "fullAccess",
    activePermissionMode: null,
    permissionChangePending: false,
    supportedPermissionModes: ["fullAccess"],
    permissionReason: null,
    permissionUnavailable: null,
    agentMode: "execute",
    commandSource: { mode: "unsupported" },
    agentSuggestions: [],
    agentSuggestionGroups: [],
    agentNodes,
    nodeModes: [
      {
        agentflowId: "old-flow",
        conversationId: "conversation-1",
        nodePath: "writer",
        nodeName: "Writer",
        agentId: "agent-writer",
        mode: "plan",
        pending: true,
      },
    ],
    nodePermissionModes: [
      {
        agentflowId: "old-flow",
        nodePath: "writer",
        agentId: "agent-writer",
        permissionMode: "alwaysAsk",
      },
    ],
    pendingInteractions: [],
    activeReplyInteractionId: null,
    secretQuestionsByCallId: {},
    supportsAgentMode: false,
    isSuggestionsLoading: false,
    suggestionsError: null,
    isHistoryLoading: false,
    isHistoryLoadingMore: false,
    isHistoryLoadMoreError: false,
    isHistoryRefreshError: false,
    historyError: null,
    hasMoreConversations: false,
    isExecuting: false,
    filesService: null,
    selectTarget() {},
    selectProject() {},
    selectConversation() {},
    setPermissionMode() {},
    setAgentMode() {},
    setNodeMode: jest.fn(),
    setNodePermissionMode: jest.fn(),
    sendMessage: async () => undefined,
    stopExecution() {},
    submitHumanResponse: async () => true,
    setActiveReplyInteractionId() {},
    renameConversation: async () => undefined,
    deleteConversation: async () => undefined,
    refreshConversations: async () => undefined,
    loadMoreConversations: async () => undefined,
    ...overrides,
  };
}

async function renderSettings(bindings = createBindings()) {
  return await render(
    <NativeChatProvider bindings={bindings}>
      <NativeChatComposer safeBottom={0} />
    </NativeChatProvider>,
  );
}

test("node setting menus use the selected flow and save mode and permission by node", async () => {
  const bindings = createBindings();
  const view = await renderSettings(bindings);
  await fireEvent.press(view.getByLabelText("Add"));

  expect(view.getByText("Node mode · Execute")).toBeTruthy();
  expect(view.getByText("Tool permission · Follow Turn · Full access")).toBeTruthy();
  await fireEvent.press(view.getByLabelText("Node mode for Writer"));
  await fireEvent.press(view.getByText("Plan"));
  expect(bindings.setNodeMode).toHaveBeenCalledWith("writer", "agent-writer", "plan");

  await fireEvent.press(view.getByLabelText("Node tool permission for Writer"));
  await fireEvent.press(view.getByText("Follow Turn · Full access"));
  expect(bindings.setNodePermissionMode).toHaveBeenCalledWith("writer", "agent-writer", null);
});

test("a node with one supported permission shows its reason without a permission menu", async () => {
  const view = await renderSettings();
  await fireEvent.press(view.getByLabelText("Add"));

  expect(view.getByText("Tool permission · Full access")).toBeTruthy();
  expect(view.getByText("This engine supports Full access only.")).toBeTruthy();
  expect(view.queryByLabelText("Node tool permission for Coder")).toBeNull();
});
