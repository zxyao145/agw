import type {
  ExtensionApi,
  RepositoryBranchList,
  RepositoryCommit,
  RepositoryWorkspaceState,
  WorkspaceRepository,
} from "@agw/extension-sdk";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { CloneDialog, FeatureDialog, isoDate, PushDialog, SwitchBranchDialog } from "./dialogs";
import {
  CherryPickDialog,
  MergeDialog,
  NewBranchDialog,
  RebaseDialog,
  UpdateRemoteDialog,
} from "./operation-dialogs";
import { readProxyUrl } from "./proxy-settings";
import { broadcastRefsChanged } from "./refs-events";
import { loadLocalBranches } from "./repository-refs";
import { Spinner } from "./ui";
import { errorMessage } from "./view";
import { FileActionDialog, type FileAction } from "./file-actions";
import { HistoryActionDialog, type HistoryAction } from "./history-actions";
import { ReferenceDialog, RemoteDialog, type ReferenceAction } from "./reference-actions";

export type GitDialogRequest = { notifyErrors?: boolean } & (
  | { kind: "clone" }
  | { kind: "pick-remote"; remotes: string[]; initial: string; operation: string }
  | { kind: "push"; repository: string; source: string; destination: string; setUpstream: boolean }
  | {
      kind: "feature";
      feature?: string;
      repositories: WorkspaceRepository[];
      existingFeatures: string[];
      selectedRepository?: string;
    }
  | { kind: "switch"; feature: string; repository: string; current: string }
  | ({ repository: string } & (
      | FileAction
      | HistoryAction
      | ReferenceAction
      | { kind: "merge"; target: string; source?: string; sourceDirty?: boolean }
      | { kind: "rebase"; target: string; upstream?: string }
      | { kind: "new-branch"; startPoint?: string; fixedStartPoint?: boolean }
      | { kind: "update-remote"; target: string }
      | { kind: "cherry-pick"; commits: readonly RepositoryCommit[]; target?: string }
    ))
);

export type GitDialogResult = {
  remote?: string;
  pushMode?: "normal" | "force";
  message?: string;
  feature?: string;
  checkout?: { name: string; branch: string };
};

export function GitWorkspaceDialog({
  api,
  request,
  identity,
  onClose,
  onSuccess,
}: {
  api: ExtensionApi;
  request: GitDialogRequest;
  identity?: object;
  onClose(): void;
  onSuccess?(result: GitDialogResult): void;
}) {
  const handleResult = useEffectEvent((result: GitDialogResult | null) => {
    if (result) {
      if (result.message) api.ui.notify({ type: "success", message: result.message });
      onSuccess?.(result);
    }
    onClose();
  });
  const open = useEffectEvent((signal: AbortSignal) =>
    api.ui.showWorkspaceDialog<GitDialogResult>(
      "operation-dialog",
      JSON.parse(JSON.stringify(request)),
      { signal },
    ),
  );
  useEffect(() => {
    const controller = new AbortController();
    void open(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) handleResult(result);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        api.ui.notify({ type: "error", message: errorMessage(error) });
        handleResult(null);
      },
    );
    return () => controller.abort();
  }, [api, identity]);
  return null;
}

export function GitDialogContent({
  api,
  projectId,
  request,
  onClose,
}: {
  api: ExtensionApi;
  projectId: string;
  request: GitDialogRequest;
  onClose(result: GitDialogResult | null): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const completed = useRef<GitDialogResult | null>(null);
  const notifyError = (caught: unknown) =>
    api.ui.notify({ type: "error", message: errorMessage(caught) });
  const cancel = () => onClose(null);
  const [branches, setBranches] = useState<RepositoryBranchList>();
  const repository =
    "repository" in request && request.kind !== "push" ? request.repository : undefined;
  const failLoad = useEffectEvent((caught: unknown) => {
    notifyError(caught);
    cancel();
  });
  useEffect(() => {
    if (!repository) return;
    let active = true;
    void api.repositories
      .branches({ projectId, repository })
      .then((page) => loadLocalBranches(api, projectId, repository, page))
      .then(
        (value) => {
          if (active) setBranches(value);
        },
        (caught) => {
          if (active) failLoad(caught);
        },
      );
    return () => {
      active = false;
    };
  }, [api, projectId, repository]);

  async function run(
    operation: () => Promise<RepositoryWorkspaceState>,
    message: string,
    repositories: string[],
    result?: (state: RepositoryWorkspaceState) => GitDialogResult,
    signal?: AbortSignal,
  ) {
    setBusy(true);
    setError("");
    try {
      const state = await operation();
      if (signal?.aborted) return;
      for (const repository of new Set(
        repositories.length ? repositories : state.repositories.map((item) => item.name),
      ))
        broadcastRefsChanged(api, projectId, repository);
      onClose({ message, ...result?.(state) });
    } catch (caught) {
      if (signal?.aborted) return;
      if (request.notifyErrors) notifyError(caught);
      setError(errorMessage(caught));
      setBusy(false);
    }
  }

  if (request.kind === "pick-remote")
    return <RemoteDialog {...request} onClose={(remote) => onClose(remote ? { remote } : null)} />;
  if (request.kind === "push")
    return (
      <PushDialog
        {...request}
        onClose={cancel}
        onSubmit={(force) => onClose({ pushMode: force ? "force" : "normal" })}
      />
    );
  if (request.kind === "clone")
    return (
      <CloneDialog
        busy={busy}
        error={error}
        onClose={cancel}
        onSubmit={(input, signal) =>
          void run(
            async () =>
              api.repositories.clone(
                { projectId, ...input, proxyUrl: await readProxyUrl(api, signal) },
                { signal },
              ),
            "Repository cloned.",
            [],
            undefined,
            signal,
          )
        }
      />
    );
  if (request.kind === "feature")
    return (
      <FeatureDialog
        feature={request.feature}
        repositories={request.repositories}
        busy={busy}
        error={error}
        onClose={cancel}
        onSubmit={(input) =>
          void run(
            () =>
              api.repositories.createFeature({
                projectId,
                feature: request.feature,
                date: isoDate(),
                ...input,
              }),
            "Feature worktrees created.",
            input.repositories,
            (state) => {
              const feature = request.feature
                ? state.features.find((item) => item.name === request.feature)
                : state.features.find((item) => !request.existingFeatures.includes(item.name));
              if (!feature) return {};
              const checkout =
                feature.repositories.find((item) => item.name === request.selectedRepository) ??
                feature.repositories[0];
              return {
                feature: feature.name,
                ...(checkout?.branch && {
                  checkout: { name: checkout.name, branch: checkout.branch },
                }),
              };
            },
          )
        }
      />
    );
  if (!branches) return <Spinner label="Loading branches" />;
  if (request.kind === "switch")
    return (
      <SwitchBranchDialog
        repository={request.repository}
        current={request.current}
        branches={branches.local.map((branch) => branch.name)}
        busy={busy}
        error={error}
        onClose={cancel}
        onSubmit={(input) =>
          void run(
            () =>
              api.repositories.switchBranch({
                projectId,
                feature: request.feature,
                repository: request.repository,
                ...input,
              }),
            `${request.repository} switched to ${input.branch}.`,
            [request.repository],
          )
        }
      />
    );

  const operation = {
    api,
    projectId,
    repository: request.repository,
    branches,
    open: true,
    onClose: () => onClose(completed.current),
    onError: request.notifyErrors ? notifyError : undefined,
    onSuccess: (message: string) => {
      completed.current = { message };
    },
  };
  switch (request.kind) {
    case "edit-history":
      return <HistoryActionDialog {...operation} request={request} />;
    case "blame":
    case "discard":
      return <FileActionDialog {...operation} request={request} />;
    case "rename-branch":
    case "set-upstream":
    case "delete-remote-branch":
    case "remotes":
    case "tags":
      return <ReferenceDialog {...operation} request={request} />;
    case "merge":
      return (
        <MergeDialog
          {...operation}
          initialTarget={request.target}
          initialSource={request.source}
          sourceDirty={request.sourceDirty}
        />
      );
    case "rebase":
      return (
        <RebaseDialog
          {...operation}
          initialTarget={request.target}
          initialUpstream={request.upstream}
        />
      );
    case "new-branch":
      return (
        <NewBranchDialog
          {...operation}
          initialStartPoint={request.startPoint}
          fixedStartPoint={request.fixedStartPoint}
        />
      );
    case "update-remote":
      return <UpdateRemoteDialog {...operation} initialTarget={request.target} />;
    case "cherry-pick":
      return (
        <CherryPickDialog {...operation} commits={request.commits} initialTarget={request.target} />
      );
  }
}
