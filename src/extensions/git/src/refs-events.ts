import type { ExtensionApi } from "@agw/extension-sdk";

function repositoryChannel(api: ExtensionApi, projectId: string): BroadcastChannel {
  return new BroadcastChannel(`bare-repository:${api.context.get().server.id}:${projectId}`);
}

export function broadcastRefsChanged(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  selectBranch?: string,
): void {
  const channel = repositoryChannel(api, projectId);
  channel.postMessage({
    type: "refs-changed",
    repository,
    ...(selectBranch ? { selectBranch } : {}),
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
    } | null;
    if (message?.type !== "refs-changed" || typeof message.repository !== "string") return;
    listener(
      message.repository,
      typeof message.selectBranch === "string" ? message.selectBranch : undefined,
    );
  };
  return () => channel.close();
}
