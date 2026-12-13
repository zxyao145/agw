import type { ExtensionApi } from "@agw/extension-sdk";
import { useCallback, useSyncExternalStore } from "react";
import { z } from "zod";

const preferencesSchema = z.object({
  modelProviderId: z.string(),
  modelName: z.string(),
  instructions: z.string(),
});
export type TranslationPreferences = z.infer<typeof preferencesSchema>;

function preferencesUri(api: ExtensionApi, serverId: string): string {
  const { storageUri } = api.context.get().extension;
  return `${storageUri.replace(/\/+$/u, "")}/translation-model-${encodeURIComponent(serverId)}.json`;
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
  const uri = preferencesUri(api, serverId);
  if (!(await api.fs.exists(uri))) return null;
  return preferencesSchema.parse(JSON.parse(await api.fs.readTextFile(uri)));
}

export async function savePreferences(
  api: ExtensionApi,
  serverId: string,
  preferences: TranslationPreferences,
): Promise<void> {
  await api.fs.writeFile(preferencesUri(api, serverId), JSON.stringify(preferences, null, 2), {
    overwrite: true,
  });
}
