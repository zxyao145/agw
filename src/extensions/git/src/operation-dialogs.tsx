import type {
  ExtensionApi,
  RepositoryBranch,
  RepositoryBranchList,
  RepositoryBranchUpdate,
  RepositoryCommit,
  RepositoryFastForward,
} from "@agw/extension-sdk";
import { useCallback, useEffect, useState } from "react";
import { broadcastRefsChanged } from "./refs-events";
import {
  branchRefGroups,
  fetchRepositoryRefs,
  findRemoteBranch,
  loadLocalBranches,
  remoteBranchName,
  useRemoteBranch,
} from "./repository-refs";
import { saveSidebarSelection } from "./sidebar-selection";
import { errorMessage } from "./view";
import { Dialog, InlineAlert, RadioGroup, RefPicker, TextField, type RefPickerGroup } from "./ui";

export type OperationDialogProps = {
  api: ExtensionApi;
  projectId: string;
  repository: string;
  branches: RepositoryBranchList;
  open: boolean;
  onClose(): void;
  onError?(caught: unknown): void;
  onSuccess?(message: string): void;
};

function branchOptions(branches: RepositoryBranchList): RefPickerGroup[] {
  const remoteGroups = new Map<string, RepositoryBranch[]>();
  for (const branch of branches.remote) {
    const separator = branch.name.indexOf("/");
    const remote = separator < 0 ? branch.name : branch.name.slice(0, separator);
    const group = remoteGroups.get(remote) ?? [];
    group.push(branch);
    remoteGroups.set(remote, group);
  }
  return [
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
    ...[...remoteGroups].map(([remote, values]) => ({
      label: remote,
      options: values.map((branch) => ({
        value: branch.name,
        label: remoteBranchName(branch.name),
        description: branch.subject,
        kind: "remote" as const,
      })),
    })),
  ];
}

function localOptions(branches: RepositoryBranchList): RefPickerGroup[] {
  return [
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
  ];
}

export function remoteOptions(branches: RepositoryBranchList): RefPickerGroup[] {
  return branchOptions(branches).filter((group) => group.label !== "Local");
}

function branchByName(branches: RepositoryBranchList, name: string): RepositoryBranch | undefined {
  return branches.local.find((branch) => branch.name === name);
}

function targetError(branches: RepositoryBranchList, target: string): string {
  const branch = branchByName(branches, target);
  if (!branch) return `Local branch ${target} is unavailable.`;
  if (branch.checkedOutOutsideProject)
    return `Branch ${target} is checked out outside the Project.`;
  return "";
}

function WhatWillHappen({ branches, target }: { branches: RepositoryBranchList; target: string }) {
  const branch = branchByName(branches, target);
  const issue = targetError(branches, target);
  if (issue)
    return (
      <InlineAlert tone="error" title="What will happen">
        {issue}
      </InlineAlert>
    );
  return (
    <div className="ui-what-will-happen">
      <strong>What will happen</strong>
      {branch?.checkout == null
        ? `${target} is not checked out. Only the branch moves; no files change.`
        : `${target} is checked out at ${branch.checkout || "Project root"}. ` +
          "Files there are updated; local changes to other files are kept."}
    </div>
  );
}

export function useOperation({
  api,
  projectId,
  repository,
  onClose,
  onError,
  onSuccess,
}: Pick<
  OperationDialogProps,
  "api" | "projectId" | "repository" | "onClose" | "onError" | "onSuccess"
>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const run = useCallback(
    async <T,>(operation: () => Promise<T>, successMessage: (value: T) => string) => {
      setBusy(true);
      setError("");
      let value: T;
      try {
        value = await operation();
      } catch (caught) {
        if (onError) onError(caught);
        else setError(errorMessage(caught));
        setBusy(false);
        return null;
      }
      setBusy(false);
      const message = successMessage(value);
      broadcastRefsChanged(api, projectId, repository);
      if (onSuccess) onSuccess(message);
      else api.ui.notify({ type: "success", message });
      onClose();
      return value;
    },
    [api, onClose, onError, onSuccess, projectId, repository],
  );

  return { busy, error, run };
}

function updateMessage(operation: string, update: RepositoryBranchUpdate, count?: number): string {
  if (update.before === update.after) return `${update.branch} is already up to date.`;
  const created = count ?? update.created.length;
  return created === 0
    ? `${operation}.`
    : `${operation} (${created} new ${created === 1 ? "commit" : "commits"}).`;
}

function mergeMessage(source: string, target: string, local: boolean, remote: boolean): string {
  if (local) return `Merge branch '${source}' into ${target}`;
  if (remote) return `Merge remote-tracking branch '${source}' into ${target}`;
  return `Merge commit '${source.slice(0, 12)}' into ${target}`;
}

export function MergeDialog({
  api,
  projectId,
  repository,
  branches,
  open,
  initialTarget,
  initialSource,
  sourceDirty = false,
  onClose,
  onError,
  onSuccess,
}: OperationDialogProps & {
  initialTarget?: string;
  initialSource?: string;
  sourceDirty?: boolean;
}) {
  const [target, setTarget] = useState(initialTarget ?? branches.defaultBranch);
  const [selectedSource, setSource] = useState(
    initialSource ?? branchByName(branches, target)?.upstream,
  );
  const origin = useRemoteBranch(
    api,
    projectId,
    repository,
    branches,
    selectedSource ? undefined : remoteCandidate(branches, target),
  );
  const source = selectedSource ?? origin?.name ?? "";
  const local = Boolean(branchByName(branches, source));
  const remote = !local && source.includes("/");
  const [fastForward, setFastForward] = useState<RepositoryFastForward>(local ? "never" : "allow");
  const [message, setMessage] = useState(mergeMessage(source, target, local, remote));
  const operation = useOperation({ api, projectId, repository, onClose, onError, onSuccess });
  const targetProblem = targetError(branches, target);
  const showMessage = fastForward !== "only";

  useEffect(() => {
    setFastForward(local ? "never" : "allow");
    setMessage(mergeMessage(source, target, local, remote));
  }, [local, remote, source, target]);

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title={`Merge into ${target || "branch"}`}
      size="md"
      busy={operation.busy}
      error={operation.error}
      submitLabel="Merge"
      submitDisabledReason={targetProblem || (!source ? "Choose a source reference." : undefined)}
      onSubmit={() =>
        void operation.run(
          () =>
            api.repositories.merge({
              projectId,
              repository,
              target,
              source,
              fastForward,
              message: showMessage ? message : undefined,
            }),
          (update) => updateMessage(`Merged ${source} into ${target}`, update),
        )
      }
    >
      <label className="ui-field">
        Into
        <RefPicker
          aria-label="Into"
          groups={localOptions(branches)}
          value={target}
          onValueChange={setTarget}
        />
      </label>
      <label className="ui-field">
        From
        <RefPicker
          aria-label="From"
          allowCommit
          source={{ api, projectId, repository, branches, groups: branchOptions }}
          value={source}
          onValueChange={setSource}
        />
      </label>
      <WhatWillHappen branches={branches} target={target} />
      {sourceDirty && (
        <InlineAlert tone="warning">
          The source worktree has uncommitted changes. Those changes will not be merged.
        </InlineAlert>
      )}
      <RadioGroup
        label="Merge mode"
        value={fastForward}
        onValueChange={(value) => setFastForward(value as RepositoryFastForward)}
        items={[
          { value: "never", label: "Create a merge commit" },
          { value: "allow", label: "Fast-forward when possible" },
          { value: "only", label: "Fast-forward only" },
        ]}
      />
      {showMessage && (
        <TextField
          label="Message"
          name="message"
          value={message}
          onChange={(event) => setMessage(event.target.value)}
        />
      )}
    </Dialog>
  );
}

export function RebaseDialog({
  api,
  projectId,
  repository,
  branches,
  open,
  initialTarget,
  initialUpstream,
  onClose,
  onError,
  onSuccess,
}: OperationDialogProps & { initialTarget?: string; initialUpstream?: string }) {
  const [target, setTarget] = useState(initialTarget ?? branches.defaultBranch);
  const [upstream, setUpstream] = useState(
    initialUpstream ?? branchByName(branches, target)?.upstream ?? "",
  );
  const operation = useOperation({ api, projectId, repository, onClose, onError, onSuccess });
  const targetProblem = targetError(branches, target);

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title={`Rebase ${target || "branch"}`}
      size="md"
      busy={operation.busy}
      error={operation.error}
      submitLabel="Rebase"
      submitDisabledReason={
        targetProblem || (!upstream ? "Choose an upstream reference." : undefined)
      }
      onSubmit={() =>
        void operation.run(
          async () => {
            if (upstream.includes("/") && !branchByName(branches, upstream))
              await fetchRepositoryRefs(api, projectId, repository, { remoteBranch: upstream });
            return api.repositories.rebase({ projectId, repository, target, upstream });
          },
          (update) => updateMessage(`Rebased ${target} onto ${upstream}`, update),
        )
      }
    >
      <label className="ui-field">
        Branch
        <RefPicker
          aria-label="Branch"
          groups={localOptions(branches)}
          value={target}
          onValueChange={setTarget}
        />
      </label>
      <label className="ui-field">
        Onto
        <RefPicker
          aria-label="Onto"
          allowCommit
          source={{ api, projectId, repository, branches, groups: branchRefGroups }}
          value={upstream}
          onValueChange={setUpstream}
        />
      </label>
      <WhatWillHappen branches={branches} target={target} />
      <InlineAlert tone="warning">
        Rebasing rewrites the commits of {target}. If it was pushed, pushing it again needs a force
        push.
      </InlineAlert>
    </Dialog>
  );
}

export function CherryPickDialog({
  api,
  projectId,
  repository,
  branches,
  commits,
  open,
  initialTarget,
  onClose,
  onSuccess,
}: OperationDialogProps & {
  commits: readonly RepositoryCommit[];
  initialTarget?: string;
}) {
  const storageKey = `bare-repository:${projectId}:${repository}:cherry-pick-target`;
  const [target, setTarget] = useState(
    () => initialTarget ?? localStorage.getItem(storageKey) ?? branches.defaultBranch,
  );
  const operation = useOperation({ api, projectId, repository, onClose, onSuccess });
  const targetProblem = targetError(branches, target);
  const hasMergeCommit = commits.some((commit) => commit.parents.length > 1);
  const ordered = [...commits];

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title="Cherry-pick commits"
      size="md"
      busy={operation.busy}
      error={operation.error}
      submitLabel={`Cherry-pick ${ordered.length}`}
      submitDisabledReason={
        targetProblem ||
        (ordered.length === 0
          ? "Select at least one commit."
          : hasMergeCommit
            ? "Merge commits cannot be cherry-picked."
            : undefined)
      }
      onSubmit={() =>
        void operation
          .run(
            () =>
              api.repositories.cherryPick({
                projectId,
                repository,
                target,
                commits: ordered.map((commit) => commit.id),
              }),
            (update) =>
              updateMessage(
                `Cherry-picked ${ordered.length} commits onto ${target}`,
                update,
                ordered.length,
              ),
          )
          .then((update) => {
            if (update) localStorage.setItem(storageKey, target);
          })
      }
    >
      <label className="ui-field">
        Target
        <RefPicker
          aria-label="Target"
          groups={localOptions(branches)}
          value={target}
          onValueChange={setTarget}
        />
      </label>
      <WhatWillHappen branches={branches} target={target} />
      {hasMergeCommit && (
        <InlineAlert tone="error">Merge commits cannot be cherry-picked.</InlineAlert>
      )}
      <ol className="operation-commit-list">
        {ordered.map((commit) => (
          <li key={commit.id}>
            <code>{commit.id.slice(0, 7)}</code>
            <span>{commit.subject}</span>
          </li>
        ))}
      </ol>
    </Dialog>
  );
}

export function NewBranchDialog({
  api,
  projectId,
  repository,
  branches,
  open,
  initialStartPoint,
  fixedStartPoint = false,
  onClose,
  onError,
  onSuccess,
}: OperationDialogProps & {
  initialStartPoint?: string;
  fixedStartPoint?: boolean;
}) {
  const [name, setName] = useState("");
  const [startPoint, setStartPoint] = useState(initialStartPoint ?? branches.defaultBranch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    const branch = name.trim();
    setBusy(true);
    setError("");
    try {
      await api.repositories.createBranch({ projectId, repository, name: branch, startPoint });
    } catch (caught) {
      if (onError) onError(caught);
      else setError(errorMessage(caught));
      setBusy(false);
      return;
    }
    setBusy(false);
    saveSidebarSelection(projectId, { repository, branch });
    const message = `Created branch ${branch}.`;
    broadcastRefsChanged(api, projectId, repository, { selectBranch: branch });
    if (onSuccess) onSuccess(message);
    else api.ui.notify({ type: "success", message });
    onClose();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title="New branch"
      busy={busy}
      error={error}
      submitLabel="Create branch"
      submitDisabledReason={
        !name.trim()
          ? "Enter a branch name."
          : branches.local.some((branch) => branch.name === name.trim())
            ? "This branch already exists."
            : !startPoint
              ? "Choose a start point."
              : undefined
      }
      onSubmit={() => void submit()}
    >
      <TextField
        label="Name"
        name="name"
        required
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="feature-name"
      />
      <label className="ui-field">
        Start point
        <RefPicker
          aria-label="Start point"
          allowCommit
          source={{ api, projectId, repository, branches, groups: branchOptions }}
          value={startPoint}
          fixed={
            fixedStartPoint && initialStartPoint
              ? { value: initialStartPoint, label: `Commit ${initialStartPoint.slice(0, 7)}` }
              : undefined
          }
          onValueChange={setStartPoint}
        />
      </label>
      <p>The new branch is not checked out.</p>
    </Dialog>
  );
}

function remoteCandidate(branches: RepositoryBranchList, target: string): string {
  const branch = branchByName(branches, target);
  return branch?.upstream && !branch.upstreamGone && branch.upstream.includes("/")
    ? branch.upstream
    : (branches.remote.find((item) => remoteBranchName(item.name) === target)?.name ??
        `origin/${target}`);
}

export function UpdateRemoteDialog({
  api,
  projectId,
  repository,
  branches: initialBranches,
  open,
  initialTarget,
  onClose,
  onError,
  onSuccess,
}: OperationDialogProps & { initialTarget?: string }) {
  const [branches, setBranches] = useState(initialBranches);
  const [target, setTarget] = useState(initialTarget ?? initialBranches.defaultBranch);
  const [remote, setRemote] = useState("");
  const [mode, setMode] = useState<"only" | "merge" | "rebase">("only");
  const operation = useOperation({ api, projectId, repository, onClose, onError, onSuccess });
  const targetProblem = targetError(branches, target);
  const candidate = useRemoteBranch(
    api,
    projectId,
    repository,
    branches,
    remote ? undefined : remoteCandidate(branches, target),
  );
  const selectedRemote = remote || candidate?.name || "";

  async function updateFromRemote() {
    const first = await fetchRepositoryRefs(api, projectId, repository, {
      remoteBranch:
        mode === "rebase" || !selectedRemote.startsWith("origin/")
          ? selectedRemote || undefined
          : undefined,
    });
    const fetched = await loadLocalBranches(api, projectId, repository, first);
    setBranches(fetched);
    const source =
      selectedRemote ||
      (
        await findRemoteBranch(
          api,
          projectId,
          repository,
          remoteCandidate(fetched, target),
          fetched,
        )
      )?.name;
    if (!source) throw new Error("Choose a remote branch.");

    const update =
      mode === "rebase"
        ? await api.repositories.rebase({ projectId, repository, target, upstream: source })
        : await api.repositories.merge({
            projectId,
            repository,
            target,
            source,
            fastForward: mode === "only" ? "only" : "allow",
          });
    return { update, source };
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title={`Update ${target || "branch"} from remote`}
      size="md"
      busy={operation.busy}
      error={operation.error}
      submitLabel="Update"
      submitDisabledReason={targetProblem}
      onSubmit={() =>
        void operation.run(updateFromRemote, ({ update, source }) =>
          updateMessage(`Updated ${target} from ${source}`, update),
        )
      }
    >
      <label className="ui-field">
        Branch
        <RefPicker
          aria-label="Branch"
          groups={localOptions(branches)}
          value={target}
          onValueChange={(value) => {
            setTarget(value);
            setRemote("");
            setMode("only");
          }}
        />
      </label>
      <label className="ui-field">
        Remote
        <RefPicker
          aria-label="Remote"
          source={{ api, projectId, repository, branches, groups: remoteOptions }}
          value={selectedRemote}
          onValueChange={setRemote}
          disabled={!branches.remote.length && !branches.hasMore}
          placeholder="Find matching branch on update"
        />
      </label>
      <WhatWillHappen branches={branches} target={target} />
      <RadioGroup
        label="Update mode"
        value={mode}
        onValueChange={(value) => setMode(value as typeof mode)}
        items={[
          { value: "only", label: "Fast-forward only" },
          { value: "merge", label: "Merge" },
          { value: "rebase", label: "Rebase" },
        ]}
      />
    </Dialog>
  );
}
