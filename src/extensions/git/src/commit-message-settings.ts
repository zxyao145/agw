import type { ExtensionApi } from "@agw/extension-sdk";
import { z } from "zod";

const settingsSchema = z.object({ modelProviderId: z.string(), instructions: z.string() });
type CommitMessageSettings = z.infer<typeof settingsSchema>;

function storageFileUri(api: ExtensionApi, fileName: string): string {
  const { storageUri } = api.context.get().extension;
  return `${storageUri.replace(/\/+$/u, "")}/${fileName}`;
}

function settingsUri(api: ExtensionApi, serverId: string): string {
  return storageFileUri(api, `commit-message-settings-${encodeURIComponent(serverId)}.json`);
}

export async function readCommitMessageSettings(
  api: ExtensionApi,
  serverId: string,
  signal?: AbortSignal,
): Promise<CommitMessageSettings> {
  const uri = settingsUri(api, serverId);
  if (await api.fs.exists(uri)) {
    return settingsSchema.parse(JSON.parse(await api.fs.readTextFile(uri, { signal })));
  }

  const legacyUri = storageFileUri(api, `commit-message-model-${encodeURIComponent(serverId)}.txt`);
  const modelProviderId = (await api.fs.exists(legacyUri))
    ? (await api.fs.readTextFile(legacyUri, { signal })).trim()
    : "";
  return { modelProviderId, instructions: "" };
}

export function writeCommitMessageSettings(
  api: ExtensionApi,
  serverId: string,
  settings: CommitMessageSettings,
): Promise<void> {
  return api.fs.writeFile(settingsUri(api, serverId), JSON.stringify(settings, null, 2));
}
