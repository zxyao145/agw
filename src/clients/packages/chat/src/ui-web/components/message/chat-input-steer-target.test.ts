import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import { EMPTY_EXECUTION_QUEUE } from "@agw/chat-runtime";
import type { AgentExecutionStatusEvent } from "@agw/execution-core";

const { React, act, fireEvent, render, screen } = await setupDomEnvironment();
const { ChatInput } = await import("./chat-input.tsx");

function execution(
  executionId: string,
  nodeName: string,
  nodePath: string,
): AgentExecutionStatusEvent {
  return {
    type: "agent-execution-status",
    executionId,
    nodeId: nodePath.split("/")[0]!,
    nodePath,
    nodeName,
    activationIndex: 1,
    agentId: `agent-${nodeName}`,
    status: "running",
    steerable: true,
    permissionMode: "alwaysAsk",
    interactionIds: [],
  };
}

function renderInput(overrides: Record<string, unknown> = {}) {
  const executions = [] as string[];
  return {
    executions,
    view: render(
      React.createElement(ChatInput, {
        isExecuting: true,
        isTransitioning: false,
        isLoadingHistory: false,
        hasMessages: true,
        imageAttachments: [],
        isImageDraftBusy: false,
        onAddImages() {},
        onRemoveImage() {},
        onExecute: (_value: string, _attachments: unknown, mode: string) => {
          executions.push(mode);
          return true;
        },
        onInterrupt() {},
        steerAvailability: { supported: true },
        preferredSubmitMode: "steer",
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
        onSteerTargetChange: (executionId: string) => executions.push(executionId),
        steerTargets: [],
        ...overrides,
      }),
    ),
  };
}

test("one active instance is shown beside the send button", () => {
  renderInput({ steerTargets: [execution("exec-1", "Writer", "writer")] });

  assert.ok(screen.getByText("→ Writer"));
  assert.equal(screen.queryByRole("combobox", { name: "Steer target" }), null);
});

test("multiple instances show a target selector with the selected instance label", async () => {
  const { executions } = renderInput({
    steerTargets: [
      execution("exec-2", "Reviewer", "branch/review"),
      execution("exec-1", "Writer", "branch/write"),
    ],
    selectedSteerExecutionId: "exec-2",
  });
  const target = screen.getByRole("combobox", { name: "Steer target" });
  assert.ok(target.textContent?.includes("Reviewer"));

  await act(async () => {
    fireEvent.click(target);
  });
  await act(async () => {
    fireEvent.click(await screen.findByRole("option", { name: "Writer · branch / write" }));
  });

  assert.deepEqual(executions, ["exec-1"]);
});

test("a returned Agentflow Steer shows its ended target", () => {
  renderInput({ undeliveredSteer: { nodeName: "Writer", nodePath: "branch/write" } });

  assert.ok(screen.getByText("Not delivered Writer (finished)"));
});
