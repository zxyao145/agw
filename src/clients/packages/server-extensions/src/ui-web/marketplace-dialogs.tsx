"use client";

import * as React from "react";
import { useQuery } from "@agw/components/query";
import { getApiErrorMessage } from "@agw/api";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@agw/components";

import type { ServerExtensionStatus } from "../services/server-extensions";
import {
  listMarketplaceVersions,
  type MarketplaceEntry,
  type MarketplaceInstallation,
  type MarketplacePreview,
  type MarketplaceRequest,
} from "../services/server-marketplace";
import {
  isPendingInstallation,
  marketplaceAction,
  requiresCurrentVersion,
} from "./marketplace-model";

const ACTION_LABELS = {
  install: "Install and enable",
  upgrade: "Upgrade",
  adopt: "Adopt",
  switchSource: "Switch source",
  uninstall: "Uninstall",
} as const;

export function MarketplaceVersionDialog({
  entry,
  installation,
  status,
  indexUrl,
  onCancel,
  onReview,
}: {
  entry: MarketplaceEntry;
  installation: MarketplaceInstallation | undefined;
  status: ServerExtensionStatus | undefined;
  indexUrl: string;
  onCancel(): void;
  onReview(request: MarketplaceRequest): void;
}) {
  const [selection, setSelection] = React.useState("");
  const versions = useQuery({
    queryKey: ["server-extension-marketplace", "versions", indexUrl, entry.id],
    queryFn: () => listMarketplaceVersions(entry.id),
    enabled: installation?.state !== "purgeFailed" && !isPendingInstallation(installation),
    retry: false,
  });
  const currentOnly = requiresCurrentVersion(installation, status, indexUrl);
  const current =
    currentOnly && installation
      ? installation.version
      : (status?.currentVersion ?? installation?.version);
  const available = (versions.data ?? []).filter(
    (item) => !currentOnly || item.version === current,
  );
  const version =
    selection ||
    available.find((item) => marketplaceAction(item.version, installation, status, indexUrl))
      ?.version ||
    available[0]?.version ||
    "";
  const action = version ? marketplaceAction(version, installation, status, indexUrl) : null;
  const selected = available.find((item) => item.version === version);

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{entry.displayName}</DialogTitle>
          <DialogDescription>
            Select a version to review its installation changes.
          </DialogDescription>
        </DialogHeader>
        {isPendingInstallation(installation) ? (
          <p role="status" className="text-sm text-muted-foreground">
            An operation is already in progress.
          </p>
        ) : installation?.state === "purgeFailed" ? (
          <p role="alert" className="text-sm text-destructive">
            Delete the retained data from Installed before installing this extension.
          </p>
        ) : versions.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading versions…
          </p>
        ) : versions.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {getApiErrorMessage(versions.error)}
          </p>
        ) : available.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {currentOnly
              ? `Version ${current ?? ""} is unavailable from this source.`
              : "No versions are available from this source."}
          </p>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="marketplace-version">Version</Label>
            <Select value={version} onValueChange={setSelection}>
              <SelectTrigger id="marketplace-version" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {available.map((item) => (
                  <SelectItem key={item.version} value={item.version}>
                    {item.version}
                    {item.version === current ? " · Current" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selected && (
              <p className="break-all text-xs text-muted-foreground tabular-nums">
                {Math.ceil(Number(selected.size) / 1024).toLocaleString()} KiB · SHA-256{" "}
                {selected.sha256}
              </p>
            )}
            {!action && (
              <p className="text-sm text-muted-foreground">
                No changes are available for this version.
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            disabled={!action || !selected || versions.isError}
            onClick={() => {
              if (action && selected) onReview({ action, extensionId: entry.id, version });
            }}
          >
            {installation &&
            action === "upgrade" &&
            version === installation.version &&
            (installation.state === "failed" || !status?.currentVersion)
              ? "Review retry upgrade"
              : action
                ? `Review ${ACTION_LABELS[action].toLowerCase()}`
                : "Review"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type UninstallSelection = {
  id: string;
  name: string;
  version: string;
  retained: boolean;
};

export function MarketplaceUninstallDialog({
  selection,
  onCancel,
  onReview,
}: {
  selection: UninstallSelection;
  onCancel(): void;
  onReview(request: MarketplaceRequest): void;
}) {
  const [purge, setPurge] = React.useState(selection.retained);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>
            {selection.retained ? "Delete stored data" : "Uninstall extension"}
          </DialogTitle>
          <DialogDescription>
            {selection.retained
              ? `Delete the retained data for ${selection.name}.`
              : `Uninstall ${selection.name} from the Server.`}
          </DialogDescription>
        </DialogHeader>
        {!selection.retained && (
          <div className="flex items-center gap-2">
            <Checkbox
              id="marketplace-purge"
              checked={purge}
              onCheckedChange={(checked) => setPurge(checked === true)}
            />
            <Label htmlFor="marketplace-purge">Also permanently delete extension data</Label>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() =>
              onReview({
                action: "uninstall",
                extensionId: selection.id,
                version: selection.version,
                purge,
              })
            }
          >
            Review {purge ? "data deletion" : "uninstall"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MarketplaceReviewDialog({
  name,
  server,
  previousSource,
  request,
  preview,
  busy,
  onCancel,
  onRetry,
  onConfirm,
}: {
  name?: string;
  server: string;
  previousSource?: string;
  request: MarketplaceRequest;
  preview: MarketplacePreview;
  busy: boolean;
  onCancel(): void;
  onRetry(): void;
  onConfirm(confirmMigration: boolean, confirmPurge: boolean): void;
}) {
  const [migration, setMigration] = React.useState(false);
  const [purge, setPurge] = React.useState(false);
  const blocked = preview.blockers.length > 0;
  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onCancel())}>
      <DialogContent size="md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Review {ACTION_LABELS[request.action].toLowerCase()}</DialogTitle>
          <DialogDescription>
            {name ?? request.extensionId} · {request.version}
          </DialogDescription>
        </DialogHeader>
        <p className="break-all text-sm">Server {server}</p>
        {request.action === "switchSource" && previousSource && (
          <p className="break-all text-sm text-muted-foreground">
            Previous source {previousSource}
          </p>
        )}
        {request.action === "adopt" && (
          <p className="text-sm text-muted-foreground">
            The Server will verify all files. After adoption, the original folder stays on disk and
            the Server will ignore it, even after uninstall.
          </p>
        )}
        {preview.source && (
          <p className="break-all text-sm text-muted-foreground">Source {preview.source}</p>
        )}
        {preview.sha256 && (
          <p className="break-all text-xs text-muted-foreground">SHA-256 {preview.sha256}</p>
        )}
        {blocked && (
          <div role="alert" className="space-y-1 text-sm text-destructive">
            <p className="font-medium">This operation is blocked.</p>
            <ul className="list-disc space-y-1 pl-4">
              {preview.blockers.map((blocker, index) => (
                <li key={index}>{blocker}</li>
              ))}
            </ul>
          </div>
        )}
        {preview.requiresMigrationConfirmation && (
          <div className="flex items-start gap-2">
            <Checkbox
              id="marketplace-migration"
              checked={migration}
              disabled={busy}
              onCheckedChange={(checked) => setMigration(checked === true)}
            />
            <Label htmlFor="marketplace-migration">
              I approve any required database migration. If the schema changes, the previous version
              may no longer start.
            </Label>
          </div>
        )}
        {request.purge && (
          <div className="flex items-start gap-2">
            <Checkbox
              id="marketplace-confirm-purge"
              checked={purge}
              disabled={busy}
              onCheckedChange={(checked) => setPurge(checked === true)}
            />
            <Label htmlFor="marketplace-confirm-purge">
              I understand that extension data will be permanently deleted for all users on this
              Server, including settings, credentials, database tables and local extension files.
            </Label>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          {blocked && (
            <Button variant="outline" disabled={busy} onClick={onRetry}>
              Check again
            </Button>
          )}
          <Button
            variant={request.action === "uninstall" ? "destructive" : "default"}
            disabled={
              busy ||
              blocked ||
              (preview.requiresMigrationConfirmation && !migration) ||
              (!!request.purge && !purge)
            }
            onClick={() => onConfirm(migration, purge)}
          >
            {busy ? "Working…" : ACTION_LABELS[request.action]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
