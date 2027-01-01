import type { RepositoryRefEdit } from "@agw/extension-sdk";
import { useEffect, useState } from "react";
import { remoteOptions, useOperation, type OperationDialogProps } from "./operation-dialogs";
import { readProxyUrl } from "./proxy-settings";
import {
  Checkbox,
  Dialog,
  InlineAlert,
  RefPicker,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TextField,
} from "./ui";
import { errorMessage } from "./view";

export type ReferenceAction =
  | { kind: "rename-branch"; branch: string }
  | { kind: "set-upstream"; branch: string; upstream?: string }
  | { kind: "delete-remote-branch"; branch: string; head: string }
  | { kind: "tags"; ref: string }
  | { kind: "remotes" };

const titles = {
  "rename-branch": "Rename branch",
  "set-upstream": "Set upstream",
  "delete-remote-branch": "Delete remote branch",
  "create-tag": "Create tag",
  "delete-tag": "Delete local tag",
  "push-tag": "Push tag",
  "add-remote": "Add remote",
  "rename-remote": "Rename remote",
  "remove-remote": "Remove remote",
};

function Choices({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: string[];
  value: string;
  onChange(value: string): void;
}) {
  return (
    <label className="ui-field">
      {label}
      <Select value={value} onValueChange={onChange} disabled={!options.length}>
        <SelectTrigger aria-label={label}>
          <SelectValue placeholder={`No ${label.toLowerCase()}s`} />
        </SelectTrigger>
        <SelectContent>
          {options.map((item) => (
            <SelectItem key={item} value={item}>
              {item}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}

export function RemoteDialog({
  remotes,
  initial,
  operation,
  onClose,
}: {
  remotes: string[];
  initial: string;
  operation: string;
  onClose(remote?: string): void;
}) {
  const [remote, setRemote] = useState(initial);
  return (
    <Dialog
      open
      title={`${operation} remote`}
      onOpenChange={() => onClose()}
      submitLabel="Continue"
      onSubmit={() => onClose(remote)}
    >
      <Choices label="Remote" options={remotes} value={remote} onChange={setRemote} />
    </Dialog>
  );
}

export function ReferenceDialog(props: OperationDialogProps & { request: ReferenceAction }) {
  const { api, projectId, repository, branches, request, onClose } = props;
  const operation = useOperation(props);
  const [action, setAction] = useState<RepositoryRefEdit["action"]>(
    request.kind === "tags"
      ? "create-tag"
      : request.kind === "remotes"
        ? "add-remote"
        : request.kind,
  );
  const [name, setName] = useState(request.kind === "rename-branch" ? request.branch : "");
  const [url, setUrl] = useState("");
  const [remote, setRemote] = useState("");
  const [tag, setTag] = useState("");
  const [upstream, setUpstream] = useState(
    request.kind === "set-upstream" ? (request.upstream ?? "") : "",
  );
  const [unset, setUnset] = useState(false);
  const [refs, setRefs] = useState<{ remotes: string[]; tags: string[] }>({
    remotes: [],
    tags: [],
  });
  const [error, setError] = useState("");
  const manage = request.kind === "tags" || request.kind === "remotes";
  useEffect(() => {
    if (!manage) return;
    let active = true;
    void api.repositories.references({ projectId, repository, fresh: true }).then(
      (value) => {
        if (!active) return;
        setRefs(value);
        setRemote(value.remotes[0] ?? "");
        setTag(value.tags[0] ?? "");
      },
      (caught) => {
        if (active) setError(errorMessage(caught));
      },
    );
    return () => {
      active = false;
    };
  }, [api, manage, projectId, repository]);
  const branch = "branch" in request ? request.branch : "";
  const needsRemote = ["rename-remote", "remove-remote", "push-tag"].includes(action);
  const needsTag = action === "delete-tag" || action === "push-tag";
  const needsName = ["rename-branch", "rename-remote", "add-remote", "create-tag"].includes(action);
  const invalid =
    needsName && !name.trim()
      ? "Enter a name."
      : action === "add-remote" && !url.trim()
        ? "Enter a URL."
        : action === "set-upstream" && !unset && !upstream
          ? "Choose a remote branch."
          : needsRemote && !remote
            ? "Choose a remote."
            : needsTag && !tag
              ? "Choose a tag."
              : undefined;
  const destructive =
    action === "delete-tag" || action === "remove-remote" || action === "delete-remote-branch";
  const label = unset ? "Unset upstream" : titles[action];
  async function submit() {
    const input = name.trim();
    let edit: RepositoryRefEdit;
    switch (action) {
      case "create-tag":
        if (request.kind !== "tags") throw new Error("Select a tag target.");
        edit = { action, name: input, value: request.ref };
        break;
      case "delete-tag":
        edit = { action, name: tag };
        break;
      case "push-tag":
        edit = { action, name: tag, remote, proxyUrl: await readProxyUrl(api) };
        break;
      case "add-remote":
        edit = { action, name: input, value: url.trim() };
        break;
      case "rename-remote":
        edit = { action, name: remote, value: input };
        break;
      case "remove-remote":
        edit = { action, name: remote };
        break;
      case "rename-branch":
        edit = { action, name: branch, value: input };
        break;
      case "set-upstream":
        edit = { action, name: branch, ...(!unset && { value: upstream }) };
        break;
      case "delete-remote-branch":
        if (request.kind !== "delete-remote-branch") throw new Error("Select a remote branch.");
        edit = { action, name: branch, value: request.head, proxyUrl: await readProxyUrl(api) };
        break;
    }
    await api.repositories.editReference({ projectId, repository, edit });
  }
  const tabs =
    request.kind === "tags"
      ? (["create-tag", "push-tag", "delete-tag"] as const)
      : (["add-remote", "rename-remote", "remove-remote"] as const);
  return (
    <Dialog
      open
      title={
        request.kind === "tags" ? "Tags" : request.kind === "remotes" ? "Remotes" : titles[action]
      }
      description={branch || repository}
      busy={operation.busy}
      error={error || operation.error}
      submitLabel={label}
      submitDisabledReason={invalid}
      submitVariant={destructive ? "destructive" : "primary"}
      autoFocusCancel={destructive}
      onOpenChange={onClose}
      onSubmit={() => void operation.run(submit, () => `${repository} · ${label} completed.`)}
    >
      {manage && (
        <Tabs
          label="Operation"
          items={tabs.map((value) => ({ value, label: titles[value] }))}
          value={action}
          onValueChange={(value) => {
            setAction(value as typeof action);
            setName("");
          }}
        />
      )}
      {needsTag && <Choices label="Tag" options={refs.tags} value={tag} onChange={setTag} />}
      {needsRemote && (
        <Choices label="Remote" options={refs.remotes} value={remote} onChange={setRemote} />
      )}
      {needsName && (
        <TextField
          label={action.startsWith("rename") ? "New name" : "Name"}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      )}
      {action === "add-remote" && (
        <TextField
          label="Repository URL"
          value={url}
          placeholder="https://…"
          onChange={(event) => setUrl(event.target.value)}
        />
      )}
      {action === "create-tag" && request.kind === "tags" && (
        <span>
          Target · <code>{request.ref}</code>
        </span>
      )}
      {request.kind === "set-upstream" && (
        <>
          <RefPicker
            aria-label="Upstream"
            value={upstream}
            onValueChange={setUpstream}
            disabled={unset}
            source={{ api, projectId, repository, branches, groups: remoteOptions }}
            placeholder="Select remote branch"
          />
          {request.upstream && (
            <Checkbox label="Unset upstream" checked={unset} onCheckedChange={setUnset} />
          )}
        </>
      )}
      {action === "delete-remote-branch" && request.kind === "delete-remote-branch" && (
        <InlineAlert tone="warning">
          Delete {branch} at {request.head.slice(0, 12)} on the remote server? This affects everyone
          using this branch.
        </InlineAlert>
      )}
      {action === "delete-tag" && tag && (
        <InlineAlert tone="warning">
          Remove {tag} locally? Published tags will remain on the remote.
        </InlineAlert>
      )}
      {action === "remove-remote" && remote && (
        <InlineAlert tone="warning">
          Remove {remote} and its tracking branches from this repository?
        </InlineAlert>
      )}
    </Dialog>
  );
}
