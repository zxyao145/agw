import type {
  ExtensionApi,
  RepositoryBranch,
  RepositoryBranchList,
  RepositoryEvent,
} from "@agw/extension-sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readProxyUrl } from "./proxy-settings";
import { broadcastRefsChanged } from "./refs-events";
import type { RefPickerGroup } from "./ui";
import { errorMessage, useViewVisible } from "./view";
import type { GitDialogRequest, GitDialogResult } from "./workspace-dialog";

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

export type BranchSource = {
  api: ExtensionApi;
  projectId: string;
  repository: string;
  branches: RepositoryBranchList;
};

// 本地分支用于检查 worktree 和操作目标，远程分支由用户按需加载。
// Worktree and target checks need all locals. Remote pages load on demand.
export async function loadLocalBranches(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  first: RepositoryBranchList,
  fresh = false,
): Promise<RepositoryBranchList> {
  if (!first.hasMore || first.remote.length) return first;
  const local = [...first.local];
  let page = first;
  while (page.hasMore && !page.remote.length) {
    if (!page.local.length) throw new Error("Empty branch page.");
    page = await api.repositories.branches({ projectId, repository, skip: local.length, fresh });
    local.push(...page.local);
  }
  return { ...page, local };
}

export async function findRemoteBranch(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  name: string,
  branches?: RepositoryBranchList,
) {
  const match = branches?.remote.find((item) => item.name === name);
  if (match || (branches && !branches.hasMore)) return match;
  const page = await api.repositories.branches({
    projectId,
    repository,
    remoteOnly: true,
    query: name,
    exact: true,
    fresh: true,
  });
  return page.remote.find((item) => item.name === name);
}

export function useRemoteBranch(
  api: ExtensionApi,
  projectId: string,
  repository: string | undefined,
  branches: RepositoryBranchList | null,
  name: string | undefined,
) {
  const [match, setMatch] = useState<{
    branches: RepositoryBranchList;
    branch: RepositoryBranch;
  }>();
  const visible = branches?.remote.find((item) => item.name === name);
  useEffect(() => {
    if (!repository || !name || visible || !branches?.hasMore) return;
    let active = true;
    void findRemoteBranch(api, projectId, repository, name, branches).then(
      (branch) => {
        if (active && branch) setMatch({ branches, branch });
      },
      (caught) => {
        if (active) api.ui.notify({ type: "error", message: errorMessage(caught) });
      },
    );
    return () => {
      active = false;
    };
  }, [api, projectId, repository, branches, name, visible]);
  return (
    visible ??
    (match && match.branches === branches && match.branch.name === name ? match.branch : undefined)
  );
}

type RemotePage = {
  remote: RepositoryBranch[];
  skip: number;
  hasMore: boolean;
  loading: boolean;
  error: string;
};

export function useRemoteBranches(
  source: BranchSource | undefined,
  filter: string,
  searchSubjects = false,
) {
  const { api, projectId, repository, branches } = source ?? {};
  const query = branches?.hasMore ? filter.trim() : "";
  const initial = useMemo<RemotePage>(() => {
    const remote = query ? [] : (branches?.remote ?? []);
    return {
      remote,
      skip: remote.length,
      hasMore: Boolean(branches?.hasMore),
      loading: false,
      error: "",
    };
  }, [branches, query, projectId, repository]);
  const [result, setResult] = useState<{ initial: RemotePage; page: RemotePage }>();
  const request = useRef<RemotePage | null>(null);
  const load = useCallback(
    async (page: RemotePage) => {
      if (!api || !projectId || !repository || request.current === initial) return;
      request.current = initial;
      setResult({ initial, page: { ...page, loading: true, error: "" } });
      try {
        const next = await api.repositories.branches({
          projectId,
          repository,
          remoteOnly: true,
          skip: page.skip,
          ...(query && { query, searchSubjects }),
          fresh: true,
        });
        if (request.current !== initial) return;
        const remote = new Map(page.remote.map((item) => [item.name, item]));
        for (const item of next.remote) remote.set(item.name, item);
        setResult({
          initial,
          page: {
            remote: [...remote.values()],
            skip: page.skip + next.remote.length,
            hasMore: next.hasMore,
            loading: false,
            error: "",
          },
        });
      } catch (caught) {
        if (request.current === initial)
          setResult({ initial, page: { ...page, error: errorMessage(caught) } });
      } finally {
        if (request.current === initial) request.current = null;
      }
    },
    [api, projectId, repository, initial, query, searchSubjects],
  );
  useEffect(() => {
    const timer = query ? setTimeout(() => void load(initial), 200) : undefined;
    return () => {
      clearTimeout(timer);
      request.current = null;
    };
  }, [initial, query, load]);
  const current = result?.initial === initial ? result.page : initial;
  return {
    ...current,
    loading: current.loading || (Boolean(query) && current === initial),
    loadMore: () => void load(current),
  };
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

export async function selectRemote(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  operation: "Push" | "Fetch",
  upstream?: string | null,
) {
  const { remotes } = await api.repositories.references({ projectId, repository, fresh: true });
  if (!remotes.length) throw new Error("Add a remote in More → Remotes.");
  if (remotes.length === 1) return remotes[0];
  const initial = remotes.find((name) => upstream?.startsWith(name + "/")) ?? remotes[0]!;
  const choice = await api.ui.showWorkspaceDialog<GitDialogResult>("operation-dialog", {
    kind: "pick-remote",
    remotes,
    initial,
    operation,
  } satisfies GitDialogRequest);
  return choice?.remote;
}

export async function fetchRepositoryRefs(
  api: ExtensionApi,
  projectId: string,
  repository: string,
  options: { remoteBranch?: string; remote?: string; skipSender?: boolean } = {},
): Promise<RepositoryBranchList> {
  const proxyUrl = await readProxyUrl(api);
  const branches = await api.repositories.fetch({
    projectId,
    repository,
    proxyUrl,
    ...(options.remote && { remote: options.remote }),
    ...(options.remoteBranch && { remoteBranch: options.remoteBranch }),
  });
  broadcastRefsChanged(api, projectId, repository, { skipSender: options.skipSender });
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
    async (fresh = false, firstPage?: RepositoryBranchList) => {
      if (!repository) return;
      const request = ++generation.current;
      try {
        const first =
          firstPage ?? (await api.repositories.branches({ projectId, repository, fresh }));
        const branches = await loadLocalBranches(api, projectId, repository, first, fresh);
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
  refresh: (firstPage: RepositoryBranchList) => Promise<void>,
  onError: (message: string) => void,
) {
  const [fetching, setFetching] = useState(false);
  const pending = useRef<{ repository: string; request: Promise<RepositoryBranchList> } | null>(
    null,
  );

  function refreshOnChange(change: RepositoryEvent, reload: () => Promise<void>) {
    if (change === "files") return;
    const fetch = pending.current;
    // 重连时复用正在读取的分支列表，后续 refs 通知仍会触发刷新。
    // Reuse the pending branch page on reconnect. Later ref notifications still trigger a refresh.
    if (change === "ready" && fetch && fetch.repository === repository)
      return fetch.request.then(
        () => undefined,
        () => reload(),
      );
    return reload();
  }

  async function fetchAndRefresh() {
    if (!repository) return;
    setFetching(true);
    onError("");
    try {
      const remote = await selectRemote(api, projectId, repository, "Fetch");
      if (!remote) return;
      const request = fetchRepositoryRefs(api, projectId, repository, {
        remote,
        skipSender: true,
      });
      pending.current = { repository, request };
      const firstPage = await request.finally(() => {
        pending.current = null;
      });
      await refresh(firstPage);
    } catch (caught) {
      onError(errorMessage(caught));
    } finally {
      setFetching(false);
    }
  }
  return { fetching, fetchAndRefresh, refreshOnChange };
}
