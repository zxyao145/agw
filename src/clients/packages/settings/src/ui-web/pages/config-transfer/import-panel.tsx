"use client";

import * as React from "react";
import { useQueryClient } from "@agw/components/query";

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
  Button,
  Checkbox,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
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

const emptyOptions = (): ImportOptions => ({ excluded: [], decisions: [], confirmRemote: false });
const actionLabels: Record<string, string> = {
  create: "Create",
  reuse: "Reuse existing",
  overwrite: "Overwrite existing",
  rename: "Create with a new name",
  map: "Map to existing",
};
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
  const [file, setFile] = React.useState<File | null>(null);
  const [fileKey, setFileKey] = React.useState(0);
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
  const updateOptions = (next: ImportOptions, resetRemote = true) => {
    setOptions(resetRemote ? { ...next, confirmRemote: false } : next);
    setDirty(true);
  };
  const roots = preview ? importRoots(options, preview.items) : [];
  const checkedKeys = preview ? importCheckedKeys(options, preview.items) : new Set<string>();
  const isChecked = (item: TransferItem) => checkedKeys.has(transferKey(item));
  const isSelectable = (item: TransferItem) => !item.external;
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

  const renderDetails = (item: TransferItem) => {
    if (!isChecked(item) && !item.requiredBy.length) return null;
    const decision = decisionFor(item);
    const updateAction = (action: string) => {
      const targetId = ["map", "overwrite", "reuse"].includes(action)
        ? (item.targetId ?? (item.candidates.length === 1 ? item.candidates[0].id : undefined))
        : undefined;
      updateDecision({ kind: item.kind, key: item.key, action, ...(targetId ? { targetId } : {}) });
    };
    return (
      <div className="space-y-2 pl-6">
        {item.allowedActions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={decision.action}
              onValueChange={updateAction}
              disabled={busy || uncertain}
            >
              <SelectTrigger size="sm" aria-label={`Action for ${item.name}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {item.allowedActions.map((action) => (
                  <SelectItem key={action} value={action}>
                    {actionLabels[action] ?? action}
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
                <SelectTrigger size="sm" aria-label={`Target for ${item.name}`}>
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
                className="h-8 w-48"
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
        ) : null}
        {item.differences.map((difference) => (
          <p key={difference} className="break-all text-xs text-muted-foreground">
            {difference}
          </p>
        ))}
        {item.files.length ? (
          <p className="break-all text-xs text-muted-foreground">Files: {item.files.join(", ")}</p>
        ) : null}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {result ? (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Import complete</h2>
          {transferGroups.map((group) => {
            const items = result.items.filter((item) =>
              group.kinds.some((kind) => kind === item.kind),
            );
            return items.length ? (
              <div key={group.label} className="border-b border-border pb-2 text-sm">
                <h3 className="font-medium">
                  {group.label}{" "}
                  <span className="tabular-nums text-muted-foreground">({items.length})</span>
                </h3>
                {items.map((item) => (
                  <p key={transferKey(item)} className="text-muted-foreground">
                    {item.name} · {actionLabels[item.action] ?? item.action}
                  </p>
                ))}
              </div>
            ) : null;
          })}
          {result.pendingAuthorizations.length ? (
            <div className="space-y-2">
              <h3 className="font-medium">Connections awaiting authorization</h3>
              {result.pendingAuthorizations.map((id) => (
                <div key={id} className="flex items-center gap-2 text-sm">
                  <span>{result.items.find((item) => item.id === id)?.name ?? id}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={authorizing !== null}
                    onClick={() => void authorize(id)}
                  >
                    Authorize
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          <Button variant="outline" onClick={reset}>
            Import another file
          </Button>
        </section>
      ) : (
        <>
          <div className="space-y-2">
            <Label htmlFor="import-file">YAML file</Label>
            <Input
              key={fileKey}
              id="import-file"
              type="file"
              accept=".yaml,.yml,application/yaml,text/yaml"
              disabled={busy || uncertain}
              onChange={(event) => chooseFile(event.target.files?.[0])}
            />
          </div>
          {uncertain ? (
            <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
              <h2 className="font-medium">Verify current configurations</h2>
              {currentItems ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    Check the current configurations against each planned item before continuing.
                  </p>
                  <ul className="text-sm">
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
                        <li key={transferKey(planned)}>
                          {planned.kind} · {name} ·{" "}
                          {matches.length
                            ? `${matches.length} current match(es)`
                            : "No current match"}
                        </li>
                      );
                    })}
                  </ul>
                  <Button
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
                <Button size="sm" variant="outline" onClick={() => void refreshCurrent()}>
                  Refresh current configurations
                </Button>
              )}
            </div>
          ) : null}
          {preview && !uncertain ? (
            <>
              {preview.encrypted ? (
                <div className="space-y-2">
                  <Label htmlFor="import-password">YAML password</Label>
                  <Input
                    id="import-password"
                    type="password"
                    autoComplete="current-password"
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
                  <Label htmlFor={`secret-${secret}`}>Credential · {secret}</Label>
                  <Input
                    id={`secret-${secret}`}
                    type="password"
                    autoComplete="new-password"
                    disabled={busy}
                    value={secretValues[secret] ?? ""}
                    onChange={(event) => {
                      setSecretValues((current) => ({ ...current, [secret]: event.target.value }));
                      setDirty(true);
                    }}
                  />
                </div>
              ))}
              {remoteItems.length ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium">Remote sources</p>
                  {remoteItems.map((item) => (
                    <p key={transferKey(item)} className="break-all text-sm text-muted-foreground">
                      {item.remoteUrl}
                    </p>
                  ))}
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="confirm-remote"
                      checked={options.confirmRemote}
                      disabled={busy}
                      onCheckedChange={(checked) =>
                        updateOptions({ ...options, confirmRemote: checked === true }, false)
                      }
                    />
                    <Label htmlFor="confirm-remote">
                      Allow fetching the selected remote sources
                    </Label>
                  </div>
                </div>
              ) : null}
              <div className="space-y-2">
                {["reuse", "overwrite", "rename"].map((action) => {
                  const unavailable = preview.items.filter(
                    (item) => isChecked(item) && !bulkEligible(item, action),
                  );
                  return (
                    <div key={action} className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !bulkCount(action)}
                        onClick={() =>
                          action === "rename" ? void bulkRename() : bulkAction(action)
                        }
                      >
                        {action === "rename" ? "Create with new names" : actionLabels[action]} (
                        {bulkCount(action)})
                      </Button>
                      {unavailable.length ? (
                        <details className="text-xs text-muted-foreground">
                          <summary className="cursor-pointer">
                            {unavailable.length} unavailable
                          </summary>
                          <ul className="pl-4">
                            {unavailable.map((item) => (
                              <li key={transferKey(item)}>
                                {item.kind} · {item.name}
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </div>
                  );
                })}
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
                onGroup={(items, checked) =>
                  updateOptions(setImportItems(options, preview, items, checked))
                }
                onClearAll={() => {
                  updateOptions({ ...emptyOptions(), selected: [] });
                  setPassword("");
                  setSecretValues({});
                }}
                onKeep={(item) => updateOptions(setImportItems(options, preview, [item], true))}
                renderDetails={renderDetails}
              />
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="outline"
                  disabled={busy || !file}
                  onClick={() => file && void review(file, options)}
                >
                  Review changes
                </Button>
                <Button
                  disabled={busy || dirty || !preview.canApply || invalidDecisions}
                  onClick={() => setConfirming(true)}
                >
                  Confirm import
                </Button>
              </div>
              {dirty ? (
                <p className="text-sm text-muted-foreground">
                  Review changes to update the import plan.
                </p>
              ) : null}
            </>
          ) : null}
          {file && !preview && !busy && !uncertain ? (
            <Button variant="outline" onClick={() => void review(file, options)}>
              Retry preview
            </Button>
          ) : null}
          {busy ? <p className="text-sm text-muted-foreground">Processing…</p> : null}
        </>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent className="p-4 gap-3">
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm configuration import</AlertDialogTitle>
            <AlertDialogDescription>
              Import {preview?.items.filter(isChecked).length ?? 0} selected configurations?
              Overwrites update existing configurations and their references.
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
