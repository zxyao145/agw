"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@agw/components/query";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { getApiErrorMessage, getApiRuntime } from "@agw/api";
import { getAuthSession } from "@agw/auth";
import {
  Badge,
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@agw/components";

import {
  listServerExtensions,
  setServerExtensionEnabled,
  type ServerExtensionStatus,
} from "../services/server-extensions";
import {
  executeMarketplaceOperation,
  getMarketplaceSettings,
  listMarketplaceEntries,
  previewMarketplaceOperation,
  updateMarketplaceSettings,
  type MarketplaceEntry,
  type MarketplaceInstallation,
  type MarketplacePreview,
  type MarketplaceRequest,
  type MarketplaceSettings,
  type MarketplaceSettingsRequest,
} from "../services/server-marketplace";
import {
  MarketplaceReviewDialog,
  MarketplaceUninstallDialog,
  MarketplaceVersionDialog,
  type UninstallSelection,
} from "./marketplace-dialogs";
import {
  filterMarketplaceEntries,
  isManagedInstallation,
  isPendingInstallation,
  marketplaceTargets,
} from "./marketplace-model";
import { MarketplaceSourceSettings } from "./marketplace-source-settings";

const EXTENSIONS_QUERY_KEY = ["server-extensions"] as const;
const MARKETPLACE_QUERY_KEY = ["server-extension-marketplace"] as const;
const SETTINGS_QUERY_KEY = [...MARKETPLACE_QUERY_KEY, "settings"] as const;
const REFRESH_INTERVAL_MS = 5000;

export function ServerExtensionsPage() {
  return <ServerExtensionsManager />;
}

export function ServerExtensionsManager({ onChanged }: { onChanged?: () => Promise<void> }) {
  const session = useQuery({
    queryKey: ["server-extension-admin-session"],
    queryFn: getAuthSession,
    staleTime: 0,
    retry: false,
  });

  if (session.isPending) {
    return <p className="text-sm text-muted-foreground">Checking administrator access…</p>;
  }
  if (session.isError) {
    return (
      <section className="space-y-2" role="alert">
        <h1 className="text-xl font-semibold">Server extensions</h1>
        <p className="text-sm text-destructive">
          Unable to verify administrator access: {getApiErrorMessage(session.error)}
        </p>
        <Button variant="outline" onClick={() => void session.refetch()}>
          Try again
        </Button>
      </section>
    );
  }
  if (!session.data.isAdmin) {
    return (
      <section className="space-y-2" role="alert">
        <h1 className="text-xl font-semibold">Server extensions</h1>
        <p className="text-sm text-muted-foreground">
          Administrator access is required to manage server extensions.
        </p>
      </section>
    );
  }
  const server =
    getApiRuntime().baseUrl || (typeof window === "undefined" ? "" : window.location.origin);
  return <ServerExtensionsAdmin key={server} server={server} onChanged={onChanged} />;
}

type PendingReview = { request: MarketplaceRequest; preview: MarketplacePreview };
type InventoryItem = {
  id: string;
  status?: ServerExtensionStatus;
  installation?: MarketplaceInstallation;
};

function inventoryItems(
  statuses: ServerExtensionStatus[],
  installations: MarketplaceInstallation[],
): InventoryItem[] {
  const items = new Map<string, InventoryItem>();
  for (const status of statuses) items.set(status.id, { id: status.id, status });
  for (const installation of installations) {
    if (installation.state === "uninstalled" && !items.has(installation.id)) continue;
    const item = items.get(installation.id) ?? { id: installation.id };
    item.installation = installation;
    items.set(item.id, item);
  }
  return [...items.values()].sort((left, right) =>
    (left.status?.displayName ?? left.id).localeCompare(right.status?.displayName ?? right.id),
  );
}

function ServerExtensionsAdmin({
  server,
  onChanged,
}: {
  server: string;
  onChanged?: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [entry, setEntry] = React.useState<MarketplaceEntry | null>(null);
  const [uninstall, setUninstall] = React.useState<UninstallSelection | null>(null);
  const [review, setReview] = React.useState<PendingReview | null>(null);
  const settings = useQuery({
    queryKey: SETTINGS_QUERY_KEY,
    queryFn: getMarketplaceSettings,
    refetchInterval: REFRESH_INTERVAL_MS,
    retry: false,
  });
  const extensions = useQuery({
    queryKey: EXTENSIONS_QUERY_KEY,
    queryFn: listServerExtensions,
    refetchInterval: REFRESH_INTERVAL_MS,
    retry: false,
  });
  const catalog = useQuery({
    queryKey: [...MARKETPLACE_QUERY_KEY, "catalog", settings.data?.indexUrl],
    queryFn: listMarketplaceEntries,
    enabled: settings.data !== undefined,
    retry: false,
  });

  async function refreshAfterChange() {
    await Promise.all([
      onChanged?.().catch((reason: unknown) => {
        setError(`Unable to refresh Desktop extensions: ${getApiErrorMessage(reason)}`);
      }),
      client.invalidateQueries({ queryKey: EXTENSIONS_QUERY_KEY }),
      client.invalidateQueries({ queryKey: MARKETPLACE_QUERY_KEY }),
    ]);
  }

  async function saveSource(request: MarketplaceSettingsRequest): Promise<boolean> {
    setBusy("Saving source…");
    setError(null);
    try {
      const updated = await updateMarketplaceSettings(request);
      client.setQueryData<MarketplaceSettings>(SETTINGS_QUERY_KEY, updated);
      toast.success("Marketplace source saved.");
      await refreshAfterChange();
      return true;
    } catch (reason) {
      setError(getApiErrorMessage(reason));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function setEnablement(status: ServerExtensionStatus) {
    setBusy("Updating enablement…");
    setError(null);
    try {
      await setServerExtensionEnabled(status.id, !status.isEnabled);
      toast.success(`${status.displayName} ${status.isEnabled ? "disabled" : "enabled"}.`);
    } catch (reason) {
      setError(getApiErrorMessage(reason));
    } finally {
      await refreshAfterChange();
      setBusy(null);
    }
  }

  async function reviewOperation(request: MarketplaceRequest) {
    setEntry(null);
    setUninstall(null);
    setReview(null);
    setBusy("Checking operation…");
    setError(null);
    try {
      const preview = await previewMarketplaceOperation(request);
      setReview({ request, preview });
    } catch (reason) {
      setError(getApiErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  }

  async function confirmOperation(confirmMigration: boolean, confirmPurge: boolean) {
    if (!review) return;
    setBusy("Applying changes…");
    setError(null);
    try {
      const updated = await executeMarketplaceOperation({
        ...review.request,
        confirmation: review.preview.confirmation,
        confirmMigration,
        confirmPurge,
      });
      client.setQueryData<MarketplaceSettings>(SETTINGS_QUERY_KEY, updated);
      toast.success("Extension changes applied.");
    } catch (reason) {
      setError(getApiErrorMessage(reason));
    } finally {
      setReview(null);
      await refreshAfterChange();
      setBusy(null);
    }
  }

  const items = inventoryItems(extensions.data ?? [], settings.data?.installations ?? []);
  const entries = catalog.data ?? [];
  const selectedItem = entry ? items.find((item) => item.id === entry.id) : undefined;
  const reviewedItem = items.find((item) => item.id === review?.request.extensionId);
  const reviewedName =
    reviewedItem?.status?.displayName ??
    entries.find((item) => item.id === review?.request.extensionId)?.displayName;

  return (
    <section className="w-full max-w-5xl space-y-4 py-4">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold">Server extensions</h1>
          <p className="text-sm text-muted-foreground">{server}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={busy !== null}
          onClick={() => {
            setError(null);
            void client.invalidateQueries({ queryKey: EXTENSIONS_QUERY_KEY });
            void client.invalidateQueries({ queryKey: MARKETPLACE_QUERY_KEY });
          }}
        >
          <RefreshCw /> Refresh
        </Button>
      </header>
      {busy && (
        <p role="status" className="text-sm text-muted-foreground">
          {busy}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Tabs defaultValue="installed">
        <TabsList>
          <TabsTrigger value="installed">Installed</TabsTrigger>
          <TabsTrigger value="marketplace">Marketplace</TabsTrigger>
          <TabsTrigger value="source">Source</TabsTrigger>
        </TabsList>
        <TabsContent value="installed" className="space-y-2">
          {extensions.isPending || settings.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading server extensions…
            </p>
          ) : extensions.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {getApiErrorMessage(extensions.error)}
            </p>
          ) : items.length === 0 ? (
            <p className="text-sm text-muted-foreground">No server extensions are installed.</p>
          ) : (
            <div className="divide-y divide-border">
              {items.map((item) => {
                const catalogEntry = entries.find((candidate) => candidate.id === item.id);
                return (
                  <InventoryRow
                    key={item.id}
                    item={item}
                    settingsAvailable={!!settings.data}
                    busy={busy !== null}
                    catalogEntry={catalogEntry}
                    onEnable={(status) => void setEnablement(status)}
                    onManage={setEntry}
                    onUninstall={setUninstall}
                  />
                );
              })}
            </div>
          )}
          {settings.isError && (
            <p role="alert" className="text-sm text-destructive">
              Marketplace settings: {getApiErrorMessage(settings.error)}
            </p>
          )}
        </TabsContent>
        <TabsContent value="marketplace" className="space-y-3">
          {settings.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading marketplace…
            </p>
          ) : settings.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {getApiErrorMessage(settings.error)}
            </p>
          ) : catalog.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading catalog…
            </p>
          ) : catalog.isError ? (
            <p role="alert" className="text-sm text-destructive">
              Unable to load the catalog: {getApiErrorMessage(catalog.error)}
            </p>
          ) : (
            <MarketplaceCatalog
              entries={entries}
              items={items}
              busy={busy !== null}
              onManage={setEntry}
            />
          )}
        </TabsContent>
        <TabsContent value="source" className="space-y-3">
          {settings.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading source settings…
            </p>
          ) : settings.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {getApiErrorMessage(settings.error)}
            </p>
          ) : settings.data ? (
            <MarketplaceSourceSettings
              settings={settings.data}
              busy={busy !== null}
              onSave={saveSource}
            />
          ) : null}
        </TabsContent>
      </Tabs>
      {entry && settings.data && (
        <MarketplaceVersionDialog
          key={entry.id}
          entry={entry}
          installation={selectedItem?.installation}
          status={selectedItem?.status}
          indexUrl={settings.data.indexUrl}
          onCancel={() => setEntry(null)}
          onReview={(request) => void reviewOperation(request)}
        />
      )}
      {uninstall && (
        <MarketplaceUninstallDialog
          selection={uninstall}
          onCancel={() => setUninstall(null)}
          onReview={(request) => void reviewOperation(request)}
        />
      )}
      {review && (
        <MarketplaceReviewDialog
          key={review.preview.confirmation}
          server={server}
          name={reviewedName}
          previousSource={reviewedItem?.installation?.source}
          request={review.request}
          preview={review.preview}
          busy={busy !== null}
          onCancel={() => setReview(null)}
          onRetry={() => void reviewOperation(review.request)}
          onConfirm={(migration, purge) => void confirmOperation(migration, purge)}
        />
      )}
    </section>
  );
}

function InventoryRow({
  item,
  settingsAvailable,
  busy,
  catalogEntry,
  onEnable,
  onManage,
  onUninstall,
}: {
  item: InventoryItem;
  settingsAvailable: boolean;
  busy: boolean;
  catalogEntry?: MarketplaceEntry;
  onEnable(status: ServerExtensionStatus): void;
  onManage(entry: MarketplaceEntry): void;
  onUninstall(selection: UninstallSelection): void;
}) {
  const { status, installation } = item;
  const name = status?.displayName ?? catalogEntry?.displayName ?? item.id;
  const retained = installation?.state === "retained" || installation?.state === "purgeFailed";
  const managed = isManagedInstallation(installation);
  const updating = busy || isPendingInstallation(installation);
  const version =
    installation && (managed || retained) ? installation.version : status?.currentVersion;
  return (
    <article
      className="flex flex-wrap items-start justify-between gap-2 py-3"
      data-server-extension-id={item.id}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold wrap-anywhere">{name}</h2>
          {version && <span className="text-xs text-muted-foreground tabular-nums">{version}</span>}
          {status && <Badge variant="secondary">{status.state}</Badge>}
          {status && (
            <Badge variant="outline">
              {status.isEnabled ? "Shared enabled" : "Shared disabled"}
            </Badge>
          )}
          {settingsAvailable && (
            <Badge variant="outline">
              {retained ? "Data retained" : managed ? "Marketplace" : "Manual"}
            </Badge>
          )}
          {installation &&
            installation.state !== "installed" &&
            installation.state !== "retained" && (
              <Badge variant="outline">{installation.state}</Badge>
            )}
        </div>
        <p className="text-xs text-muted-foreground wrap-anywhere">
          {status?.name ?? item.id}
          {status?.author ? ` · ${status.author}` : ""}
          {status ? ` · ${marketplaceTargets(status.targets)}` : ""}
        </p>
        {installation?.source && (
          <p className="text-xs text-muted-foreground wrap-anywhere">
            Source {installation.source}
          </p>
        )}
        {status && (
          <p className="text-xs text-muted-foreground tabular-nums">
            Active invocations {status.activeInvocations} · Active leases {status.activeLeases}
          </p>
        )}
        {(status?.errorCode != null || status?.errorMessage || installation?.error) && (
          <p className="text-xs text-destructive">
            {status?.errorCode != null ? `Error ${status.errorCode} ` : ""}
            {status?.errorMessage || installation?.error}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {status && (
          <Button size="sm" variant="outline" disabled={updating} onClick={() => onEnable(status)}>
            {status.isEnabled ? "Disable" : "Enable"}
          </Button>
        )}
        {catalogEntry && settingsAvailable && (
          <Button
            size="sm"
            variant="outline"
            disabled={updating}
            onClick={() => onManage(catalogEntry)}
          >
            Manage versions
          </Button>
        )}
        {installation && version && (managed || retained) && (
          <Button
            size="sm"
            variant="outline"
            disabled={updating}
            onClick={() => onUninstall({ id: item.id, name, version, retained })}
          >
            {retained ? "Delete data" : "Uninstall"}
          </Button>
        )}
      </div>
    </article>
  );
}

function MarketplaceCatalog({
  entries,
  items,
  busy,
  onManage,
}: {
  entries: MarketplaceEntry[];
  items: InventoryItem[];
  busy: boolean;
  onManage(entry: MarketplaceEntry): void;
}) {
  const [query, setQuery] = React.useState("");
  const [type, setType] = React.useState("all");
  const [target, setTarget] = React.useState("all");
  const types = [...new Set(entries.flatMap((item) => item.types))].sort();
  const matches = filterMarketplaceEntries(entries, query, type, target);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search server extensions"
          placeholder="Search extensions"
          className="h-8 min-w-36 max-w-64"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Select value={type} onValueChange={setType}>
          <SelectTrigger size="sm" aria-label="Extension type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            {types.map((item) => (
              <SelectItem key={item} value={item}>
                {item}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={target} onValueChange={setTarget}>
          <SelectTrigger size="sm" aria-label="Extension target">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All targets</SelectItem>
            <SelectItem value="1">Server</SelectItem>
            <SelectItem value="3">Server + Desktop</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {matches.length === 0 ? (
        <p className="text-sm text-muted-foreground">No extensions found.</p>
      ) : (
        <div className="divide-y divide-border">
          {matches.map((item) => {
            const installed = items.find((candidate) => candidate.id === item.id);
            return (
              <article
                key={item.id}
                className="flex flex-wrap items-start justify-between gap-2 py-3"
                data-marketplace-id={item.id}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold wrap-anywhere">{item.displayName}</h2>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {item.version}
                    </span>
                    <Badge variant="outline">{marketplaceTargets(item.targets)}</Badge>
                  </div>
                  <p className="text-sm wrap-anywhere">{item.description}</p>
                  <p className="text-xs text-muted-foreground">
                    {[item.author, ...item.types].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || isPendingInstallation(installed?.installation)}
                  onClick={() => onManage(item)}
                >
                  {installed?.status || installed?.installation ? "Manage" : "Install…"}
                </Button>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
