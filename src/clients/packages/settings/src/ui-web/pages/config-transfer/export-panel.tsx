"use client";

import * as React from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Download,
  FileCode2,
  FileText,
  Globe,
  Loader2,
  Lock,
  ShieldAlert,
} from "lucide-react";

import { apiPost, apiPostBlob, getApiErrorMessage } from "@agw/api";
import {
  Badge,
  Button,
  Checkbox,
  formatLocalDateExact,
  Input,
  Label,
  Separator,
  Skeleton,
  cn,
} from "@agw/components";

import {
  exportKey,
  exportRefs,
  getExportSeed,
  normalizeTransferPreview,
  saveTransferFile,
  setExportItems,
  toggleExportItem,
  transferCheckedKeys,
  transferGroups,
  transferKey,
  type ExportSelection,
  type TransferItem,
  type TransferPreview,
} from "../../../lib/config-transfer";
import { PreviewIssues, TransferList } from "./transfer-list";
import {
  formatTransferKindLabel,
  getTransferGroupIcon,
  getTransferKindIcon,
} from "./transfer-meta";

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

  const leaveReview = () => {
    setReviewing(false);
    setPassword("");
    setConfirmation("");
  };

  const checked = transferCheckedKeys(selection.roots, selection.excluded, preview?.items ?? []);
  const isChecked = (item: TransferItem) => checked.has(exportKey(item));
  const isExplicit = (item: TransferItem) => selection.roots.includes(exportKey(item));
  const selected = preview?.items.filter(isChecked) ?? [];
  const isSelectable = (item: TransferItem) => !!item.id || !!item.key;
  const itemNames = new Map(
    (preview?.items ?? []).map((item) => [transferKey(item), `${item.kind} · ${item.name}`]),
  );

  const rootSelectedCount = selected.filter(isExplicit).length;
  const depSelectedCount = selected.length - rootSelectedCount;
  const remoteSelectedCount = selected.filter((item) => Boolean(item.remoteUrl)).length;
  const fileSelectedCount = selected.reduce((sum, item) => sum + item.files.length, 0);
  const suggestedFilename = `agw-config-${formatLocalDateExact(new Date()).replaceAll("-", "")}.yaml`;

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
      saveTransferFile(blob, suggestedFilename);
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

  if (!initialized || (!preview && !error)) {
    return (
      <div
        className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_18.5rem]"
        aria-busy="true"
      >
        <Skeleton className="h-80 rounded-lg" />
        <Skeleton className="h-52 rounded-lg" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => setRevision((value) => value + 1)}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {preview && !reviewing ? (
        <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_18.5rem] @4xl:items-start">
          <TransferList
            items={preview.items}
            issues={preview.issues}
            checked={isChecked}
            explicit={isExplicit}
            excluded={(item) => selection.excluded.includes(exportKey(item))}
            selectable={isSelectable}
            disabled={downloading}
            onToggle={(item) => changeSelection(toggleExportItem(selection, item, checked))}
            onGroup={(items, nextChecked) =>
              changeSelection(setExportItems(selection, items, nextChecked))
            }
            onClearAll={() => changeSelection({ roots: [], excluded: [] })}
            onKeep={(item) => changeSelection(setExportItems(selection, [item], true))}
          />

          {/* 右侧常驻导出清单检查器。Sticky export manifest inspector. */}
          <aside className="overflow-hidden rounded-lg border border-border bg-card @4xl:sticky @4xl:top-12">
            <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
              <h2 className="text-xs font-semibold">Export manifest</h2>
              {!current ? (
                <span className="inline-flex items-center gap-1 text-11 text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  Syncing
                </span>
              ) : (
                <span className="font-mono text-11 text-muted-foreground">agw/v1</span>
              )}
            </div>

            <div className="space-y-3 p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-13 font-semibold tabular-nums">
                  {selected.length} selected
                </span>
                {selected.length > 0 ? (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {rootSelectedCount} root · {depSelectedCount} dep
                  </span>
                ) : null}
              </div>

              {selected.length === 0 ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Select configurations on the left to build a portable YAML bundle. Required
                  providers, models, skills, and connections are included automatically.
                </p>
              ) : (
                <>
                  <div className="space-y-1 border-t border-border pt-2.5">
                    {transferGroups.map((group) => {
                      const count = selected.filter((item) =>
                        group.kinds.some((kind) => kind === item.kind),
                      ).length;
                      if (count === 0) return null;
                      const GroupIcon = getTransferGroupIcon(group.label);
                      return (
                        <div
                          key={group.label}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="flex items-center gap-1.5 text-muted-foreground">
                            <GroupIcon className="size-3.5 shrink-0" aria-hidden="true" />
                            <span>{group.label}</span>
                          </span>
                          <span className="font-medium tabular-nums text-foreground">{count}</span>
                        </div>
                      );
                    })}
                  </div>

                  <div className="max-h-44 space-y-1 overflow-y-auto agw-scrollbar border-t border-border pt-2.5">
                    {selected.map((item) => {
                      const ItemIcon = getTransferKindIcon(item.kind);
                      const root = isExplicit(item);
                      return (
                        <div
                          key={exportKey(item)}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <ItemIcon
                              className="size-3 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="truncate">{item.name}</span>
                          </span>
                          <span className="shrink-0 text-11 text-muted-foreground">
                            {root ? "Root" : "Dep"}
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  {remoteSelectedCount > 0 || fileSelectedCount > 0 ? (
                    <div className="space-y-1 border-t border-border pt-2 text-11 text-muted-foreground">
                      {remoteSelectedCount > 0 ? (
                        <div className="flex items-center gap-1.5 tabular-nums">
                          <Globe className="size-3 shrink-0" aria-hidden="true" />
                          <span>
                            {remoteSelectedCount} remote source
                            {remoteSelectedCount === 1 ? "" : "s"}
                          </span>
                        </div>
                      ) : null}
                      {fileSelectedCount > 0 ? (
                        <div className="flex items-center gap-1.5 tabular-nums">
                          <FileText className="size-3 shrink-0" aria-hidden="true" />
                          <span>
                            {fileSelectedCount} bundled file{fileSelectedCount === 1 ? "" : "s"}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}

              {!preview.canApply && preview.issues.some((issue) => issue.blocking) ? (
                <p className="text-xs text-destructive">
                  Resolve blocking preview issues before exporting.
                </p>
              ) : null}

              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={!current || !preview.canApply || !selected.length}
                onClick={() => setReviewing(true)}
              >
                Review export
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </aside>
        </div>
      ) : null}

      {preview && reviewing ? (
        <div className="space-y-3">
          {/* 预检顶栏：展示返回入口与目标产物信息。Pre-flight header bar showing back navigation and output target. */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={downloading}
                onClick={leaveReview}
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Edit selection
              </Button>
              <Separator orientation="vertical" className="h-4" />
              <h2 className="text-sm font-semibold">Review export</h2>
            </div>

            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <FileCode2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="font-mono text-foreground">{suggestedFilename}</span>
              <span className="tabular-nums">
                · {selected.length} item{selected.length === 1 ? "" : "s"}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19.5rem] @4xl:items-start">
            <div className="space-y-3">
              <PreviewIssues preview={preview} />

              <div className="overflow-hidden rounded-lg border border-border bg-card">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-muted/30 px-3 py-2 text-xs">
                  {transferGroups.map((group) => {
                    const count = selected.filter((item) =>
                      group.kinds.some((kind) => kind === item.kind),
                    ).length;
                    return (
                      <span
                        key={group.label}
                        className={cn(
                          "inline-flex items-center gap-1 tabular-nums",
                          count > 0 ? "text-foreground" : "text-muted-foreground/60",
                        )}
                      >
                        <span>{group.label}</span>
                        <span className={cn(count > 0 && "font-semibold")}>{count}</span>
                      </span>
                    );
                  })}
                </div>

                <div className="divide-y divide-border">
                  {selected.map((item) => {
                    const ItemIcon = getTransferKindIcon(item.kind);
                    const root = isExplicit(item);
                    const usedBy = item.requiredBy.map((parent) => itemNames.get(parent) ?? parent);
                    const hasMeta =
                      Boolean(item.remoteUrl) ||
                      usedBy.length > 0 ||
                      item.files.length > 0 ||
                      item.differences.length > 0;

                    return (
                      <div key={exportKey(item)} className="space-y-1 px-3 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <ItemIcon
                              className="size-4 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <h3 className="truncate text-sm font-medium">{item.name}</h3>
                            <Badge
                              variant="outline"
                              className="h-5 rounded px-1.5 py-0 text-11 font-normal text-muted-foreground"
                            >
                              {formatTransferKindLabel(item.kind)}
                            </Badge>
                          </div>
                          <Badge
                            variant={root ? "outline" : "secondary"}
                            className="h-5 rounded px-1.5 py-0 text-11 font-normal text-muted-foreground"
                          >
                            {root ? "Root" : "Dependency"}
                          </Badge>
                        </div>

                        {hasMeta ? (
                          <div className="space-y-0.5 pl-5.5 text-xs text-muted-foreground">
                            {usedBy.length > 0 ? <p>Used by {usedBy.join(", ")}</p> : null}
                            {item.remoteUrl ? (
                              <p className="break-all font-mono text-11">
                                Remote source: {item.remoteUrl}
                              </p>
                            ) : null}
                            {item.files.length > 0 ? (
                              <p className="break-all font-mono text-11">
                                Files: {item.files.join(", ")}
                              </p>
                            ) : null}
                            {item.differences.map((detail) => (
                              <p key={detail} className="break-all">
                                {detail}
                              </p>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* 凭据保护与下载操作栏。Credential protection and download controls. */}
            <aside className="overflow-hidden rounded-lg border border-border bg-card @4xl:sticky @4xl:top-12">
              <div className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-2">
                <Lock className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-xs font-semibold">Credentials &amp; security</h3>
              </div>

              <div className="space-y-3 p-3">
                <div className="flex items-start gap-2 rounded-md border border-border bg-muted/25 p-2.5 text-xs text-muted-foreground">
                  <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <p className="leading-relaxed">
                    Check prompts, command arguments, and local files for manually entered tokens or
                    other sensitive content before sharing the YAML.
                  </p>
                </div>

                <div className="space-y-2.5 rounded-md border border-border p-2.5">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="export-encrypted"
                      checked={encrypted}
                      onCheckedChange={(nextChecked) => {
                        setEncrypted(nextChecked === true);
                        setPassword("");
                        setConfirmation("");
                      }}
                    />
                    <Label
                      htmlFor="export-encrypted"
                      className="cursor-pointer text-xs font-medium"
                    >
                      Include encrypted credentials
                    </Label>
                  </div>

                  {encrypted ? (
                    <div className="space-y-2 pt-0.5">
                      <div className="space-y-1">
                        <Label htmlFor="export-password" className="text-xs">
                          Password
                        </Label>
                        <Input
                          id="export-password"
                          type="password"
                          autoComplete="new-password"
                          className="h-8 text-xs"
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="export-confirmation" className="text-xs">
                          Confirm password
                        </Label>
                        <Input
                          id="export-confirmation"
                          type="password"
                          autoComplete="new-password"
                          className="h-8 text-xs"
                          value={confirmation}
                          onChange={(event) => setConfirmation(event.target.value)}
                        />
                      </div>
                      {confirmation && password !== confirmation ? (
                        <p className="text-xs text-destructive">Passwords do not match.</p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="pl-6 text-xs text-muted-foreground">
                      Credential values are excluded by default.
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={downloading}
                    onClick={leaveReview}
                  >
                    Back
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      !current ||
                      downloading ||
                      (encrypted && (!password || password !== confirmation))
                    }
                    onClick={() => void download()}
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    {downloading ? "Downloading…" : "Download YAML"}
                  </Button>
                </div>
              </div>
            </aside>
          </div>
        </div>
      ) : null}
    </div>
  );
}
