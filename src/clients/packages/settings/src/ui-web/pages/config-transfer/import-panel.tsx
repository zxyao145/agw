"use client";

import * as React from "react";
import { useQueryClient } from "@agw/components/query";
import {
  AlertCircle,
  Cable,
  CheckCircle2,
  ExternalLink,
  FileCode2,
  FileUp,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Upload,
} from "lucide-react";

import { apiPost, ApiError, ApiTransportError, getApiErrorMessage } from "@agw/api";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Checkbox,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  cn,
} from "@agw/components";

import {
  createImportForm,
  createTransferCopyName,
  importCheckedKeys,
  importRoots,
  normalizeTransferPreview,
  setImportItems,
  setTransferDecision,
  transferGroups,
  transferKey,
  transferNameLimit,
  validTransferName,
  type ImportOptions,
  type ImportResult,
  type TransferDecision,
  type TransferItem,
  type TransferPreview,
} from "../../../lib/config-transfer";
import { TransferList } from "./transfer-list";
import {
  formatByteSize,
  formatTransferKindLabel,
  getTransferGroupIcon,
  getTransferKindIcon,
  IMPORT_ACTION_LABELS,
} from "./transfer-meta";

const emptyOptions = (): ImportOptions => ({ excluded: [], decisions: [], confirmRemote: false });

const queryKeys = [
  "agents",
  "agentflows",
  "providers",
  "models",
  "modelProviders",
  "mcpToolServers",
  "skills",
  "integrations",
];

type ImportPanelProps = {
  completionTarget: "Web" | "Desktop";
  openAuthorization: (url: string) => void | Promise<void>;
};

export function ImportPanel({ completionTarget, openAuthorization }: ImportPanelProps) {
  const queryClient = useQueryClient();
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [file, setFile] = React.useState<File | null>(null);
  const [fileKey, setFileKey] = React.useState(0);
  const [isDragging, setIsDragging] = React.useState(false);
  const [options, setOptions] = React.useState<ImportOptions>(emptyOptions);
  const [preview, setPreview] = React.useState<TransferPreview | null>(null);
  const [password, setPassword] = React.useState("");
  const [secretValues, setSecretValues] = React.useState<Record<string, string>>({});
  const [dirty, setDirty] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [confirming, setConfirming] = React.useState(false);
  const [result, setResult] = React.useState<ImportResult | null>(null);
  const [uncertain, setUncertain] = React.useState(false);
  const [currentItems, setCurrentItems] = React.useState<TransferItem[] | null>(null);
  const [authorizing, setAuthorizing] = React.useState<string | null>(null);
  const submitting = React.useRef(false);

  const invalidateConfigurations = () => {
    for (const key of queryKeys) void queryClient.invalidateQueries({ queryKey: [key] });
  };

  const review = async (
    source: File,
    nextOptions: ImportOptions,
    nextPassword = password,
    nextSecrets = secretValues,
  ) => {
    setBusy(true);
    setError("");
    try {
      const form = createImportForm(
        source,
        { ...nextOptions, previewVersion: undefined },
        nextPassword,
        nextSecrets,
      );
      const response = await apiPost("/api/config-transfer/import-preview", { body: form });
      setPreview(normalizeTransferPreview(response));
      setDirty(false);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
      setPassword("");
      setSecretValues({});
      setDirty(true);
    } finally {
      setBusy(false);
    }
  };

  const chooseFile = (source: File | undefined) => {
    if (!source) return;
    setResult(null);
    setPreview(null);
    setPassword("");
    setSecretValues({});
    setUncertain(false);
    setCurrentItems(null);
    setOptions(emptyOptions());
    if (source.size > 100 * 1024 * 1024) {
      setFile(null);
      setError("The YAML file exceeds the 100 MiB limit.");
      return;
    }
    setFile(source);
    setDirty(true);
    void review(source, emptyOptions(), "", {});
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (busy || uncertain) return;
    chooseFile(event.dataTransfer.files?.[0]);
  };

  const updateOptions = (next: ImportOptions, resetRemote = true) => {
    setOptions(resetRemote ? { ...next, confirmRemote: false } : next);
    setDirty(true);
  };

  const roots = preview ? importRoots(options, preview.items) : [];
  const checkedKeys = preview ? importCheckedKeys(options, preview.items) : new Set<string>();
  const isChecked = (item: TransferItem) => checkedKeys.has(transferKey(item));
  const isSelectable = (item: TransferItem) => !item.external;
  const selectedItems = preview?.items.filter(isChecked) ?? [];

  const decisionFor = (item: TransferItem): TransferDecision =>
    options.decisions.find((entry) => transferKey(entry) === transferKey(item)) ?? {
      kind: item.kind,
      key: item.key,
      action: item.action,
      ...(item.targetId ? { targetId: item.targetId } : {}),
    };

  const updateDecision = (decision: TransferDecision) =>
    updateOptions(setTransferDecision(options, decision));

  const bulkAction = (action: string) => {
    if (!preview) return;
    let next = options;
    for (const item of preview.items.filter(isChecked)) {
      if (!item.allowedActions.includes(action)) continue;
      const targetId =
        item.targetId ?? (item.candidates.length === 1 ? item.candidates[0].id : undefined);
      if (!targetId) continue;
      next = setTransferDecision(next, { kind: item.kind, key: item.key, action, targetId });
    }
    updateOptions(next);
  };

  const bulkEligible = (item: TransferItem, action: string) =>
    item.allowedActions.includes(action) &&
    (action === "rename" || Boolean(item.targetId || item.candidates.length === 1));

  const bulkCount = (action: string) =>
    preview?.items.filter((item) => isChecked(item) && bulkEligible(item, action)).length ?? 0;

  const bulkRename = async () => {
    if (!preview) return;
    setBusy(true);
    setError("");
    try {
      const response = await apiPost("/api/config-transfer/export-preview", {
        body: { selected: [], excluded: [], credentialMode: "omit" },
      });
      const targets = normalizeTransferPreview(response).items;
      const occupied = new Set(
        [...targets, ...preview.items].map((item) => `${item.kind}/${item.name.toLowerCase()}`),
      );
      let next = options;
      for (const item of preview.items.filter(
        (entry) => isChecked(entry) && bulkEligible(entry, "rename"),
      )) {
        const newName = createTransferCopyName(item.kind, item.name, occupied);
        next = setTransferDecision(next, {
          kind: item.kind,
          key: item.key,
          action: "rename",
          newName,
        });
      }
      updateOptions(next);
    } catch (caught) {
      setError(`Unable to generate copy names: ${getApiErrorMessage(caught)}`);
    } finally {
      setBusy(false);
    }
  };

  const refreshCurrent = async () => {
    setCurrentItems(null);
    try {
      const response = await apiPost("/api/config-transfer/export-preview", {
        body: { selected: [], excluded: [], credentialMode: "omit" },
      });
      setCurrentItems(normalizeTransferPreview(response).items);
    } catch (caught) {
      setError(
        `The import result is unknown. Unable to refresh current configurations: ${getApiErrorMessage(caught)}`,
      );
    }
  };

  const markUncertain = async () => {
    setUncertain(true);
    setError("The import result is unknown. Check the current configurations before retrying.");
    invalidateConfigurations();
    await refreshCurrent();
  };

  const apply = async () => {
    if (!file || !preview?.canApply || dirty || uncertain || submitting.current) return;
    submitting.current = true;
    setConfirming(false);
    setBusy(true);
    setError("");
    try {
      const form = createImportForm(
        file,
        { ...options, previewVersion: preview.previewVersion },
        password,
        secretValues,
      );
      const response = await apiPost("/api/config-transfer/import", { body: form });
      if (
        !response ||
        !Array.isArray(response.items) ||
        !Array.isArray(response.pendingAuthorizations)
      ) {
        await markUncertain();
        return;
      }
      setResult(response);
      setFile(null);
      setPreview(null);
      invalidateConfigurations();
    } catch (caught) {
      if (
        caught instanceof ApiTransportError ||
        (caught instanceof ApiError && caught.status >= 500)
      ) {
        await markUncertain();
      } else {
        setError(getApiErrorMessage(caught));
        setDirty(true);
      }
    } finally {
      setPassword("");
      setSecretValues({});
      setBusy(false);
      submitting.current = false;
    }
  };

  const authorize = async (id: string) => {
    setAuthorizing(id);
    setError("");
    try {
      const response = await apiPost("/api/integrations/oauth/authorize-start", {
        body: { connectionId: id, returnPath: "/integrations", completionTarget },
      });
      if (!response) throw new Error("The server did not return an authorization URL.");
      await openAuthorization(response.authorizationUrl);
    } catch (caught) {
      setError(`Authorization failed: ${getApiErrorMessage(caught)}`);
    } finally {
      setAuthorizing(null);
    }
  };

  const reset = () => {
    setFile(null);
    setFileKey((value) => value + 1);
    setPreview(null);
    setResult(null);
    setOptions(emptyOptions());
    setPassword("");
    setSecretValues({});
    setDirty(false);
    setError("");
    setUncertain(false);
    setCurrentItems(null);
  };

  const invalidDecisions = options.decisions.some(
    (decision) =>
      (decision.action === "rename" && !validTransferName(decision.kind, decision.newName ?? "")) ||
      (["map", "overwrite", "reuse"].includes(decision.action) && !decision.targetId),
  );
  const remoteItems = preview?.items.filter((item) => item.remoteUrl && isChecked(item)) ?? [];
  const secrets = [
    ...new Set(preview?.items.filter(isChecked).flatMap((item) => item.secrets) ?? []),
  ];
  const requiresInputs =
    Boolean(preview?.encrypted) || secrets.length > 0 || remoteItems.length > 0;

  const actionCounts = React.useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of selectedItems) {
      const action = decisionFor(item).action;
      counts[action] = (counts[action] ?? 0) + 1;
    }
    return counts;
  }, [selectedItems, options.decisions]);

  const renderRowActions = (item: TransferItem) => {
    if (!isChecked(item) && !item.requiredBy.length) return null;
    if (!item.allowedActions.length) return null;
    const decision = decisionFor(item);
    const updateAction = (action: string) => {
      const targetId = ["map", "overwrite", "reuse"].includes(action)
        ? (item.targetId ?? (item.candidates.length === 1 ? item.candidates[0].id : undefined))
        : undefined;
      updateDecision({ kind: item.kind, key: item.key, action, ...(targetId ? { targetId } : {}) });
    };

    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Select value={decision.action} onValueChange={updateAction} disabled={busy || uncertain}>
          <SelectTrigger
            size="sm"
            className="h-8 px-2.5 text-sm"
            aria-label={`Action for ${item.name}`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {item.allowedActions.map((action) => (
              <SelectItem key={action} value={action}>
                {IMPORT_ACTION_LABELS[action] ?? action}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {["map", "overwrite", "reuse"].includes(decision.action) ? (
          <Select
            value={decision.targetId ?? ""}
            onValueChange={(targetId) => updateDecision({ ...decision, targetId })}
            disabled={busy || uncertain || !item.candidates.length}
          >
            <SelectTrigger
              size="sm"
              className="h-8 max-w-44 px-2.5 text-sm"
              aria-label={`Target for ${item.name}`}
            >
              <SelectValue placeholder="Choose target" />
            </SelectTrigger>
            <SelectContent>
              {item.candidates.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}

        {decision.action === "rename" ? (
          <Input
            className="h-8 w-44 px-2.5 text-sm"
            aria-label={`New ${item.kind === "Connection" ? "alias" : "name"} for ${item.name}`}
            placeholder={item.kind === "Connection" ? "New alias" : "New name"}
            maxLength={transferNameLimit(item.kind)}
            aria-invalid={!!decision.newName && !validTransferName(item.kind, decision.newName)}
            value={decision.newName ?? ""}
            disabled={busy || uncertain}
            onChange={(event) => updateDecision({ ...decision, newName: event.target.value })}
          />
        ) : null}
      </div>
    );
  };

  const renderDetails = (item: TransferItem) => {
    if (!isChecked(item) && !item.requiredBy.length) return null;
    if (!item.differences.length && !item.files.length) return null;
    return (
      <div className="mt-1.5 ml-6 space-y-0.5 border-l-2 border-border pl-2.5 text-sm text-muted-foreground">
        {item.differences.map((difference) => (
          <p key={difference} className="break-all">
            {difference}
          </p>
        ))}
        {item.files.length ? (
          <p className="break-all font-mono text-sm">Files: {item.files.join(", ")}</p>
        ) : null}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {error ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-destructive/35 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {result ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
            <div className="flex items-center gap-2.5">
              <CheckCircle2
                className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <div>
                <h2 className="text-base font-semibold">Import complete</h2>
                <p className="text-xs tabular-nums text-muted-foreground">
                  {result.items.length} configuration{result.items.length === 1 ? "" : "s"} applied
                </p>
              </div>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={reset}>
              Import another file
            </Button>
          </div>

          {result.pendingAuthorizations.length > 0 ? (
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <div className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-2">
                <Cable className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-xs font-semibold">Connections awaiting authorization</h3>
              </div>
              <div className="divide-y divide-border">
                {result.pendingAuthorizations.map((id) => (
                  <div
                    key={id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-13"
                  >
                    <span className="font-medium">
                      {result.items.find((item) => item.id === id)?.name ?? id}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      disabled={authorizing !== null}
                      onClick={() => void authorize(id)}
                    >
                      Authorize
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="overflow-hidden rounded-lg border border-border bg-card divide-y divide-border">
            {transferGroups.map((group) => {
              const items = result.items.filter((item) =>
                group.kinds.some((kind) => kind === item.kind),
              );
              if (!items.length) return null;
              const GroupIcon = getTransferGroupIcon(group.label);
              return (
                <div key={group.label}>
                  <div className="flex items-center gap-1.5 bg-muted/35 px-3 py-1.5 text-sm font-semibold">
                    <GroupIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                    <h3>
                      {group.label}{" "}
                      <span className="font-normal tabular-nums text-muted-foreground">
                        ({items.length})
                      </span>
                    </h3>
                  </div>
                  <div className="divide-y divide-border/60 border-t border-border">
                    {items.map((item) => {
                      const ItemIcon = getTransferKindIcon(item.kind);
                      const actionText = IMPORT_ACTION_LABELS[item.action] ?? item.action;
                      return (
                        <div
                          key={transferKey(item)}
                          className="flex items-center gap-2 px-3 py-1.5 text-sm"
                        >
                          <ItemIcon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <p className="min-w-0 flex-1 truncate text-muted-foreground">
                            {item.name} · {actionText}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : (
        <>
          {/* 隐藏原生文件控件并保留语义标签关联，支持拖拽与点击上传。
              Visually hidden native file input paired with an accessible Label, supporting drag-and-drop and browse. */}
          <Input
            ref={fileInputRef}
            key={fileKey}
            id="import-file"
            type="file"
            accept=".yaml,.yml,application/yaml,text/yaml"
            className="sr-only"
            disabled={busy || uncertain}
            onChange={(event) => chooseFile(event.target.files?.[0])}
          />

          {!file ? (
            <div
              onDragOver={(event) => {
                event.preventDefault();
                if (!busy && !uncertain) setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              className={cn(
                "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-border bg-muted/15 p-4 transition-colors hover:bg-muted/30",
                isDragging && "border-foreground bg-muted/45",
              )}
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-background">
                  <FileUp className="size-4 text-muted-foreground" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <Label
                    htmlFor="import-file"
                    className="cursor-pointer text-sm font-medium text-foreground"
                  >
                    YAML file
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Drop an Agw configuration bundle (.yaml, .yml · max 100 MiB) or choose a file
                    from disk.
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || uncertain}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="size-3.5" aria-hidden="true" />
                Choose file
              </Button>
            </div>
          ) : (
            <div
              onDragOver={(event) => {
                event.preventDefault();
                if (!busy && !uncertain) setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 transition-colors",
                isDragging && "border-foreground bg-muted/45",
              )}
            >
              <Label htmlFor="import-file" className="sr-only">
                YAML file
              </Label>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <FileCode2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate font-mono text-xs font-medium text-foreground">
                  {file.name}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatByteSize(file.size)}
                </span>
                {preview?.encrypted ? (
                  <Badge
                    variant="outline"
                    className="h-5 gap-1 rounded px-1.5 py-0 text-11 font-normal text-muted-foreground"
                  >
                    <Lock className="size-2.5" aria-hidden="true" />
                    Encrypted
                  </Badge>
                ) : null}
                {busy ? (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    Processing…
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                {file && !preview && !busy && !uncertain ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => void review(file, options)}
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    Retry preview
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={busy || uncertain}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Replace file
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  disabled={busy}
                  onClick={reset}
                >
                  Clear
                </Button>
              </div>
            </div>
          )}

          {uncertain ? (
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <div className="border-b border-border bg-muted/30 px-3 py-2">
                <h2 className="text-xs font-semibold">Verify current configurations</h2>
              </div>
              <div className="space-y-3 p-3">
                {currentItems ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      Check the current configurations against each planned item before continuing.
                    </p>
                    <ul className="divide-y divide-border rounded-md border border-border text-xs">
                      {preview?.items.filter(isChecked).map((planned) => {
                        const decision = decisionFor(planned);
                        const name = decision.newName?.trim() || planned.name;
                        const matches = currentItems.filter(
                          (item) =>
                            item.kind === planned.kind &&
                            ((decision.targetId && item.id === decision.targetId) ||
                              item.name === name),
                        );
                        return (
                          <li
                            key={transferKey(planned)}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
                          >
                            <span className="font-medium">
                              {formatTransferKindLabel(planned.kind)} · {name}
                            </span>
                            <span className="tabular-nums text-muted-foreground">
                              {matches.length
                                ? `${matches.length} current match(es)`
                                : "No current match"}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        setUncertain(false);
                        setDirty(true);
                        setError("");
                        if (file) void review(file, options);
                      }}
                    >
                      I have checked, review again
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void refreshCurrent()}
                  >
                    Refresh current configurations
                  </Button>
                )}
              </div>
            </div>
          ) : null}

          {preview && !uncertain ? (
            <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19.5rem] @4xl:items-start">
              <div className="space-y-3">
                {/* 批量冲突处理工具条。Batch conflict resolution toolbar. */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    Batch conflict actions
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(["reuse", "overwrite", "rename"] as const).map((action) => (
                      <Button
                        key={action}
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2.5 text-xs tabular-nums"
                        disabled={busy || !bulkCount(action)}
                        onClick={() =>
                          action === "rename" ? void bulkRename() : bulkAction(action)
                        }
                      >
                        {action === "rename"
                          ? "Create with new names"
                          : IMPORT_ACTION_LABELS[action]}{" "}
                        ({bulkCount(action)})
                      </Button>
                    ))}
                  </div>
                </div>

                <TransferList
                  items={preview.items}
                  issues={preview.issues}
                  checked={isChecked}
                  explicit={(item) => roots.includes(transferKey(item))}
                  excluded={(item) => options.excluded.includes(transferKey(item))}
                  selectable={isSelectable}
                  disabled={busy}
                  onToggle={(item) =>
                    updateOptions(setImportItems(options, preview, [item], !isChecked(item)))
                  }
                  onGroup={(items, nextChecked) =>
                    updateOptions(setImportItems(options, preview, items, nextChecked))
                  }
                  onClearAll={() => {
                    updateOptions({ ...emptyOptions(), selected: [] });
                    setPassword("");
                    setSecretValues({});
                  }}
                  onKeep={(item) => updateOptions(setImportItems(options, preview, [item], true))}
                  renderRowActions={renderRowActions}
                  renderDetails={renderDetails}
                />
              </div>

              {/* 右侧常驻导入检查器：聚合密码、密钥、远程源授权与执行按钮。
                  Sticky import inspector consolidating credentials, remote consent, plan summary, and execution actions. */}
              <aside className="space-y-3 @4xl:sticky @4xl:top-12">
                {requiresInputs ? (
                  <div className="overflow-hidden rounded-lg border border-border bg-card">
                    <div className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-2">
                      <KeyRound className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <h2 className="text-xs font-semibold">Credentials &amp; permissions</h2>
                    </div>

                    <div className="space-y-2.5 p-3">
                      {preview.encrypted ? (
                        <div className="space-y-1">
                          <Label htmlFor="import-password" className="text-xs">
                            YAML password
                          </Label>
                          <Input
                            id="import-password"
                            type="password"
                            autoComplete="current-password"
                            className="h-8 text-xs"
                            value={password}
                            disabled={busy}
                            onChange={(event) => {
                              setPassword(event.target.value);
                              setDirty(true);
                            }}
                          />
                        </div>
                      ) : null}

                      {secrets.map((secret) => (
                        <div key={secret} className="space-y-1">
                          <Label htmlFor={`secret-${secret}`} className="text-xs">
                            Credential · {secret}
                          </Label>
                          <Input
                            id={`secret-${secret}`}
                            type="password"
                            autoComplete="new-password"
                            className="h-8 text-xs"
                            disabled={busy}
                            value={secretValues[secret] ?? ""}
                            onChange={(event) => {
                              setSecretValues((current) => ({
                                ...current,
                                [secret]: event.target.value,
                              }));
                              setDirty(true);
                            }}
                          />
                        </div>
                      ))}

                      {remoteItems.length > 0 ? (
                        <div
                          className={cn(
                            "space-y-2",
                            (preview.encrypted || secrets.length > 0) &&
                              "border-t border-border pt-2.5",
                          )}
                        >
                          <div className="flex items-center gap-1.5 text-xs font-medium">
                            <Globe className="size-3.5 text-muted-foreground" aria-hidden="true" />
                            <span className="tabular-nums">
                              Remote sources ({remoteItems.length})
                            </span>
                          </div>
                          <div className="max-h-24 space-y-1 overflow-y-auto agw-scrollbar rounded-md bg-muted/40 p-2 font-mono text-11 text-muted-foreground">
                            {remoteItems.map((item) => (
                              <p key={transferKey(item)} className="break-all">
                                {item.remoteUrl}
                              </p>
                            ))}
                          </div>
                          <div className="flex items-start gap-2">
                            <Checkbox
                              id="confirm-remote"
                              className="mt-0.5"
                              checked={options.confirmRemote}
                              disabled={busy}
                              onCheckedChange={(nextChecked) =>
                                updateOptions(
                                  { ...options, confirmRemote: nextChecked === true },
                                  false,
                                )
                              }
                            />
                            <Label
                              htmlFor="confirm-remote"
                              className="cursor-pointer text-xs leading-snug font-normal"
                            >
                              Allow fetching the selected remote sources
                            </Label>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                <div className="overflow-hidden rounded-lg border border-border bg-card">
                  <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
                    <h2 className="text-xs font-semibold">Import plan</h2>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {selectedItems.length} selected
                    </span>
                  </div>

                  <div className="space-y-3 p-3">
                    {selectedItems.length > 0 ? (
                      <div className="space-y-1">
                        {Object.entries(IMPORT_ACTION_LABELS).map(([action, label]) => {
                          const count = actionCounts[action] ?? 0;
                          if (count === 0) return null;
                          return (
                            <div
                              key={action}
                              className="flex items-center justify-between gap-2 text-xs"
                            >
                              <span className="text-muted-foreground">{label}</span>
                              <span className="font-medium tabular-nums text-foreground">
                                {count}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        Select at least one configuration from the bundle to import.
                      </p>
                    )}

                    {dirty ? (
                      <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
                        <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
                        <span>Review changes to update the import plan.</span>
                      </div>
                    ) : !preview.canApply && preview.issues.some((issue) => issue.blocking) ? (
                      <p className="text-xs text-destructive">
                        Resolve blocking preview issues before importing.
                      </p>
                    ) : invalidDecisions ? (
                      <p className="text-xs text-destructive">
                        Provide valid names and targets for all selected items.
                      </p>
                    ) : null}

                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={dirty ? "secondary" : "outline"}
                        disabled={busy || !file}
                        onClick={() => file && void review(file, options)}
                      >
                        Review changes
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || dirty || !preview.canApply || invalidDecisions}
                        onClick={() => setConfirming(true)}
                      >
                        Confirm import
                      </Button>
                    </div>
                  </div>
                </div>
              </aside>
            </div>
          ) : null}
        </>
      )}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent className="p-4 gap-3">
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm configuration import</AlertDialogTitle>
            <AlertDialogDescription>
              Import {selectedItems.length} selected configurations? Overwrites update existing
              configurations and their references.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void apply()}>Import</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
