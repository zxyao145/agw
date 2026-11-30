import type { ExtensionApi, RepositoryBranchList } from "@agw/extension-sdk";
import { useCallback, useRef, useState } from "react";
import { readProxyUrl } from "./proxy-settings";
import { broadcastRefsChanged } from "./refs-events";
import type { RefPickerGroup } from "./ui";
import { errorMessage } from "./view";

export const REPOSITORY_POLL_MS = 5000;

export function remoteBranchName(reference: string): string {
  return reference.slice(reference.indexOf("/") + 1);
}

export function branchRefGroups(branches: RepositoryBranchList | null): RefPickerGroup[] {
  if (!branches) return [];
  const groups: RefPickerGroup[] = [
    {
      label: "Local",
      options: branches.local.map((branch) => ({
        value: branch.name,
        label: branch.name,
        description: branch.subject,
        kind: "local",
        checkedOut: branch.checkout,
      })),
    },
    {
      label: "Remote",
      options: branches.remote.map((branch) => ({
        value: branch.name,
        label: branch.name,
        description: branch.subject,
        kind: "remote",
      })),
    },
  ];
  return groups.filter((group) => group.options.length > 0);
}

export async function fetchRepositoryRefs(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  signal?: AbortSignal,
): Promise<RepositoryBranchList> {
  const proxyUrl = await readProxyUrl(api, signal);
  const branches = await api.repositories.fetch({ projectId, repository, proxyUrl }, { signal });
  broadcastRefsChanged(api, projectId, repository);
  return branches;
}

export function useRepositoryBranches(
  api: ExtensionApi,
  projectId: string,
  repository: string | undefined,
  onError: (message: string) => void,
) {
  const [result, setResult] = useState<{ repository: string; branches: RepositoryBranchList }>();
  const currentRepository = useRef(repository);
  currentRepository.current = repository;
  const generation = useRef(0);
  const loadBranches = useCallback(async () => {
    if (!repository) return;
    const request = ++generation.current;
    try {
      const branches = await api.repositories.branches({ projectId, repository });
      if (request === generation.current && currentRepository.current === repository)
        setResult({ repository, branches });
    } catch (caught) {
      if (request === generation.current && currentRepository.current === repository)
        onError(errorMessage(caught));
    }
  }, [api, projectId, repository, onError]);
  return {
    branches: result?.repository === repository ? (result?.branches ?? null) : null,
    loadBranches,
  };
}

export function useFetchAndRefresh(
  api: ExtensionApi,
  projectId: string,
  repository: string | undefined,
  refresh: () => Promise<void>,
  onError: (message: string) => void,
) {
  const [fetching, setFetching] = useState(false);
  async function fetchAndRefresh() {
    if (!repository) return;
    setFetching(true);
    onError("");
    try {
      await fetchRepositoryRefs(api, projectId, repository);
      await refresh();
    } catch (caught) {
      onError(errorMessage(caught));
    } finally {
      setFetching(false);
    }
  }
  return { fetching, fetchAndRefresh };
}
