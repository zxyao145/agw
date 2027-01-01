import type { ExtensionApi, RepositoryLogFilter } from "@agw/extension-sdk";
import { boundedTitle, tabKey } from "./file-tab-options";

export type HistoryParams = {
  repository: string;
  ref: string;
  commit?: string;
  filter?: RepositoryLogFilter;
};
export type CompareParams = { repository: string; left: string; right: string };

export async function openHistory(
  api: ExtensionApi,
  params: HistoryParams,
  preview = true,
): Promise<void> {
  await api.workspace.openMainView(
    "history",
    { ...params, openRequestId: crypto.randomUUID() },
    {
      key: await tabKey(["history", params.repository]),
      title: boundedTitle(`${params.repository} · History`),
      preview,
    },
  );
}

export async function openCompare(
  api: ExtensionApi,
  params: CompareParams,
  preview = false,
): Promise<void> {
  await api.workspace.openMainView(
    "compare",
    { ...params, openRequestId: crypto.randomUUID() },
    {
      key: await tabKey(["compare", params.repository, params.left, params.right]),
      title: boundedTitle(`${params.left} ↔ ${params.right}`),
      preview,
    },
  );
}
