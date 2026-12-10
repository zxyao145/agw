import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import { EMPTY_EXECUTION_QUEUE, type PendingInteraction } from "@agw/chat-runtime";
import type { ChatImageAttachment } from "../../../lib/chat/image-attachments";

const { React, act, fireEvent, render, screen } = await setupDomEnvironment();
const { ChatInput } = await import("./chat-input.tsx");
type ChatInputProps = React.ComponentProps<typeof ChatInput>;

function replyRequest(
  interactionId: string,
  nodeName: string | undefined,
  message: string,
): PendingInteraction {
  return {
    kind: "user-input",
    interactionId,
    turnId: "turn-1",
    source: { nodeName },
    prompt: "Reply to the agent.",
    inputKind: "reply",
    payload: { message },
  } as PendingInteraction;
}

function buildInputProps(overrides: Partial<ChatInputProps> = {}): ChatInputProps {
  const props: ChatInputProps = {
    isExecuting: true,
    isTransitioning: false,
    isLoadingHistory: false,
    hasMessages: true,
    imageAttachments: [] as ChatImageAttachment[],
    isImageDraftBusy: false,
    onAddImages() {},
    onRemoveImage() {},
    onExecute() {
      return true;
    },
    onInterrupt() {},
    queue: EMPTY_EXECUTION_QUEUE,
    onQueueEditStart() {
      return true;
    },
    onQueueEditCancel() {},
    onQueueEditSave() {
      return true;
    },
    onQueueRemove() {},
    onQueueResume() {},
    onClearSession() {},
    onScrollToBottom() {},
    onScrollToTop() {},
    showResume: false,
    canResume: false,
    onResume() {},
    projectId: "project-1",
    directoryIds: [null],
    commandSource: { mode: "unsupported" as const },
    permissionMode: "alwaysAsk" as const,
    supportedPermissionModes: ["alwaysAsk"] as const,
    agentMode: "execute" as const,
    onPermissionModeChange() {},
    onAgentModeChange() {},
    pendingFileCommentCount: 0,
    onClearPendingFileComments() {},
    pendingInteractions: [] as PendingInteraction[],
    replyAgentName: "A2A Agent",
    ...overrides,
  };
  return { ...props, onHumanReply: props.onHumanReply ?? (async () => true) };
}

function renderInput(overrides: Partial<ChatInputProps> = {}) {
  return render(React.createElement(ChatInput, buildInputProps(overrides)));
}

test("the composer replies to an Agent request with its name and message", async () => {
  const responses: unknown[] = [];
  const view = renderInput({
    pendingInteractions: [replyRequest("reply-1", undefined, "Can you confirm the result?")],
    onHumanReply: async (response: unknown) => {
      responses.push(response);
      return true;
    },
  });

  assert.ok(screen.getByRole("button", { name: "Reply A2A Agent" }));
  assert.ok(screen.getByText("Can you confirm the result?"));
  const input = view.container.querySelector("textarea");
  assert.ok(input);
  fireEvent.change(input, { target: { value: "Confirmed" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Reply A2A Agent" }));
  });

  assert.equal(responses.length, 1);
  const response = responses[0] as {
    kind: string;
    interactionId: string;
    responseData: {
      input: { author: string; messageId: string; contents: Array<{ content?: string }> };
    };
  };
  assert.equal(response.kind, "user-input");
  assert.equal(response.interactionId, "reply-1");
  assert.equal(response.responseData.input.author, "$agw");
  assert.ok(response.responseData.input.messageId);
  assert.ok(
    response.responseData.input.contents.some((content) => content.content === "Confirmed"),
  );
});

test("a running execution keeps the permission control usable", () => {
  renderInput({ supportedPermissionModes: ["fullAccess", "alwaysAsk"] });

  assert.equal(
    screen.getByRole("combobox", { name: "Tool permission mode" }).hasAttribute("disabled"),
    false,
  );
});

test("reply mode keeps Stop available while an Agent is waiting", () => {
  let stopped = false;
  renderInput({
    pendingInteractions: [replyRequest("reply-1", undefined, "Can you confirm the result?")],
    onInterrupt: () => {
      stopped = true;
    },
  });

  fireEvent.click(screen.getByRole("button", { name: "Stop execution" }));

  assert.equal(stopped, true);
});

test("reply mode accepts text and image attachments and can switch request targets", async () => {
  const responses: unknown[] = [];
  const removedImages: string[] = [];
  const attachments: ChatImageAttachment[] = [
    {
      id: "image-1",
      name: "diagram.png",
      size: 12,
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,AA==",
    },
  ];
  const pendingInteractions = [
    replyRequest("reply-1", "Writer", "First question"),
    replyRequest("reply-2", "Reviewer", "Second question"),
  ];
  const props = buildInputProps({
    pendingInteractions,
    imageAttachments: attachments,
    onRemoveImage: (id: string) => removedImages.push(id),
    onHumanReply: async (response: unknown) => {
      responses.push(response);
      return true;
    },
  });
  const view = render(React.createElement(ChatInput, props));

  assert.ok(screen.getByRole("button", { name: "Reply Writer" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("combobox", { name: "Reply target" }));
  });
  await act(async () => {
    fireEvent.click(await screen.findByRole("option", { name: "Reviewer" }));
  });
  assert.ok(screen.getByRole("button", { name: "Reply Reviewer" }));
  assert.ok(screen.getByText("Second question"));

  const textInput = view.container.querySelector("textarea");
  assert.ok(textInput);
  fireEvent.change(textInput, { target: { value: "Reviewed" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Reply Reviewer" }));
  });

  assert.equal(responses.length, 1);
  const response = responses[0] as {
    interactionId: string;
    responseData: { input: { contents: Array<{ type: number; content?: string; uri?: string }> } };
  };
  assert.equal(response.interactionId, "reply-2");
  assert.ok(response.responseData.input.contents.some((content) => content.content === "Reviewed"));
  assert.ok(
    response.responseData.input.contents.some(
      (content) => content.uri === "data:image/png;base64,AA==",
    ),
  );
  assert.deepEqual(removedImages, ["image-1"]);

  await view.rerender(
    React.createElement(ChatInput, {
      ...props,
      pendingInteractions: [pendingInteractions[0]!],
    }),
  );
  assert.ok(screen.getByRole("button", { name: "Reply Writer" }));
  assert.ok(screen.getByText("First question"));
});
