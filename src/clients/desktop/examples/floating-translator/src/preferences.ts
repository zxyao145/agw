import type { ExtensionApi } from "@agw/extension-sdk";
import { useCallback, useSyncExternalStore } from "react";

export type TranslationPreferences = { projectId: string; agentId: string; agentName: string };
type ServerPreferences = Record<string, TranslationPreferences>;

async function readFile(api: ExtensionApi, uri: string): Promise<ServerPreferences> {
  return (await api.fs.exists(uri))
    ? (JSON.parse(await api.fs.readTextFile(uri)) as ServerPreferences)
    : {};
}

export function useServerProfileId(api: ExtensionApi): string {
  const subscribe = useCallback(
    (notify: () => void) => {
      const subscription = api.context.onDidChange(notify);
      return () => subscription.dispose();
    },
    [api],
  );
  return useSyncExternalStore(subscribe, () => api.context.get().server.id);
}

export async function readPreferences(
  api: ExtensionApi,
  serverId: string,
): Promise<TranslationPreferences | null> {
  const { extension } = api.context.get();
  const profiles = await readFile(api, `${extension.storageUri}/settings.json`);
  return Object.hasOwn(profiles, serverId) ? profiles[serverId] : null;
}

export async function savePreferences(
  api: ExtensionApi,
  serverId: string,
  preferences: TranslationPreferences,
): Promise<void> {
  const { extension } = api.context.get();
  const uri = `${extension.storageUri}/settings.json`;
  const profiles = await readFile(api, uri);
  await api.fs.writeFile(uri, JSON.stringify({ ...profiles, [serverId]: preferences }, null, 2), {
    overwrite: true,
  });
}
