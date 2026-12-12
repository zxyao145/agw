import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RpcEndpoint } from "@agw/extension-sdk";
import type { AgwDesktopBridge, ExtensionHttpResult } from "../shared/contracts";
import { MAX_RESPONSE_BYTES } from "../main/extensions/extension-http";
import {
  ExtensionOperationError,
  toExtensionIpcResult,
} from "../main/extensions/extension-ipc-result";

export function extensionHttpTransfer(
  native: RpcEndpoint,
  directory: string,
): {
  request: AgwDesktopBridge["extensionHttpRequest"];
  cancel: AgwDesktopBridge["cancelExtensionHttpRequest"];
} {
  const root = join(directory, "http");
  const pending = new Map<string, { controller: AbortController; started: boolean }>();
  const request: AgwDesktopBridge["extensionHttpRequest"] = (caller, request) =>
    toExtensionIpcResult(async () => {
      const { body, ...metadata } = request;
      if (
        body !== undefined &&
        (typeof body === "string" ? Buffer.byteLength(body) : body.byteLength) > MAX_RESPONSE_BYTES
      ) {
        throw new ExtensionOperationError(
          "ERR_REQUEST_TOO_LARGE",
          "The HTTP request body exceeds 100 MiB.",
        );
      }
      const ticket = randomUUID();
      const upload = join(root, `${ticket}.upload`);
      const download = join(root, `${ticket}.response`);
      const controller = new AbortController();
      const transfer = { controller, started: false };
      pending.set(request.requestId, transfer);
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (body !== undefined)
          await writeFile(upload, body, { mode: 0o600, flag: "wx", signal: controller.signal });
        controller.signal.throwIfAborted();
        transfer.started = true;
        // 等待 Electron 关闭传输流后清理文件。Wait for Electron to close the streams before removing their files.
        const response = await native.request<Omit<ExtensionHttpResult, "body">>(
          "extensionHttpToFile",
          [caller, metadata, ticket, body !== undefined],
        );
        const bytes = await readFile(download, { signal: controller.signal });
        return {
          ...response,
          body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        };
      } finally {
        pending.delete(request.requestId);
        await Promise.all([rm(upload, { force: true }), rm(download, { force: true })]);
      }
    });
  return {
    request,
    cancel: async (requestId) => {
      const transfer = pending.get(requestId);
      if (!transfer || transfer.controller.signal.aborted) return;
      transfer.controller.abort();
      if (transfer.started) await native.request("cancelExtensionHttpRequest", [requestId]);
    },
  };
}
