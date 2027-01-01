import type { RepositoryChangeStatus } from "@agw/extension-sdk";
import { useEffect, useState } from "react";
import { useOperation, type OperationDialogProps } from "./operation-dialogs";
import { Dialog, InlineAlert, Spinner } from "./ui";
import { errorMessage } from "./view";

export type FileAction =
  | { kind: "blame"; ref: string; path: string }
  | { kind: "discard"; branch: string; path: string; status: RepositoryChangeStatus };

export function FileActionDialog(props: OperationDialogProps & { request: FileAction }) {
  const { api, projectId, repository, onClose, request } = props;
  const { kind, path } = request;
  const operation = useOperation(props);
  const [blame, setBlame] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (request.kind !== "blame") return;
    let active = true;
    void api.repositories.blame({ projectId, repository, path, ref: request.ref }).then(
      (value) => {
        if (active) setBlame(value);
      },
      (caught) => {
        if (active) setError(errorMessage(caught));
      },
    );
    return () => {
      active = false;
    };
  }, [api, projectId, repository, path, request]);
  const description = `${path} · ${kind === "blame" ? request.ref : request.branch}`;
  if (kind === "blame")
    return (
      <Dialog
        open
        title="Blame"
        description={description}
        size="md"
        error={error}
        onOpenChange={onClose}
        cancelLabel="Done"
      >
        {blame !== undefined ? (
          <pre className="git-blame">{blame || "Empty file"}</pre>
        ) : (
          !error && <Spinner label="Loading blame" />
        )}
      </Dialog>
    );
  return (
    <Dialog
      open
      title="Discard changes"
      description={description}
      autoFocusCancel
      onOpenChange={onClose}
      busy={operation.busy}
      error={operation.error}
      submitLabel="Discard changes"
      submitVariant="destructive"
      onSubmit={() =>
        void operation.run(
          () =>
            api.repositories.discardChange({
              projectId,
              repository,
              path,
              branch: request.branch,
              status: request.status,
            }),
          () => `Discarded changes to ${path}.`,
        )
      }
    >
      <InlineAlert tone="warning">
        {request.status === "untracked"
          ? "This will permanently delete the untracked file."
          : "This will discard unstaged changes to this file. Staged changes will be kept."}
      </InlineAlert>
    </Dialog>
  );
}
