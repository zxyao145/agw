import { fireEvent, render, waitFor } from "@testing-library/react-native";
import React from "react";

import type { NativeChatBindings } from "@agw/chat-native/provider";
import { NativeChatComposer } from "@agw/chat-native/composer";
import { NativeChatProvider } from "@agw/chat-native/provider";

type PendingInteraction = NativeChatBindings["pendingInteractions"][number];

jest.mock("expo-image", () => ({ Image: () => null }));
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock("expo-file-system", () => ({
  File: class {
    name = "picked.png";
    size = 12;
    type = "image/png";

    constructor(_uri: string) {}

    async base64() {
      return "AA==";
    }
  },
}));
jest.mock("lucide-react-native", () => {
  const Icon = () => null;
  return {
    ArrowDown: Icon,
    ArrowUp: Icon,
    Check: Icon,
    ChevronDown: Icon,
    ChevronRight: Icon,
    CircleHelp: Icon,
    Flag: Icon,
    ImagePlus: Icon,
    Lightbulb: Icon,
    Link: Icon,
    Plus: Icon,
    RotateCcw: Icon,
    ShieldAlert: Icon,
    ShieldCheck: Icon,
    Sparkles: Icon,
    Square: Icon,
    Wrench: Icon,
    X: Icon,
  };
});

function replyRequest(
  interactionId: string,
  nodeName?: string,
  nodePath?: string,
): PendingInteraction {
  return {
    kind: "user-input",
    interactionId,
    source: { nodeName, nodePath },
    prompt: `${nodeName ?? "Agent"} is waiting for your reply.`,
    inputKind: "reply",
    payload: { message: `Message from ${nodeName ?? "Agent"}` },
  } as PendingInteraction;
}

function createBindings(overrides: Partial<NativeChatBindings> = {}): NativeChatBindings {
  const selectedTarget = { id: "agent-1", label: "Help desk", type: "agent" as const };
  return {
    projects: [],
    conversations: [],
    targets: [selectedTarget],
    selectedProjectId: "project-1",
    selectedDirectoryId: null,
    selectedConversationId: null,
    readyConversationId: "conversation-1",
    selectedTargetValue: "agent:agent-1",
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
    agentNodes: [],
    nodeModes: [],
    nodePermissionModes: [],
    pendingInteractions: [replyRequest("reply-1")],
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
    isExecuting: true,
    filesService: null,
    selectTarget() {},
    selectProject() {},
    selectConversation() {},
    setPermissionMode() {},
    setAgentMode() {},
    setNodeMode() {},
    setNodePermissionMode() {},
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

async function renderReplyComposer(initialBindings = createBindings()) {
  const responses: unknown[] = [];
  function Harness(): React.JSX.Element {
    const [bindings, setBindings] = React.useState(initialBindings);
    const liveBindings = React.useMemo<NativeChatBindings>(
      () => ({
        ...bindings,
        submitHumanResponse: async (response) => {
          responses.push(response);
          setBindings((current) => ({
            ...current,
            pendingInteractions: current.pendingInteractions.filter(
              (interaction) => interaction.interactionId !== response.interactionId,
            ),
          }));
          return true;
        },
        setActiveReplyInteractionId: (interactionId) => {
          setBindings((current) => ({ ...current, activeReplyInteractionId: interactionId }));
        },
      }),
      [bindings],
    );
    return (
      <NativeChatProvider bindings={liveBindings}>
        <NativeChatComposer safeBottom={0} />
      </NativeChatProvider>
    );
  }
  return { view: await render(<Harness />), responses };
}

test("Agent reply mode sends text and returns to the stopped composer after answering", async () => {
  const { view, responses } = await renderReplyComposer();

  expect(view.getByText("Message from Agent")).toBeTruthy();
  expect(view.getByLabelText("Stop generating")).toBeEnabled();
  await fireEvent.changeText(view.getByLabelText("Message"), "Thanks, that works.");
  await fireEvent.press(view.getByLabelText("Reply Help desk"));

  await waitFor(() => expect(responses).toHaveLength(1));
  expect(responses[0]).toMatchObject({
    kind: "user-input",
    interactionId: "reply-1",
    cancelled: false,
    responseData: {
      input: {
        author: "$agw",
        contents: expect.arrayContaining([
          expect.objectContaining({ content: "Thanks, that works." }),
        ]),
      },
    },
  });
  expect(view.getByLabelText("Message").props.editable).toBe(false);
  expect(view.getByLabelText("Stop generating")).toBeEnabled();
});

test("Agentflow reply defaults to the oldest request, switches targets, and submits images", async () => {
  const imagePicker = jest.requireMock("expo-image-picker") as {
    launchImageLibraryAsync: jest.Mock;
  };
  imagePicker.launchImageLibraryAsync.mockResolvedValue({
    canceled: false,
    assets: [
      {
        uri: "file:///picked.png",
        fileName: "picked.png",
        fileSize: 12,
        mimeType: "image/png",
      },
    ],
  });
  const bindings = createBindings({
    selectedTarget: { id: "flow-1", label: "Flow", type: "agentflow" },
    selectedTargetValue: "agentflow:flow-1",
    pendingInteractions: [
      replyRequest("reply-writer", "Writer", "writer"),
      replyRequest("reply-reviewer", "Reviewer", "reviewer"),
    ],
  });
  const { view, responses } = await renderReplyComposer(bindings);

  expect(view.getByText("Message from Writer")).toBeTruthy();
  await fireEvent.press(view.getByLabelText("Reply target"));
  await fireEvent.press(await view.findByText("Reviewer"));
  expect(view.getByText("Message from Reviewer")).toBeTruthy();
  await fireEvent.press(view.getByLabelText("Reply target"));
  await fireEvent.press(await view.findByText("Writer"));
  expect(view.getByText("Message from Writer")).toBeTruthy();
  await fireEvent.press(view.getByLabelText("Attach images"));
  await waitFor(() => expect(imagePicker.launchImageLibraryAsync).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(view.getByLabelText("Remove picked.png")).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText("Message"), "Reviewed.");
  await fireEvent.press(view.getByLabelText("Reply Writer"));

  await waitFor(() => expect(responses).toHaveLength(1));
  const firstResponse = responses[0] as {
    interactionId: string;
    responseData: { input: { contents: Array<{ content?: string; uri?: string }> } };
  };
  expect(firstResponse.interactionId).toBe("reply-writer");
  expect(firstResponse.responseData.input.contents).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ content: "Reviewed." }),
      expect.objectContaining({ uri: "data:image/png;base64,AA==" }),
    ]),
  );
  expect(view.getByLabelText("Reply Reviewer")).toBeTruthy();
  expect(view.getByText("Message from Reviewer")).toBeTruthy();

  await fireEvent.changeText(view.getByLabelText("Message"), "Ready.");
  await fireEvent.press(view.getByLabelText("Reply Reviewer"));
  await waitFor(() => expect(responses).toHaveLength(2));
  expect((responses[1] as { interactionId: string }).interactionId).toBe("reply-reviewer");
  expect(view.getByLabelText("Message").props.editable).toBe(false);
  expect(view.getByLabelText("Stop generating")).toBeEnabled();
});
