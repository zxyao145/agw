import type { ExtensionApi } from "@agw/extension-sdk";

const viewId = crypto.randomUUID();

function repositoryChannel(api: ExtensionApi, projectId: string): BroadcastChannel {
  return new BroadcastChannel(`bare-repository:${api.context.get().server.id}:${projectId}`);
}

export function broadcastRefsChanged(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  options: { selectBranch?: string; skipSender?: boolean } = {},
): void {
  const channel = repositoryChannel(api, projectId);
  channel.postMessage({
    type: "refs-changed",
    repository,
    ...(options.selectBranch ? { selectBranch: options.selectBranch } : {}),
    ...(options.skipSender ? { sender: viewId } : {}),
  });
  channel.close();
}

export function listenForRefsChanged(
  api: ExtensionApi,
  projectId: string,
  listener: (repository: string, selectBranch?: string) => void,
): () => void {
  const channel = repositoryChannel(api, projectId);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const message = event.data as {
      type?: unknown;
      repository?: unknown;
      selectBranch?: unknown;
      sender?: unknown;
    } | null;
    if (message?.type !== "refs-changed" || typeof message.repository !== "string") return;
    if (message.sender === viewId) return;
    listener(
      message.repository,
      typeof message.selectBranch === "string" ? message.selectBranch : undefined,
    );
  };
  return () => channel.close();
}
