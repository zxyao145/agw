"use client";

import * as React from "react";
import { Download } from "lucide-react";

import { apiPost, apiPostBlob, getApiErrorMessage } from "@agw/api";
import { Button, Checkbox, formatLocalDateExact, Input, Label } from "@agw/components";

import {
  exportKey,
  exportRefs,
  getExportSeed,
  normalizeTransferPreview,
  saveTransferFile,
  setExportItems,
  toggleExportItem,
  transferGroups,
  type ExportSelection,
  type TransferItem,
  type TransferPreview,
} from "../../../lib/config-transfer";
import { PreviewIssues, TransferList } from "./transfer-list";

export function ExportPanel() {
  const [selection, setSelection] = React.useState<ExportSelection>({ roots: [], excluded: [] });
  const [initialized, setInitialized] = React.useState(false);
  const [preview, setPreview] = React.useState<TransferPreview | null>(null);
  const [loadedKey, setLoadedKey] = React.useState("");
  const [revision, setRevision] = React.useState(0);
  const [error, setError] = React.useState("");
  const [reviewing, setReviewing] = React.useState(false);
  const [encrypted, setEncrypted] = React.useState(false);
  const [password, setPassword] = React.useState("");
  const [confirmation, setConfirmation] = React.useState("");
  const [downloading, setDownloading] = React.useState(false);
  const requestKey = JSON.stringify([selection, revision]);
  const current = preview !== null && loadedKey === requestKey;

  React.useEffect(() => {
    setSelection(getExportSeed(window.location.search));
    setInitialized(true);
  }, []);

  React.useEffect(() => {
    if (!initialized) return;
    const controller = new AbortController();
    setError("");
    void apiPost("/api/config-transfer/export-preview", {
      body: {
        selected: exportRefs(selection.roots),
        excluded: exportRefs(selection.excluded),
        credentialMode: "omit",
      },
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        setPreview(normalizeTransferPreview(result));
        setLoadedKey(requestKey);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setError(getApiErrorMessage(caught));
      });
    return () => controller.abort();
  }, [initialized, requestKey, selection]);

  const changeSelection = (next: ExportSelection) => {
    setReviewing(false);
    setPassword("");
    setConfirmation("");
    setSelection(next);
  };
  const selected = preview?.items.filter((item) => item.selected) ?? [];
  const isSelectable = (item: TransferItem) => !!item.id || !!item.key;
  const download = async () => {
    if (!current || !preview || !preview.canApply || !selected.length) return;
    if (encrypted && (!password || password !== confirmation)) return;
    setDownloading(true);
    setError("");
    try {
      const blob = await apiPostBlob("/api/config-transfer/export", {
        body: {
          selected: exportRefs(selection.roots),
          excluded: exportRefs(selection.excluded),
          previewVersion: preview.previewVersion,
          credentialMode: encrypted ? "encrypted" : "omit",
          ...(encrypted ? { password } : {}),
        },
      });
      if (blob.type.includes("json")) throw new Error("The server did not return a YAML file.");
      const date = formatLocalDateExact(new Date()).replaceAll("-", "");
      saveTransferFile(blob, `agw-config-${date}.yaml`);
      setReviewing(false);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
      setReviewing(false);
      setRevision((value) => value + 1);
    } finally {
      setPassword("");
      setConfirmation("");
      setDownloading(false);
    }
  };

  if (!initialized) return <p className="text-sm text-muted-foreground">Loading configurations…</p>;

  return (
    <div className="space-y-4">
      {error ? (
        <div className="flex items-center gap-2 text-sm text-destructive" role="alert">
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={() => setRevision((value) => value + 1)}>
            Retry
          </Button>
        </div>
      ) : null}
      {!preview ? <p className="text-sm text-muted-foreground">Loading configurations…</p> : null}
      {preview && !reviewing ? (
        <>
          <TransferList
            items={preview.items}
            issues={preview.issues}
            checked={(item) =>
              selection.roots.includes(exportKey(item)) ||
              (item.selected && !selection.excluded.includes(exportKey(item)))
            }
            explicit={(item) => selection.roots.includes(exportKey(item))}
            excluded={(item) => selection.excluded.includes(exportKey(item))}
            selectable={isSelectable}
            disabled={!current || downloading}
            onToggle={(item) => changeSelection(toggleExportItem(selection, item))}
            onGroup={(items, checked) => changeSelection(setExportItems(selection, items, checked))}
            onClearAll={() => changeSelection({ roots: [], excluded: [] })}
            onKeep={(item) => changeSelection(setExportItems(selection, [item], true))}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm tabular-nums text-muted-foreground">
              {selected.length} selected
            </span>
            <Button
              disabled={!current || !preview.canApply || !selected.length}
              onClick={() => setReviewing(true)}
            >
              Review export
            </Button>
          </div>
        </>
      ) : null}
      {preview && reviewing ? (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">Review export</h2>
          <div className="space-y-2 border-b border-border pb-3">
            {transferGroups.map((group) => (
              <div key={group.label} className="flex justify-between gap-2 text-sm">
                <span>{group.label}</span>
                <span className="tabular-nums text-muted-foreground">
                  {selected.filter((item) => group.kinds.some((kind) => kind === item.kind)).length}
                </span>
              </div>
            ))}
          </div>
          {selected
            .filter(
              (item) =>
                item.files.length ||
                item.differences.length ||
                item.remoteUrl ||
                item.requiredBy.length,
            )
            .map((item) => (
              <div key={exportKey(item)} className="space-y-1 border-b border-border pb-2 text-sm">
                <h3 className="font-medium">
                  {item.name} · {item.kind}
                </h3>
                {item.remoteUrl ? (
                  <p className="break-all text-muted-foreground">Remote source: {item.remoteUrl}</p>
                ) : null}
                {item.requiredBy.length ? (
                  <p className="text-muted-foreground">Used by {item.requiredBy.join(", ")}</p>
                ) : null}
                {item.files.length ? (
                  <p className="break-all text-muted-foreground">Files: {item.files.join(", ")}</p>
                ) : null}
                {item.differences.map((detail) => (
                  <p key={detail} className="break-all text-muted-foreground">
                    {detail}
                  </p>
                ))}
              </div>
            ))}
          <PreviewIssues preview={preview} />
          <p className="text-sm text-muted-foreground">
            Check prompts, command arguments, and local files for manually entered tokens or other
            sensitive content before sharing the YAML.
          </p>
          <div className="flex items-center gap-2">
            <Checkbox
              id="export-encrypted"
              checked={encrypted}
              onCheckedChange={(checked) => {
                setEncrypted(checked === true);
                setPassword("");
                setConfirmation("");
              }}
            />
            <Label htmlFor="export-encrypted">Include encrypted credentials</Label>
          </div>
          {encrypted ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="export-password">Password</Label>
                <Input
                  id="export-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="export-confirmation">Confirm password</Label>
                <Input
                  id="export-confirmation"
                  type="password"
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                />
              </div>
              {confirmation && password !== confirmation ? (
                <p className="text-sm text-destructive">Passwords do not match.</p>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Credential values are excluded by default.
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              disabled={downloading}
              onClick={() => {
                setReviewing(false);
                setPassword("");
                setConfirmation("");
              }}
            >
              Back
            </Button>
            <Button
              disabled={
                !current || downloading || (encrypted && (!password || password !== confirmation))
              }
              onClick={() => void download()}
            >
              <Download className="size-4" /> {downloading ? "Downloading…" : "Download YAML"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
