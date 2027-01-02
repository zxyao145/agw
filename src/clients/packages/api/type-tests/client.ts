import {
  apiDelete,
  apiDownload,
  apiDownloadBlob,
  apiGet,
  apiPost,
  apiPostBlob,
  apiRequest,
  createBearerApiClient,
} from "../src/client";

// Compiled by test:types, never executed. Invalid calls must fail at the public boundary.
function checkContract() {
  apiGet("/api/agents");
  apiGet("/api/server-info");
  apiGet("/api/extensions/catalog", { params: { query: { afterRevision: 7 } } });
  const extensionPackage = apiDownload("/api/extensions/package", {
    params: {
      query: {
        extensionId: "019a4c17-5f00-7a80-8b3d-2b732f48a100",
        releaseHash: "a".repeat(64),
      },
    },
  });
  apiPost("/api/files/repositories/clone", {
    body: { projectId: "project-1", url: "https://example.com/repository.git" },
  });
  apiPost("/api/files/repositories/clone", {
    body: { projectId: "project-1", url: "https://example.com/repository.git", intoRoot: true },
  });
  apiPost("/api/auth/login", { body: { password: "test" } });
  apiPost("/api/auth/logout");
  apiPost("/api/extensions/enable", { body: { extensionId: "extension-1" } });
  apiPost("/api/extensions/disable", { body: { extensionId: "extension-1" } });
  // @ts-expect-error Enablement requires a body. 启用设置要求提供请求体。
  apiPost("/api/extensions/enable");
  // @ts-expect-error Enablement requires the identifier. 启用设置要求提供 extension 标识。
  apiPost("/api/extensions/disable", { body: {} });
  // @ts-expect-error Enablement accepts the extension identifier. 启用设置接收 extension 标识。
  apiPost("/api/extensions/enable", { body: { operationId: "operation-1" } });
  apiDelete("/api/auth/tokens/{id}", { params: { path: { id: "token-1" } } });
  apiGet("/api/files/list", { params: { query: { projectId: "project-1" } } });
  // @ts-expect-error A required query parameter requires options.
  apiGet("/api/files/list");
  // @ts-expect-error A required query parameter cannot be omitted.
  apiGet("/api/files/list", { params: { query: {} } });
  const fileLink: Promise<{ directoryId: string | null; path: string } | null> = apiGet(
    "/api/files/resolve-link",
    { params: { query: { projectId: "project-1", path: "docs/notes.md" } } },
  );
  // @ts-expect-error File link resolution requires a path. 解析文件链接需要提供路径。
  apiGet("/api/files/resolve-link", { params: { query: { projectId: "project-1" } } });
  // @ts-expect-error Login has a required body.
  apiPost("/api/auth/login");
  // @ts-expect-error The lower-level request has the same required body.
  apiRequest("/api/auth/login", "post");
  // @ts-expect-error Login body cannot be omitted through an empty options object.
  apiPost("/api/auth/login", {});
  // @ts-expect-error Unknown login fields are rejected.
  apiPost("/api/auth/login", { body: { wrongPasswordField: "test" } });
  // @ts-expect-error The path identifier is required.
  apiDelete("/api/auth/tokens/{id}");
  // @ts-expect-error Params cannot omit the required path.
  apiDelete("/api/auth/tokens/{id}", { params: {} });
  // @ts-expect-error No GET operation is declared on login.
  apiGet("/api/auth/login");
  // @ts-expect-error Extension catalog queries use the generated contract.
  apiGet("/api/extensions/catalog", { params: { query: { unknown: true } } });
  // @ts-expect-error The route is not in the contract.
  apiGet("/api/not-a-route");
  const bytes: Promise<Uint8Array> = apiDownload("/api/files/download", {
    params: { query: { projectId: "project-1", path: "assets/logo.png" } },
  });
  const blob: Promise<Blob> = apiDownloadBlob("/api/files/download", {
    params: { query: { projectId: "project-1", path: "assets/logo.png" } },
  });
  const yaml: Promise<Blob> = apiPostBlob("/api/config-transfer/export", {
    body: { selected: [{ kind: "Agent", id: "agent-1" }], credentialMode: "omit" },
  });
  // @ts-expect-error POST downloads require the export request body.
  apiPostBlob("/api/config-transfer/export");
  // @ts-expect-error POST downloads require a POST endpoint.
  apiPostBlob("/api/files/download");
  // @ts-expect-error Blob downloads require the GET query parameters. Blob 下载要求提供 GET 查询参数。
  apiDownloadBlob("/api/files/download");
  // @ts-expect-error Blob downloads support GET only. Blob 下载仅支持 GET。
  apiDownloadBlob("/api/files/move", { params: { query: { projectId: "project-1" } } });
  // @ts-expect-error Downloads require the query parameters of the GET operation.
  apiDownload("/api/files/download");
  // @ts-expect-error Downloads are GET requests only.
  apiDownload("/api/files/move", { params: { query: { projectId: "project-1" } } });
  const bearer = createBearerApiClient({ baseUrl: "https://example.com", token: "agw_test" });
  // @ts-expect-error Isolated clients preserve required body checks.
  bearer.apiPost("/api/auth/login");
  const bearerBytes: Promise<Uint8Array> = bearer.apiDownload("/api/files/download", {
    params: { query: { projectId: "project-1" } },
  });
  void bytes;
  void blob;
  void yaml;
  void bearerBytes;
  void extensionPackage;
  void fileLink;
}

void checkContract;
