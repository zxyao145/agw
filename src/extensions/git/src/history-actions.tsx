import type { RepositoryRebaseStep } from "@agw/extension-sdk";
import { Textarea } from "@agw/extension-sdk/ui";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useEffect, useState } from "react";
import { useOperation, type OperationDialogProps } from "./operation-dialogs";
import {
  Dialog,
  IconButton,
  InlineAlert,
  RadioGroup,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
} from "./ui";
import { errorMessage } from "./view";

export type HistoryAction = {
  kind: "edit-history";
  action: "reset" | "revert" | "drop" | "rebase";
  branch: string;
  expectedHead: string;
  commit: string;
  subject: string;
  merge: boolean;
};

const titles = {
  reset: "Reset",
  revert: "Revert",
  drop: "Drop commit",
  rebase: "Interactive rebase",
};
const actions = ["pick", "reword", "squash", "fixup", "drop"] as const;
type Row = RepositoryRebaseStep & { subject: string };
const resetModes = [
  {
    value: "soft",
    label: "Soft",
    description: "Move the branch only. Keep the index and working files.",
  },
  { value: "mixed", label: "Mixed", description: "Reset the index and keep working files." },
  {
    value: "hard",
    label: "Hard",
    description: "Discard staged and unstaged changes. Untracked files in the way may be deleted.",
  },
] as const;

export function HistoryActionDialog(props: OperationDialogProps & { request: HistoryAction }) {
  const { api, projectId, repository, onClose, request } = props;
  const { branch, expectedHead, commit, action, subject, merge } = request;
  const operation = useOperation(props);
  const [mode, setMode] = useState<"soft" | "mixed" | "hard">("mixed");
  const [steps, setSteps] = useState<Row[]>([]);
  const [error, setError] = useState("");
  const rewrite = action === "rebase" || action === "drop";
  useEffect(() => {
    if (!rewrite) return;
    let active = true;
    void api.repositories.log({ projectId, repository, ref: expectedHead, limit: 200 }).then(
      ({ commits }) => {
        if (!active) return;
        const end = commits.findIndex((item) => item.id === commit);
        const range = commits.slice(0, end + 1);
        if (end < 0 || range.some((item) => item.parents.length > 1)) {
          setError(
            "Select a linear range within the last 200 commits. Merge commits cannot be replayed.",
          );
          return;
        }
        setSteps(
          range
            .reverse()
            .map((item) => ({ commit: item.id, subject: item.subject, action: "pick" })),
        );
      },
      (caught) => {
        if (active) setError(errorMessage(caught));
      },
    );
    return () => {
      active = false;
    };
  }, [api, projectId, repository, expectedHead, commit, rewrite]);

  function move(index: number, delta: number) {
    const next = [...steps];
    next.splice(index + delta, 0, ...next.splice(index, 1));
    setSteps(next);
  }
  function change(id: string, update: Partial<RepositoryRebaseStep>) {
    setSteps((current) => current.map((row) => (row.commit === id ? { ...row, ...update } : row)));
  }
  async function choose(row: Row, next: RepositoryRebaseStep["action"]) {
    change(row.commit, { action: next });
    if (next !== "reword" || row.message !== undefined) return;
    try {
      const detail = await api.repositories.commit({ projectId, repository, commit: row.commit });
      change(row.commit, { message: detail.message.trimEnd() });
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }
  const first = steps.find((step) => step.action !== "drop");
  const invalid =
    rewrite && !steps.length
      ? "Waiting for a valid commit range."
      : first && ["squash", "fixup"].includes(first.action)
        ? "The first retained commit must use pick or reword."
        : steps.some((step) => step.action === "reword" && !step.message?.trim())
          ? "Enter a commit message."
          : undefined;
  const destructive = rewrite || (action === "reset" && mode === "hard");
  const title = titles[action];
  return (
    <Dialog
      open
      title={title}
      size="md"
      description={`${branch} · ${commit.slice(0, 12)} ${subject}`}
      busy={operation.busy}
      error={error || operation.error}
      onOpenChange={onClose}
      autoFocusCancel
      submitVariant={destructive ? "destructive" : "primary"}
      submitLabel={
        action === "rebase" ? "Start rebase" : action === "reset" ? `Reset (${mode})` : title
      }
      submitDisabledReason={error || invalid}
      onSubmit={() =>
        void operation.run(
          () => {
            const target = { branch, expectedHead, commit };
            return api.repositories.editHistory({
              projectId,
              repository,
              edit:
                action === "reset"
                  ? { ...target, action, mode }
                  : action === "rebase"
                    ? {
                        ...target,
                        action,
                        steps: steps.map(({ commit, action, message }) => ({
                          commit,
                          action,
                          message,
                        })),
                      }
                    : { ...target, action },
            });
          },
          (update) => `${branch} is now at ${update.after.slice(0, 12)}.`,
        )
      }
    >
      {action === "reset" && (
        <>
          <RadioGroup
            label="Reset mode"
            value={mode}
            items={resetModes}
            onValueChange={(value) => setMode(value as typeof mode)}
          />
          <InlineAlert tone="warning">
            Move {branch} from {expectedHead.slice(0, 12)} to {commit.slice(0, 12)}. Later commits
            will leave this branch.
          </InlineAlert>
        </>
      )}
      {action === "revert" && (
        <InlineAlert tone="info">
          Create a new commit on {branch} that reverses this change
          {merge ? " relative to the first parent" : ""}.
        </InlineAlert>
      )}
      {rewrite && !steps.length && !error && <Spinner label="Reading commit range" />}
      {rewrite && steps.length > 0 && (
        <InlineAlert tone="warning">
          {action === "drop"
            ? `Remove this commit and replay ${steps.length - 1} later commits.`
            : "Commits run from top to bottom. Squash combines messages. Fixup keeps the previous message."}{" "}
          This rewrites history on {branch}. Published commits may require a force push.
        </InlineAlert>
      )}
      {action === "rebase" &&
        steps.map((row, index) => (
          <div key={row.commit} className="git-rebase-row">
            <Select
              value={row.action}
              onValueChange={(value) => void choose(row, value as RepositoryRebaseStep["action"])}
            >
              <SelectTrigger aria-label={`Action for ${row.subject}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {actions.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span title={row.subject}>
              <code>{row.commit.slice(0, 8)}</code> {row.subject}
            </span>
            <IconButton
              aria-label={`Move ${row.subject} up`}
              tooltip="Move up"
              disabled={!index}
              onClick={() => move(index, -1)}
            >
              <ArrowUp size={14} />
            </IconButton>
            <IconButton
              aria-label={`Move ${row.subject} down`}
              tooltip="Move down"
              disabled={index === steps.length - 1}
              onClick={() => move(index, 1)}
            >
              <ArrowDown size={14} />
            </IconButton>
            {row.action === "reword" && (
              <Textarea
                aria-label="New commit message"
                rows={3}
                disabled={row.message === undefined}
                value={row.message ?? ""}
                onChange={(event) => change(row.commit, { message: event.target.value })}
              />
            )}
          </div>
        ))}
    </Dialog>
  );
}
