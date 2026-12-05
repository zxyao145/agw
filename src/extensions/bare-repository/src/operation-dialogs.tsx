import type {
  ExtensionApi,
  RepositoryBranch,
  RepositoryBranchList,
  RepositoryBranchUpdate,
  RepositoryCommit,
  RepositoryCompare,
  RepositoryFastForward,
} from "@agw/extension-sdk";
import { useCallback, useEffect, useMemo, useState } from "react";
import { broadcastRefsChanged } from "./refs-events";
import { fetchRepositoryRefs, remoteBranchName } from "./repository-refs";
import { saveSidebarSelection } from "./sidebar-selection";
import { errorMessage } from "./view";
import { Dialog, InlineAlert, RadioGroup, RefPicker, TextField, type RefPickerGroup } from "./ui";

type OperationDialogProps = {
  api: ExtensionApi;
  projectId: string;
  repository: string;
  branches: RepositoryBranchList;
  open: boolean;
  onClose(): void;
  onSuccess?(): void;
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

function remoteOptions(branches: RepositoryBranchList): RefPickerGroup[] {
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

function useOperation({
  api,
  projectId,
  repository,
  onClose,
  onSuccess,
}: Pick<OperationDialogProps, "api" | "projectId" | "repository" | "onClose" | "onSuccess">) {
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
        setError(errorMessage(caught));
        setBusy(false);
        return null;
      }
      setBusy(false);
      api.ui.notify({ type: "success", message: successMessage(value) });
      broadcastRefsChanged(api, projectId, repository);
      onSuccess?.();
      onClose();
      return value;
    },
    [api, onClose, onSuccess, projectId, repository],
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
  onSuccess,
}: OperationDialogProps & {
  initialTarget?: string;
  initialSource?: string;
  sourceDirty?: boolean;
}) {
  const [target, setTarget] = useState(initialTarget ?? branches.defaultBranch);
  const defaultSource =
    initialSource ??
    branchByName(branches, target)?.upstream ??
    (branches.remote.some((branch) => branch.name === `origin/${target}`)
      ? `origin/${target}`
      : "");
  const [source, setSource] = useState(defaultSource);
  const [fastForward, setFastForward] = useState<RepositoryFastForward>(
    branchByName(branches, defaultSource)?.name === defaultSource ? "never" : "allow",
  );
  const [message, setMessage] = useState(
    mergeMessage(
      source,
      target,
      Boolean(branchByName(branches, source)),
      branches.remote.some((branch) => branch.name === source),
    ),
  );
  const [comparison, setComparison] = useState<RepositoryCompare | null>(null);
  const [comparisonError, setComparisonError] = useState("");
  const operation = useOperation({ api, projectId, repository, onClose, onSuccess });
  const groups = useMemo(() => branchOptions(branches), [branches]);
  const local = Boolean(branchByName(branches, source));
  const remote = branches.remote.some((branch) => branch.name === source);
  const targetProblem = targetError(branches, target);

  useEffect(() => {
    setFastForward(local ? "never" : "allow");
    setMessage(mergeMessage(source, target, local, remote));
  }, [local, remote, source, target]);

  useEffect(() => {
    if (!open || !target || !source) {
      setComparison(null);
      setComparisonError("");
      return;
    }
    let active = true;
    setComparison(null);
    setComparisonError("");
    api.repositories
      .compare({ projectId, repository, left: target, right: source })
      .then((value) => active && setComparison(value))
      .catch((caught: unknown) => active && setComparisonError(errorMessage(caught)));
    return () => {
      active = false;
    };
  }, [api, open, projectId, repository, source, target]);

  const alreadyUpdated = comparison?.right.count === 0;
  const canFastForward = comparison?.left.count === 0;
  const diverged = Boolean(comparison && comparison.left.count > 0 && comparison.right.count > 0);
  const fastForwardOnlyBlocked = fastForward === "only" && diverged;
  const showMessage = fastForward === "never" || !canFastForward;

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title={`Merge into ${target || "branch"}`}
      size="md"
      busy={operation.busy}
      error={operation.error || comparisonError}
      submitLabel="Merge"
      submitDisabledReason={
        targetProblem ||
        (!source
          ? "Choose a source reference."
          : !comparison
            ? "A comparison is required."
            : alreadyUpdated
              ? "Already up to date."
              : fastForwardOnlyBlocked
                ? "The branches have diverged."
                : undefined)
      }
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
          (update) =>
            updateMessage(
              `Merged ${source} into ${target}`,
              update,
              showMessage ? undefined : comparison?.right.count,
            ),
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
          groups={groups}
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
          {
            value: "only",
            label: "Fast-forward only",
            description: fastForwardOnlyBlocked
              ? `${target} and ${source} have diverged.`
              : undefined,
          },
        ]}
      />
      {alreadyUpdated && <p>Already up to date.</p>}
      {comparison && !alreadyUpdated && (
        <div className="operation-preview" aria-label="Merge preview">
          <p>
            {comparison.right.count} commits from {source} will be included.
          </p>
          <ul>
            {comparison.right.commits.slice(0, 5).map((commit) => (
              <li key={commit.id}>{commit.subject}</li>
            ))}
          </ul>
          {comparison.right.count > 5 && (
            <small>And {comparison.right.count - 5} more commits.</small>
          )}
        </div>
      )}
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
  onSuccess,
}: OperationDialogProps & { initialTarget?: string; initialUpstream?: string }) {
  const [target, setTarget] = useState(initialTarget ?? branches.defaultBranch);
  const [upstream, setUpstream] = useState(
    initialUpstream ?? branchByName(branches, target)?.upstream ?? "",
  );
  const [comparison, setComparison] = useState<RepositoryCompare | null>(null);
  const [comparisonError, setComparisonError] = useState("");
  const operation = useOperation({ api, projectId, repository, onClose, onSuccess });
  const groups = useMemo(() => branchOptions(branches), [branches]);
  const targetProblem = targetError(branches, target);

  useEffect(() => {
    if (!open || !target || !upstream) {
      setComparison(null);
      setComparisonError("");
      return;
    }
    let active = true;
    setComparison(null);
    setComparisonError("");
    api.repositories
      .compare({ projectId, repository, left: upstream, right: target })
      .then((value) => active && setComparison(value))
      .catch((caught: unknown) => active && setComparisonError(errorMessage(caught)));
    return () => {
      active = false;
    };
  }, [api, open, projectId, repository, target, upstream]);

  const replay =
    comparison?.right.commits.filter((commit) => !commit.equivalent && commit.parents.length < 2)
      .length ?? 0;
  const skipped = comparison?.right.commits.filter((commit) => commit.equivalent).length ?? 0;
  const droppedMerges =
    comparison?.right.commits.filter((commit) => commit.parents.length > 1).length ?? 0;
  const canChange = Boolean(
    comparison && (comparison.left.count > 0 || skipped > 0 || droppedMerges > 0 || replay > 0),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title={`Rebase ${target || "branch"}`}
      size="md"
      busy={operation.busy}
      error={operation.error || comparisonError}
      submitLabel="Rebase"
      submitDisabledReason={
        targetProblem ||
        (!upstream
          ? "Choose an upstream reference."
          : !comparison
            ? "A comparison is required."
            : !canChange
              ? "Already up to date."
              : undefined)
      }
      onSubmit={() =>
        void operation.run(
          () => api.repositories.rebase({ projectId, repository, target, upstream }),
          (update) => updateMessage(`Rebased ${target} onto ${upstream}`, update, replay),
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
          groups={groups}
          value={upstream}
          onValueChange={setUpstream}
        />
      </label>
      <WhatWillHappen branches={branches} target={target} />
      <p>
        Replaying {replay} commits, skipping {skipped} equivalent commits, and dropping{" "}
        {droppedMerges} merge commits.
      </p>
      <InlineAlert tone="warning">
        Rebasing rewrites the commits of {target}. If it was pushed, pushing it again needs a force
        push.
      </InlineAlert>
      {comparison?.left.count === 0 && comparison.right.count === 0 && (
        <p>
          {target} is already up to date with {upstream}.
        </p>
      )}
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
  onSuccess,
}: OperationDialogProps & {
  initialStartPoint?: string;
  fixedStartPoint?: boolean;
}) {
  const [name, setName] = useState("");
  const [startPoint, setStartPoint] = useState(initialStartPoint ?? branches.defaultBranch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const groups = useMemo(() => branchOptions(branches), [branches]);

  async function submit() {
    const branch = name.trim();
    setBusy(true);
    setError("");
    try {
      await api.repositories.createBranch({ projectId, repository, name: branch, startPoint });
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
      return;
    }
    setBusy(false);
    saveSidebarSelection(projectId, { repository, branch });
    api.ui.notify({ type: "success", message: `Created branch ${branch}.` });
    broadcastRefsChanged(api, projectId, repository, branch);
    onSuccess?.();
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
          groups={groups}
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

function defaultRemote(branches: RepositoryBranchList, target: string): string {
  const upstream = branchByName(branches, target)?.upstream;
  if (upstream && branches.remote.some((branch) => branch.name === upstream)) return upstream;
  return branches.remote.find((branch) => branch.name === `origin/${target}`)?.name ?? "";
}

export function UpdateRemoteDialog({
  api,
  projectId,
  repository,
  branches: initialBranches,
  open,
  initialTarget,
  onClose,
  onSuccess,
}: OperationDialogProps & { initialTarget?: string }) {
  const [branches, setBranches] = useState(initialBranches);
  const [target, setTarget] = useState(initialTarget ?? initialBranches.defaultBranch);
  const [remote, setRemote] = useState("");
  const [mode, setMode] = useState<"only" | "merge" | "rebase">("only");
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [comparison, setComparison] = useState<RepositoryCompare | null>(null);
  const [comparisonError, setComparisonError] = useState("");
  const operation = useOperation({ api, projectId, repository, onClose, onSuccess });
  const remoteGroups = useMemo(() => remoteOptions(branches), [branches]);
  const targetProblem = targetError(branches, target);
  const remoteChoices = remoteGroups.flatMap((group) => group.options);
  const remoteBranch = remoteChoices.find((branch) => branch.value === remote);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setFetching(true);
    setFetchError("");
    void fetchRepositoryRefs(api, projectId, repository, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setBranches(value);
        setRemote(defaultRemote(value, target));
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setFetchError(errorMessage(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) setFetching(false);
      });
    return () => controller.abort();
  }, [api, open, projectId, repository]);

  useEffect(() => {
    if (!open || !target || !remote) {
      setComparison(null);
      return;
    }
    let active = true;
    setComparison(null);
    setComparisonError("");
    api.repositories
      .compare({ projectId, repository, left: target, right: remote })
      .then((value) => active && setComparison(value))
      .catch((caught: unknown) => active && setComparisonError(errorMessage(caught)));
    return () => {
      active = false;
    };
  }, [api, open, projectId, remote, repository, target]);

  const diverged = Boolean(comparison && comparison.left.count > 0 && comparison.right.count > 0);
  const alreadyUpdated = comparison?.right.count === 0;
  const modeItems = [
    {
      value: "only",
      label: "Fast-forward only",
      disabled: diverged,
      description: diverged ? `${target} and ${remote} have diverged.` : undefined,
    },
    { value: "merge", label: "Merge" },
    { value: "rebase", label: "Rebase" },
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      title={`Update ${target || "branch"} from remote`}
      size="md"
      busy={fetching || operation.busy}
      cancellable
      error={operation.error || fetchError || comparisonError}
      submitLabel="Update"
      submitDisabledReason={
        targetProblem ||
        (!remote
          ? "Choose a remote branch."
          : !comparison
            ? "A comparison is required."
            : alreadyUpdated
              ? "Already up to date."
              : mode === "only" && diverged
                ? "Choose Merge or Rebase for diverged branches."
                : undefined)
      }
      onSubmit={() =>
        void operation.run(
          () =>
            mode === "rebase"
              ? api.repositories.rebase({ projectId, repository, target, upstream: remote })
              : api.repositories.merge({
                  projectId,
                  repository,
                  target,
                  source: remote,
                  fastForward: mode === "only" ? "only" : "allow",
                }),
          (update) =>
            updateMessage(
              `Updated ${target} from ${remote}`,
              update,
              mode === "rebase"
                ? comparison?.right.commits.filter(
                    (commit) => !commit.equivalent && commit.parents.length < 2,
                  ).length
                : mode === "merge" && diverged
                  ? undefined
                  : comparison?.right.count,
            ),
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
            setRemote(defaultRemote(branches, value));
            setMode("only");
          }}
        />
      </label>
      <label className="ui-field">
        Remote
        <RefPicker
          aria-label="Remote"
          groups={remoteGroups}
          value={remote}
          onValueChange={setRemote}
          disabled={fetching || remoteChoices.length === 0}
          placeholder="Select remote branch"
        />
      </label>
      <WhatWillHappen branches={branches} target={target} />
      {comparison && (
        <p>
          {comparison.right.count} incoming commits from {remoteBranch?.label ?? remote}.
          {comparison.left.count > 0 && ` ${comparison.left.count} local commits.`}
        </p>
      )}
      <RadioGroup
        label="Update mode"
        value={mode}
        onValueChange={(value) => setMode(value as typeof mode)}
        items={modeItems}
      />
      {alreadyUpdated && (
        <p>
          {target} is already up to date with {remote}.
        </p>
      )}
    </Dialog>
  );
}
