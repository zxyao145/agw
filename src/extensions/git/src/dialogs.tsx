import type { ExtensionApi, WorkspaceFeature, WorkspaceRepository } from "@agw/extension-sdk";
import { useEffect, useRef, useState } from "react";
import {
  Checkbox,
  Dialog,
  InlineAlert,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TextField,
} from "./ui";

/** 当地日期的 `yyMMdd`。The local date as `yyMMdd`. */
export function datePrefix(date = new Date()): string {
  return [date.getFullYear() % 100, date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("");
}

/** 当地日期的 `YYYY-MM-DD`。The local date as `YYYY-MM-DD`. */
export function isoDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * 确认删除 feature 的全部 worktrees；有未提交的改动时说明这些改动会被丢弃。Confirms deleting every worktree of a feature
 * and names the worktrees whose uncommitted changes will be discarded.
 */
export async function confirmDeleteFeature(
  api: ExtensionApi,
  feature: WorkspaceFeature,
): Promise<{ discardChanges: boolean } | null> {
  const dirty = feature.repositories.filter((item) => item.dirty).map((item) => item.name);
  const discardChanges = dirty.length > 0;
  const decision = await api.dialog.showMessageBox({
    type: "warning",
    message: `Delete ${feature.name}?`,
    detail:
      "Deletes all worktrees in this feature and removes its directory. Git branches are kept." +
      (discardChanges ? ` Uncommitted changes in ${dirty.join(", ")} will be discarded.` : ""),
    buttons: ["Cancel", discardChanges ? "Discard changes and delete" : "Delete feature"],
    defaultId: 0,
    cancelId: 0,
  });
  return decision === 1 ? { discardChanges } : null;
}

/** 与 Server 的推导规则一致：最后一段路径去掉 `.git`。Mirrors the Server: the last path segment without `.git`. */
function nameFromUrl(url: string): string {
  const last = url.trim().replace(/\/+$/u, "").split(/[/:]/u).at(-1) ?? "";
  return last.replace(/\.git$/iu, "");
}

export function PushDialog({
  repository,
  source,
  destination,
  setUpstream,
  onSubmit,
  onClose,
}: {
  repository: string;
  source: string;
  destination: string;
  setUpstream: boolean;
  onSubmit(force: boolean): void;
  onClose(): void;
}) {
  const [force, setForce] = useState(false);
  return (
    <Dialog
      open
      title="Push"
      description={`Repository ${repository}`}
      submitLabel={force ? "Force Push" : "Push"}
      submitVariant={force ? "destructive" : "primary"}
      autoFocusCancel
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onSubmit={() => onSubmit(force)}
    >
      <InlineAlert
        className="push-summary"
        tone={force ? "warning" : "info"}
        title={`Push "${source}" to "${destination}"?`}
      >
        {force
          ? "This can overwrite remote commits. Git will stop if the remote branch has changed."
          : "Only committed changes will be pushed."}
        {setUpstream && ` Git will set ${destination} as the upstream.`}
      </InlineAlert>
      <Checkbox label="Force Push" checked={force} onCheckedChange={setForce} />
    </Dialog>
  );
}

export function CloneDialog({
  busy,
  error,
  onSubmit,
  onClose,
}: {
  busy: boolean;
  error?: string;
  onSubmit: (input: { url: string; name?: string; intoRoot: boolean }, signal: AbortSignal) => void;
  onClose: () => void;
}) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [destination, setDestination] = useState("subdirectory");
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  function close() {
    operation.current?.abort();
    onClose();
  }
  return (
    <Dialog
      open
      title="Clone repository"
      busy={busy}
      cancellable
      error={error}
      submitLabel="Clone"
      submitDisabledReason={!url.trim() ? "Enter a repository URL." : undefined}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onSubmit={() => {
        const controller = new AbortController();
        operation.current = controller;
        onSubmit(
          destination === "root"
            ? { url: url.trim(), intoRoot: true }
            : { url: url.trim(), name: name.trim() || undefined, intoRoot: false },
          controller.signal,
        );
      }}
    >
      <label>
        Repository URL
        <TextField
          name="url"
          required
          autoFocus
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="https://github.com/owner/repository.git"
        />
      </label>
      <label>
        Destination
        <Select value={destination} onValueChange={setDestination} disabled={busy}>
          <SelectTrigger aria-label="Destination">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="subdirectory">Project subdirectory</SelectItem>
            <SelectItem value="root">Project root</SelectItem>
          </SelectContent>
        </Select>
      </label>
      {destination === "root" ? (
        <small>Clones into the empty Project directory, using its directory name.</small>
      ) : (
        <label>
          Directory name
          <TextField
            name="name"
            pattern="[\p{L}\p{N}][\p{L}\p{N}._\-]*"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={nameFromUrl(url) || "derived from the URL"}
          />
          <small>Clones the remote default branch into this directory of the Project.</small>
        </label>
      )}
    </Dialog>
  );
}

export function FeatureDialog({
  feature,
  repositories,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  /** 已有 feature 时只添加仓库。Only adds repositories when an existing feature is given. */
  feature?: string;
  repositories: WorkspaceRepository[];
  busy: boolean;
  error?: string;
  onSubmit: (input: { name?: string; repositories: string[] }) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const singleRoot = repositories.length === 1 && repositories[0].path === "";
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(singleRoot ? [repositories[0].name] : []),
  );
  const allSelected = repositories.length > 0 && selected.size === repositories.length;
  const branch = feature ?? `${datePrefix()}-${name.trim() || "feature-name"}`;
  function toggle(repo: string) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (!next.delete(repo)) next.add(repo);
      return next;
    });
  }
  return (
    <Dialog
      open
      title={feature ? `Add repositories to ${feature}` : "New feature"}
      busy={busy}
      error={error}
      submitLabel={feature ? "Add worktrees" : "Create worktrees"}
      submitDisabledReason={
        !feature && !name.trim()
          ? "Enter a feature name."
          : selected.size === 0
            ? "Choose at least one repository."
            : undefined
      }
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onSubmit={() =>
        onSubmit({ name: feature ? undefined : name.trim(), repositories: [...selected] })
      }
    >
      {!feature && (
        <label>
          Feature name
          <TextField
            name="name"
            required
            autoFocus
            pattern="[\p{L}\p{N}][\p{L}\p{N}._\-]*"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="add-extensions"
          />
        </label>
      )}
      <p className="preview">
        Branch <code>{branch}</code> at{" "}
        <code>
          .worktrees/{branch}
          {singleRoot ? "" : "/<repo>"}
        </code>
      </p>
      <div className="ui-choice-list" role="group" aria-label="Repositories">
        <div className="choice all">
          <Checkbox
            ariaLabel="Select all"
            label="Select all"
            checked={allSelected}
            disabled={repositories.length === 0}
            onCheckedChange={() =>
              setSelected(allSelected ? new Set() : new Set(repositories.map((repo) => repo.name)))
            }
          />
        </div>
        {repositories.map((repo) => (
          <div className="choice" key={repo.name}>
            <Checkbox
              ariaLabel={`${repo.name} ${repo.defaultBranch}`}
              label={repo.name}
              description={repo.defaultBranch}
              checked={selected.has(repo.name)}
              onCheckedChange={() => toggle(repo.name)}
            />
          </div>
        ))}
        {repositories.length === 0 && <p>Every repository already has a worktree here.</p>}
      </div>
    </Dialog>
  );
}

export function SwitchBranchDialog({
  repository,
  current,
  branches,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  repository: string;
  current: string;
  branches: string[];
  busy: boolean;
  error?: string;
  onSubmit: (input: { branch: string; createBranch: boolean }) => void;
  onClose: () => void;
}) {
  const [branch, setBranch] = useState("");
  const create = branch.trim() !== "" && !branches.includes(branch.trim());
  return (
    <Dialog
      open
      title={`Switch branch in ${repository}`}
      busy={busy}
      error={error}
      submitLabel={create ? "Create and switch" : "Switch"}
      submitDisabledReason={
        !branch.trim()
          ? "Choose a branch."
          : branch.trim() === current
            ? "Choose a different branch."
            : undefined
      }
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onSubmit={() => onSubmit({ branch: branch.trim(), createBranch: create })}
    >
      <label>
        Branch
        <TextField
          name="branch"
          required
          autoFocus
          list="branch-options"
          value={branch}
          onChange={(event) => setBranch(event.target.value)}
          placeholder={current}
        />
        <datalist id="branch-options">
          {branches
            .filter((item) => item !== current)
            .map((item) => (
              <option key={item} value={item} />
            ))}
        </datalist>
        <small>
          {create
            ? `Creates ${branch.trim()} from the current HEAD.`
            : "Pick an existing branch or type a new name."}
        </small>
      </label>
    </Dialog>
  );
}
