import assert from "node:assert/strict";
import test from "node:test";

import { createBearerApiClient, type AgwApiClient } from "@agw/api";
import { startApiServer } from "@agw/test-harness";
import {
  createProjectConversationService,
  createProjectFilesService,
  getConversationTurnInputs,
} from "./index";

test("conversation turn inputs are read through the given client", async () => {
  const server = await startApiServer({
    "GET /api/projects/conversation-turns": {
      items: [
        { inputMessageId: "input-2", inputSummary: "second" },
        { inputMessageId: "input-1", inputSummary: "first" },
      ],
      nextBeforeSequence: null,
      nextBeforeTurnId: null,
      hasMore: false,
    },
  });
  const client = createBearerApiClient({ baseUrl: server.baseUrl, token: "token-1" });

  const inputs = await getConversationTurnInputs("conversation-1", undefined, client);

  assert.deepEqual(inputs, [
    { inputMessageId: "input-1", inputSummary: "first" },
    { inputMessageId: "input-2", inputSummary: "second" },
  ]);
  assert.equal(server.requests.at(-1)?.headers.authorization, "Bearer token-1");
  assert.equal(server.requests.at(-1)?.query.get("conversationId"), "conversation-1");
});

test("project core services use the injected API client", async () => {
  const requests: string[] = [];
  const client = {
    apiGet: async (path: string) => {
      requests.push(path);
      if (path === "/api/files/list") return { items: [] };
      return {
        total: 2,
        pageIndex: 1,
        pageSize: 20,
        items: [
          {
            projectId: "project-1",
            conversationId: "11111111-1111-1111-1111-000000000001",
            contextId: "context-1",
            kind: "native",
            relateId: null,
            title: "Mobile",
            executionCount: 0,
            messageCount: 0,
            createTime: "2026-08-21T00:00:00Z",
          },
          {
            projectId: "project-1",
            conversationId: "11111111-1111-1111-1111-000000000002",
            contextId: "external-agent-context",
            kind: "event:timer",
            relateId: "event-1",
            title: "Claude Code",
            executionCount: 1,
            messageCount: 0,
            createTime: "2026-08-21T00:01:00Z",
          },
        ],
      };
    },
    apiPost: async () => undefined,
    apiPut: async () => undefined,
    apiDelete: async () => undefined,
  } as unknown as AgwApiClient;

  const conversations =
    await createProjectConversationService(client).getProjectConversations("project-1");
  const files = await createProjectFilesService(client).listFiles("project-1", "");

  assert.equal(conversations.items[0]?.conversationId, "11111111-1111-1111-1111-000000000001");
  assert.equal(conversations.items[0]?.contextId, "context-1");
  assert.equal(conversations.items[0]?.kind, "native");
  assert.equal(conversations.items[0]?.relateId, null);
  assert.equal(conversations.items[1]?.conversationId, "11111111-1111-1111-1111-000000000002");
  assert.equal(conversations.items[1]?.contextId, "external-agent-context");
  assert.equal(conversations.items[1]?.kind, "event:timer");
  assert.equal(conversations.items[1]?.relateId, "event-1");
  assert.deepEqual(files, { items: [] });
  assert.deepEqual(requests, ["/api/projects/{projectId}/conversations", "/api/files/list"]);
});

test("conversation lists and details carry the creator, open and favorite states", async () => {
  const conversation = {
    projectId: "project-1",
    contextId: "context-1",
    title: "Chat",
    executionCount: 1,
    messageCount: 2,
    createTime: "2026-10-24T00:00:00Z",
  };
  const server = await startApiServer({
    "GET /api/projects/project-1/conversations": {
      total: 3,
      pageIndex: 1,
      pageSize: 20,
      items: [
        {
          ...conversation,
          conversationId: "conversation-1",
          extensionId: "host",
          openToExtensions: true,
          isFavorite: false,
        },
        {
          ...conversation,
          conversationId: "conversation-2",
          extensionId: "sample",
          openToExtensions: false,
          isFavorite: true,
        },
        // 旧版 Server 省略这些字段。An older Server omits these fields.
        { ...conversation, conversationId: "conversation-3" },
      ],
    },
    "GET /api/projects/project-1/conversations/conversation-2": {
      ...conversation,
      conversationId: "conversation-2",
      extensionId: "sample",
      openToExtensions: false,
      isFavorite: true,
      resumeState: null,
    },
  });
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: server.baseUrl, token: "token-1" }),
  );

  const page = await service.getProjectConversations("project-1");
  const details = await service.getProjectConversationDetails("project-1", "conversation-2");

  assert.deepEqual(
    page.items.map(({ extensionId, openToExtensions }) => ({
      extensionId,
      openToExtensions,
    })),
    [
      { extensionId: "host", openToExtensions: true },
      { extensionId: "sample", openToExtensions: false },
      { extensionId: null, openToExtensions: false },
    ],
  );
  assert.equal(details.extensionId, "sample");
  assert.equal(details.openToExtensions, false);
  assert.deepEqual(
    page.items.map((item) => item.isFavorite),
    [false, true, undefined],
  );
  assert.equal(details.isFavorite, true);
});

test("conversation favorites send the project, conversation and desired state over HTTP", async () => {
  const server = await startApiServer({
    "PUT /api/projects/conversations/favorite": null,
    "GET /api/projects/project-1/conversations": {
      items: [],
      pageIndex: 1,
      pageSize: 20,
      total: 0,
    },
  });
  const service = createProjectConversationService(
    createBearerApiClient({ baseUrl: server.baseUrl, token: "token-1" }),
  );
  await service.setProjectConversationFavorite("project-1", "conversation-1", false);
  assert.deepEqual(server.requests.at(-1)?.body, {
    projectId: "project-1",
    conversationId: "conversation-1",
    isFavorite: false,
  });
  await service.getProjectConversations("project-1", { favoritesOnly: true });
  assert.equal(server.requests.at(-1)?.query.get("favoritesOnly"), "true");
});

test("project conversation pages forward filters and cancellation", async () => {
  let requestOptions: unknown;
  const client = {
    apiGet: async (_path: string, options?: unknown) => {
      requestOptions = options;
      return { items: [], total: 0, pageIndex: 2, pageSize: 10 };
    },
    apiPost: async () => undefined,
    apiPut: async () => undefined,
    apiDelete: async () => undefined,
  } as unknown as AgwApiClient;
  const controller = new AbortController();

  const page = await createProjectConversationService(client).getProjectConversations("project-1", {
    pageIndex: 2,
    pageSize: 10,
    contextId: "context-1",
    signal: controller.signal,
  });

  assert.deepEqual(page, { items: [], total: 0, pageIndex: 2, pageSize: 10 });
  assert.deepEqual(requestOptions, {
    params: {
      path: { projectId: "project-1" },
      query: { pageIndex: 2, pageSize: 10, contextId: "context-1" },
    },
    signal: controller.signal,
  });
});
