import type { ExtensionApi } from "@agw/extension-sdk";
import { z } from "zod";
import defaultInstructions from "./default-commit-instructions.txt?raw";

export const DEFAULT_COMMIT_INSTRUCTIONS = defaultInstructions.trim().replaceAll("\r\n", "\n");

const settingsSchema = z.object({
  modelProviderId: z.string(),
  instructions: z.string().default(""),
});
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
    const settings = settingsSchema.parse(JSON.parse(await api.fs.readTextFile(uri, { signal })));
    if (!settings.instructions.trim()) settings.instructions = DEFAULT_COMMIT_INSTRUCTIONS;
    return settings;
  }

  const legacyUri = storageFileUri(api, `commit-message-model-${encodeURIComponent(serverId)}.txt`);
  const modelProviderId = (await api.fs.exists(legacyUri))
    ? (await api.fs.readTextFile(legacyUri, { signal })).trim()
    : "";
  return { modelProviderId, instructions: DEFAULT_COMMIT_INSTRUCTIONS };
}

export function writeCommitMessageSettings(
  api: ExtensionApi,
  serverId: string,
  settings: CommitMessageSettings,
): Promise<void> {
  const instructions =
    settings.instructions === DEFAULT_COMMIT_INSTRUCTIONS ? "" : settings.instructions;
  return api.fs.writeFile(
    settingsUri(api, serverId),
    JSON.stringify({ ...settings, instructions }, null, 2),
  );
}
