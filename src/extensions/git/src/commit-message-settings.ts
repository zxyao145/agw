import type { ExtensionApi } from "@agw/extension-sdk";

function modelUri(api: ExtensionApi, serverId: string): string {
  const { storageUri } = api.context.get().extension;
  return `${storageUri.replace(/\/+$/u, "")}/commit-message-model-${encodeURIComponent(serverId)}.txt`;
}

export async function readCommitMessageModel(
  api: ExtensionApi,
  serverId: string,
  signal?: AbortSignal,
): Promise<string> {
  const uri = modelUri(api, serverId);
  if (!(await api.fs.exists(uri))) return "";
  return (await api.fs.readTextFile(uri, { signal })).trim();
}

export function writeCommitMessageModel(
  api: ExtensionApi,
  serverId: string,
  modelProviderId: string,
): Promise<void> {
  return api.fs.writeFile(modelUri(api, serverId), modelProviderId);
}
