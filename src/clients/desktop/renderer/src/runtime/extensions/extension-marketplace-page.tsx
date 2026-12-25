"use client";

import * as React from "react";
import { ArrowLeft, Download, RefreshCw } from "lucide-react";
import semver from "semver";
import { toast } from "sonner";
import { Badge, Button, Input } from "@agw/components";
import {
  MARKETPLACE_TARGETS,
  type MarketplaceListing,
  type MarketplaceSelection,
} from "@desktop/shared/extension-marketplace";
import type { ExtensionState } from "./extension-host";

export function ExtensionMarketplacePage({
  extensions,
  installing,
  onBack,
  onInstall,
}: {
  extensions: readonly ExtensionState[];
  installing: string | null;
  onBack(): void;
  onInstall(selection: MarketplaceSelection): void;
}) {
  const [releases, setReleases] = React.useState<MarketplaceListing[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    let active = true;
    setError(null);
    setReleases(null);
    void window.agwDesktop!.listMarketplaceExtensions().then(
      (items) => {
        if (active) setReleases(items);
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      active = false;
    };
  }, [revision]);

  const search = query.trim().toLowerCase();
  const matches = releases?.filter((item) =>
    [item.displayName, item.author, item.description, item.slug, item.id].some((field) =>
      field.toLowerCase().includes(search),
    ),
  );
  const installed = new Map(
    extensions
      .filter((item) => item.installed.source !== "server" || item.installed.serverAvailable)
      .map((item) => [item.extensionId, item.installed]),
  );

  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" disabled={installing !== null} onClick={onBack}>
          <ArrowLeft /> Extensions
        </Button>
        <h1 className="agw-page-title">Marketplace</h1>
        <Input
          type="search"
          aria-label="Search extensions"
          placeholder="Search extensions"
          className="ml-auto h-8 max-w-64"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="Refresh marketplace"
          disabled={installing !== null || (!error && !releases)}
          onClick={refresh}
        >
          <RefreshCw />
        </Button>
      </header>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : !matches ? (
        <p role="status">Loading extensions…</p>
      ) : matches.length === 0 ? (
        <p className="agw-page-description">No extensions found.</p>
      ) : null}
      {matches?.some((item) => item.targets !== 2) ? (
        <p className="text-sm text-muted-foreground">
          For Server packages, stop all hosts, extract each ZIP into its own folder under{" "}
          <code>Extensions:Directory</code> on every host, then restart and enable it in Server
          extensions. Desktop views sync from the connected Server.
        </p>
      ) : null}
      <div className="divide-y divide-border">
        {matches?.map((item) => {
          const local = installed.get(item.id);
          const version = local?.manifest?.version;
          const managed = local?.source === "server";
          const current = version !== undefined && semver.gte(version, item.version);
          let action = version ? "Update" : "Install";
          if (current) action = "Installed";
          if (managed) action = "Server managed";
          if (installing === item.id) action = "Installing…";
          return (
            <section
              key={item.id}
              data-marketplace-id={item.id}
              className="flex items-start gap-3 py-3"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <h2 className="font-semibold wrap-anywhere">{item.displayName}</h2>
                  <span className="text-xs text-muted-foreground tabular-nums">{item.version}</span>
                  <Badge variant="outline">{MARKETPLACE_TARGETS[item.targets]}</Badge>
                </div>
                <p className="text-sm wrap-anywhere">{item.description}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {item.author && `${item.author} · `}
                  {Math.ceil(item.size / 1024).toLocaleString()} KiB
                  {version && ` · Installed ${version}`}
                </p>
                {item.targets !== 2 ? (
                  <p className="font-mono text-xs break-all text-muted-foreground">
                    SHA-256 {item.sha256}
                  </p>
                ) : null}
              </div>
              {item.targets === 2 ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={installing !== null || managed || current}
                  onClick={() => onInstall({ id: item.id, sha256: item.sha256 })}
                >
                  {action}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void window
                      .agwDesktop!.openExternal(item.downloadUrl)
                      .catch((reason: unknown) => toast.error(String(reason)));
                  }}
                >
                  <Download /> Download ZIP
                </Button>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
