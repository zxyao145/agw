import type { ExtensionApi, RepositoryBranchList, RepositoryEvent } from "@agw/extension-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { readProxyUrl } from "./proxy-settings";
import { broadcastRefsChanged } from "./refs-events";
import type { RefPickerGroup } from "./ui";
import { errorMessage, useViewVisible } from "./view";

export function useRepositoryWatch(
  api: ExtensionApi,
  projectId: string,
  onChange: (change: RepositoryEvent) => void | Promise<void>,
) {
  const [offline, setOffline] = useState(false);
  const [started, setStarted] = useState(false);
  const visible = useViewVisible();
  const listener = useRef(onChange);
  listener.current = onChange;
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let delay = 1000;
    let refreshing = false;
    let pending: RepositoryEvent | undefined;
    async function update(change: RepositoryEvent) {
      if (refreshing) {
        // 刷新期间合并通知，保留引用变化。Coalesce notifications without losing ref updates.
        if (!pending || change !== "files") pending = change;
        return;
      }
      refreshing = true;
      try {
        await listener.current(change);
      } finally {
        refreshing = false;
        if (pending && !controller.signal.aborted) {
          const next = pending;
          pending = undefined;
          void update(next);
        }
      }
    }
    function connect() {
      void api.repositories
        .watch(
          projectId,
          (change) => {
            if (controller.signal.aborted) return;
            delay = 1000;
            setOffline(false);
            setStarted(true);
            void update(change);
          },
          controller.signal,
        )
        .then(reconnect, reconnect);
    }
    function reconnect() {
      if (controller.signal.aborted) return;
      pending = undefined;
      setOffline(true);
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    }
    connect();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, projectId, visible]);
  return { offline, started };
}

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
): Promise<RepositoryBranchList> {
  const proxyUrl = await readProxyUrl(api);
  const branches = await api.repositories.fetch({ projectId, repository, proxyUrl });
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
  const loadBranches = useCallback(
    async (fresh = false) => {
      if (!repository) return;
      const request = ++generation.current;
      try {
        const branches = await api.repositories.branches({ projectId, repository, fresh });
        if (request === generation.current && currentRepository.current === repository)
          setResult({ repository, branches });
      } catch (caught) {
        if (request === generation.current && currentRepository.current === repository)
          onError(errorMessage(caught));
      }
    },
    [api, projectId, repository, onError],
  );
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
