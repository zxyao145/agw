/** @jest-environment ./tests/continuity-environment.js */
import React from "react";
import { Platform } from "react-native";
import { createBearerApiClient } from "@agw/api";
import { NativeWorkspaceProvider, useNativeWorkspace } from "@agw/chat-native/workspace";
import { NativeChatProvider, useNativeComposer } from "@agw/chat-native/provider";
import { NativeChatComposer } from "@agw/chat-native/composer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor, act } from "@testing-library/react-native";

// 由隔离的测试进程提供临时地址。The isolated integration host supplies its temporary address.
declare const testWorkspace: {
  baseUrl: string;
  projectId: string;
  otherId: string;
  conversationId: string;
  flowId: string;
};

test("restore a live gate and switch projects without sharing drafts", async () => {
  const { baseUrl, projectId, otherId, conversationId, flowId } = testWorkspace;
  const csrf = await fetch(baseUrl + "/api/auth/antiforgery");
  expect(csrf.status).toBe(200);
  const cookie = csrf.headers.get("set-cookie")!.split(";")[0];
  const response = await fetch(baseUrl + "/api/auth/tokens", {
    method: "POST",
    headers: {
      cookie,
      "X-CSRF-TOKEN": (await csrf.json()).data.requestToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Mobile workspace " + Platform.OS }),
  });
  expect(response.status).toBe(200);
  const { token } = (await response.json()).data;
  const client = createBearerApiClient({ baseUrl, token });
  const verifiedServer = { client, token, profile: { id: "local", serverUrl: baseUrl } };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const notices: string[] = [];
  function Composer({ children }: React.PropsWithChildren) {
    const workspace = useNativeWorkspace();
    return (
      <NativeChatProvider bindings={workspace}>
        {children}
        <NativeChatComposer safeBottom={0} />
      </NativeChatProvider>
    );
  }
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>
      <NativeWorkspaceProvider
        verifiedServer={verifiedServer}
        onNotice={(status) => notices.push(status)}
      >
        <Composer>{children}</Composer>
      </NativeWorkspaceProvider>
    </QueryClientProvider>
  );
  const { result, unmount } = await renderHook(
    () => ({ chat: useNativeWorkspace(), composer: useNativeComposer() }),
    { wrapper },
  );
  try {
    const options = { timeout: 20000 };
    await waitFor(
      () => expect(result.current.chat.projectActivity?.[projectId]?.running).toBe(1),
      options,
    );
    expect(result.current.chat.projectActivity?.[projectId]?.waiting).toBe(false);
    await act(() => result.current.chat.selectProject(projectId));
    await act(() => result.current.chat.selectConversation(conversationId));
    await waitFor(() => {
      expect(result.current.chat.pendingInteractions[0]?.kind).toBe("workflow-gate");
      expect(result.current.chat.projectActivity?.[projectId]?.waiting).toBe(true);
    }, options);
    expect(result.current.chat.selectedTarget?.id).toBe(flowId);
    expect(result.current.chat.isExecuting).toBe(true);
    expect(notices).toEqual([]);
    await act(() => result.current.composer.setText("Original draft"));
    await act(() => result.current.chat.selectProject(otherId));
    expect(result.current.composer.text).toBe("");
    expect(result.current.chat.projectActivity?.[projectId]?.waiting).toBe(true);
    await act(() => result.current.composer.setText("Second draft"));
    await act(() => result.current.chat.selectProject(projectId));
    expect(result.current.composer.text).toBe("Original draft");
    expect(result.current.chat.pendingInteractions).toHaveLength(1);
    await act(() => result.current.chat.newChat());
    expect(result.current.composer.text).toBe("");
    await act(() => result.current.chat.selectTarget("agentflow:" + flowId));
    await waitFor(() => expect(result.current.chat.permissionUnavailable).toBeNull(), options);
    await act(() => result.current.composer.setText("New review"));
    await act(() => result.current.composer.submit());
    await waitFor(
      () => expect(result.current.chat.pendingInteractions[0]?.kind).toBe("workflow-gate"),
      options,
    );
    const newId = result.current.chat.selectedConversationId!;
    expect(newId).toBeTruthy();
    expect(newId).not.toBe(conversationId);
    expect(notices).toEqual(["approval"]);
    await act(() => {
      const item = result.current.chat.conversation!;
      item.draft.comments = [
        {
          id: "review-1",
          projectId,
          filePath: "notes.md",
          lineNumber: 1,
          side: "modified",
          content: "Update this line.",
        },
      ];
      item.change();
    });
    await act(() => result.current.composer.setText("Queued review"));
    await act(() => result.current.composer.submit());
    expect(result.current.chat.conversation?.queue.items[0]?.text).toBe("Queued review");
    expect(result.current.chat.conversation?.draft.comments).toHaveLength(0);
    expect(result.current.chat.conversation?.queue.items[0]?.fileComments?.[0]?.content).toBe(
      "Update this line.",
    );
    await act(() => result.current.chat.selectConversation(conversationId));
    expect(result.current.composer.text).toBe("Original draft");
    expect(result.current.chat.conversation?.queue.items).toHaveLength(0);
    await act(() => result.current.chat.selectConversation(newId));
    expect(result.current.chat.conversation?.queue.items).toHaveLength(1);
    await act(() => result.current.chat.stopExecution());
    await waitFor(() => expect(result.current.chat.isExecuting).toBe(false), options);
    expect(result.current.chat.conversation?.queue.items).toHaveLength(0);
  } finally {
    await unmount();
    queryClient.clear();
  }
}, 90000);
