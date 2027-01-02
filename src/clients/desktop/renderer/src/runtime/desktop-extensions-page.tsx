"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  FileArchive,
  FolderOpen,
  FolderPlus,
  PackagePlus,
  RefreshCw,
  RotateCw,
  Settings,
  SquareArrowRightExit,
  Store,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { ServerExtensionsManager } from "@agw/server-extensions";
import { extensionDisplayName } from "@desktop/shared/extension-manifest";
import type { MarketplaceSelection } from "@desktop/shared/extension-marketplace";

import {
  Badge,
  Button,
  Checkbox,
  cn,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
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
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@agw/components";
import type {
  ExtensionInstallPreview,
  ExtensionInstallSource,
  ExtensionRecoveryNotice,
} from "@desktop/shared/contracts";
import { type ExtensionManifest, HIGH_RISK_EXTENSION_PERMISSIONS } from "@agw/extension-sdk";
import {
  isUnencryptedHostPermission,
  parseHostPermission,
} from "@desktop/shared/extension-host-permissions";
import {
  PERMISSION_DESCRIPTIONS,
  READ_PERMISSIONS,
} from "@desktop/shared/extension-permission-descriptions";
import { buildSettingsHref, getDesktopChatReturnHref } from "./components/app-shell-routing";
import {
  EXTENSION_CATEGORIES,
  extensionCategories,
  extensionsInCategory,
  sortExtensionsByName,
  themeTitles,
} from "./extensions/extension-categories";
import { extensionIcon } from "./extensions/extension-contributions";
import type { ExtensionHost, ExtensionState } from "./extensions/extension-host";
import { useExtensionRuntime, useServerExtensionSync } from "./extensions/extension-host-provider";
import { ExtensionMarketplacePage } from "./extensions/extension-marketplace-page";
import { WorkspaceIconView } from "./components/workspace/workspace-icon";

const STATUS_LABELS: Record<ExtensionState["status"], string> = {
  inactive: "Disabled",
  activating: "Activating",
  active: "Active",
  deactivating: "Deactivating",
  failed: "Failed",
  invalid: "Invalid",
  incompatible: "Incompatible",
};

/** 类型 Select 中 "All types" 的值，对应没有 `category` 参数。The type Select value for "All types": no `category`. */
const ALL_CATEGORIES = "all";

function useHostSnapshot(host: ExtensionHost) {
  return React.useSyncExternalStore(host.subscribe, host.getSnapshot, host.getSnapshot);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function run(task: () => Promise<void>): void {
  void task().catch((error: unknown) => toast.error(describeError(error)));
}

function recoveryMessage(notice: ExtensionRecoveryNotice): string {
  if (notice.operation === "uninstall")
    return `The unfinished uninstall of ${notice.extensionId} was completed.`;
  return notice.outcome === "restored-previous"
    ? `${notice.extensionId} was restored to its previous version after an interrupted install.`
    : `The interrupted install of ${notice.extensionId} was completed.`;
}

function PermissionList({ manifest }: { manifest: ExtensionManifest }) {
  const permissions = manifest.permissions ?? [];
  const hosts = manifest.hostPermissions ?? [];
  const readsData = permissions.some((permission) => READ_PERMISSIONS.includes(permission));
  return (
    <div className="space-y-3 text-sm">
      {permissions.length === 0 && hosts.length === 0 ? (
        <p className="text-muted-foreground">This extension requests no permissions.</p>
      ) : null}
      {permissions.length > 0 ? (
        <ul className="space-y-1.5">
          {permissions.map((permission) => (
            <li
              key={permission}
              className={cn(
                HIGH_RISK_EXTENSION_PERMISSIONS.has(permission) &&
                  "text-amber-600 dark:text-amber-400",
              )}
            >
              <span className="font-mono">{permission}</span> —{" "}
              {PERMISSION_DESCRIPTIONS[permission]}
            </li>
          ))}
        </ul>
      ) : null}
      {hosts.length > 0 ? (
        <div>
          <p className="font-medium">Network access</p>
          <ul className="mt-1 space-y-1">
            {hosts.map((host) => {
              const parsed = parseHostPermission(host);
              return (
                <li key={host} className="font-mono">
                  {host}
                  {parsed?.host === "*" ? (
                    <span className="ml-2 font-sans">Any HTTPS address</span>
                  ) : null}
                  {parsed && isUnencryptedHostPermission(parsed) ? (
                    <span className="ml-2 font-sans text-amber-600 dark:text-amber-400">
                      Unencrypted connection
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {readsData && hosts.length > 0 ? (
        <p className="flex gap-2 text-amber-600 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          This extension can send the data it reads to the hosts listed above.
        </p>
      ) : null}
      {permissions.includes("execution") ? (
        <p className="text-muted-foreground">
          This extension can run your Agents and answer tool approvals on your behalf.
        </p>
      ) : null}
    </div>
  );
}

/**
 * 只显示图标的按钮，tooltip 显示 `label`。按钮停用时由外层 span 接收悬停与聚焦，tooltip 仍然显示。
 * An icon-only button whose tooltip shows `label`. When the button is disabled, the outer span takes hover and focus
 * so the tooltip still shows.
 */
function TooltipIconButton({
  label,
  ...props
}: { label: string } & React.ComponentProps<typeof Button>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={props.disabled ? 0 : undefined} className="inline-flex">
          <Button size="icon-sm" variant="outline" aria-label={label} {...props} />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const INSTALL_SOURCES = [
  {
    source: "directory",
    icon: FolderPlus,
    label: "Install from folder…",
    description: "A folder that contains the extension's manifest.json.",
  },
  {
    source: "archive",
    icon: FileArchive,
    label: "Install from .zip…",
    description: "A packaged extension in a .zip file.",
  },
] as const;

/** 选择安装来源：文件夹或 .zip。Chooses the install source: a folder or a .zip file. */
function InstallSourceDialog({
  open,
  onCancel,
  onSelect,
}: {
  open: boolean;
  onCancel(): void;
  onSelect(source: ExtensionInstallSource): void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onCancel())}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Install extension</DialogTitle>
          <DialogDescription>Choose where to install the extension from.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {INSTALL_SOURCES.map(({ source, icon: Icon, label, description }) => (
            <Button
              key={source}
              variant="outline"
              className="h-auto justify-start gap-3 p-3 text-left whitespace-normal"
              onClick={() => onSelect(source)}
            >
              <Icon className="size-5" />
              <span className="min-w-0">
                <span className="block font-medium">{label}</span>
                <span className="block text-xs font-normal text-muted-foreground">
                  {description}
                </span>
              </span>
            </Button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 不能安装的包：显示校验错误。可以安装的包由主进程的确认窗口批准，不在这里显示。
 * A package that cannot be installed shows its validation errors. Installable packages are approved in the main
 * process's confirmation window instead.
 */
function InstallErrorsDialog({
  preview,
  onClose,
}: {
  preview: Extract<ExtensionInstallPreview, { canceled: false }> | null;
  onClose(): void;
}) {
  const manifest = preview?.manifest ?? null;
  return (
    <Dialog open={preview !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            {manifest ? `Install ${extensionDisplayName(manifest)}` : "Install extension"}
          </DialogTitle>
          <DialogDescription>
            {manifest
              ? `Version ${manifest.version} cannot be installed.`
              : "The package could not be read."}
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-1 text-sm text-destructive">
          {preview?.errors.map((error, index) => (
            <li key={index}>
              {error.code}
              {error.path ? ` (${error.path})` : ""}: {error.message}
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UninstallDialog({
  extension,
  onCancel,
  onConfirm,
}: {
  extension: ExtensionState | null;
  onCancel(): void;
  onConfirm(deleteData: boolean): void;
}) {
  const [deleteData, setDeleteData] = React.useState(false);
  React.useEffect(() => setDeleteData(false), [extension]);
  return (
    <Dialog open={extension !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>
            Uninstall{" "}
            {extensionDisplayName(extension?.installed.manifest) ?? extension?.extensionId}?
          </DialogTitle>
          <DialogDescription>The extension is removed from Agw Desktop.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Checkbox
            id="extension-delete-data"
            checked={deleteData}
            onCheckedChange={(checked) => setDeleteData(checked === true)}
          />
          <Label htmlFor="extension-delete-data" className="cursor-pointer">
            Also delete extension data
          </Label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => onConfirm(deleteData)}>
            Uninstall
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ExtensionCard({
  host,
  extension,
  onEnable,
  onUninstall,
}: {
  host: ExtensionHost;
  extension: ExtensionState;
  onEnable(extension: ExtensionState): void;
  onUninstall(extension: ExtensionState): void;
}) {
  const { installed } = extension;
  const manifest = installed.manifest;
  const bridge = window.agwDesktop!;
  const returnTo = useSearchParams().get("returnTo");
  // 激活期间可以停用（立即完成）；停用期间等待完成。Disabling is allowed while activating; wait while deactivating.
  const busy = extension.status === "deactivating";
  const canEnable =
    installed.validation === "valid" &&
    (installed.source !== "server" || installed.serverAvailable !== false || installed.enabled);
  const themes = themeTitles(manifest);
  const categories = extensionCategories(extension);
  return (
    <section
      className="agw-extension-card min-w-0 rounded-xl border bg-card p-4 text-card-foreground"
      data-extension-id={extension.id}
    >
      <div className="agw-extension-header flex items-start gap-2">
        <div className="agw-extension-icon grid size-9 shrink-0 place-items-center rounded-lg border">
          <WorkspaceIconView icon={extensionIcon(installed)} className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="agw-extension-title text-sm font-semibold wrap-anywhere">
                {extensionDisplayName(manifest) ?? extension.extensionId}
              </h2>
              {manifest ? (
                <span className="agw-extension-version text-xs text-muted-foreground tabular-nums">
                  {manifest.version}
                </span>
              ) : null}
              <Badge
                variant={extension.status === "failed" || !canEnable ? "destructive" : "secondary"}
              >
                {STATUS_LABELS[extension.status]}
              </Badge>
              {extension.pendingUpdate ? (
                <Badge variant="outline" data-testid="extension-pending-update">
                  Update pending
                </Badge>
              ) : null}
              {installed.permissionApprovalRequired ? (
                <Badge variant="outline">Permission approval required</Badge>
              ) : null}
            </div>
            <p className="text-xs wrap-anywhere text-muted-foreground" data-testid="extension-id">
              {extension.id}
              {manifest?.author ? ` · ${manifest.author}` : ""}
            </p>
          </div>

          {categories.length > 0 ? (
            <div className="agw-extension-categories mt-1 flex flex-wrap gap-1.5">
              {categories.map((category) => (
                <Badge key={category} variant="outline">
                  {EXTENSION_CATEGORIES[category].label}
                </Badge>
              ))}
            </div>
          ) : null}

          {manifest?.description ? (
            <p className="agw-extension-description mt-2 text-sm wrap-anywhere">
              {manifest.description}
            </p>
          ) : null}
          {themes.length > 0 ? (
            <p
              className="agw-extension-themes mt-2 text-sm wrap-anywhere"
              data-testid="extension-themes"
            >
              Themes: {themes.join(", ")}
            </p>
          ) : null}
          {extension.error ? (
            <p className="agw-extension-error-message mt-2 text-sm wrap-anywhere text-destructive">
              {extension.error.code}: {extension.error.message}
            </p>
          ) : null}
          {installed.errors.length > 0 ? (
            <ul className="agw-extension-errors mt-2 space-y-0.5 text-sm wrap-anywhere text-destructive">
              {installed.errors.map((error, index) => (
                <li key={index}>
                  {error.code}
                  {error.path ? ` (${error.path})` : ""}: {error.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <Switch
          aria-label={`Enable ${extensionDisplayName(manifest) ?? extension.extensionId}`}
          checked={installed.enabled && canEnable}
          disabled={!canEnable || busy}
          onCheckedChange={(checked) => {
            if (checked) onEnable(extension);
            else run(() => host.disable(extension.id));
          }}
        />
      </div>
      <div className="agw-extension-actions mt-3 flex flex-wrap justify-end gap-2">
        <TooltipIconButton
          label="Reload"
          disabled={!canEnable || installed.serverAvailable === false}
          onClick={() => run(() => host.reload(extension.id))}
        >
          <RotateCw />
        </TooltipIconButton>
        {installed.serverAvailable !== false && manifest?.contributes?.settings ? (
          <TooltipIconButton label="Settings" asChild>
            <Link
              href={buildSettingsHref(
                `/extensions/settings/?id=${encodeURIComponent(extension.id)}`,
                getDesktopChatReturnHref(returnTo),
              )}
            >
              <Settings />
            </Link>
          </TooltipIconButton>
        ) : null}
        <TooltipIconButton
          label="Open data folder"
          onClick={() => run(() => bridge.openExtensionDataDirectory(extension.id))}
        >
          <FolderOpen />
        </TooltipIconButton>
        {installed.source !== "server" ? (
          <TooltipIconButton label="Uninstall" onClick={() => onUninstall(extension)}>
            <Trash2 />
          </TooltipIconButton>
        ) : null}
      </div>
      {manifest ? (
        <Collapsible className="agw-extension-details mt-3">
          <CollapsibleTrigger className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ChevronDown className="size-3.5" /> Details
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 space-y-3">
            <PermissionList manifest={manifest} />
            {extension.frames.length > 0 ? (
              <div className="text-sm">
                <p className="font-medium">Frames</p>
                <ul className="mt-1 space-y-1">
                  {extension.frames.map((frame) => (
                    <li key={frame.frameId} className="flex items-center gap-2">
                      <span className="font-mono">
                        {frame.kind}
                        {frame.viewId ? ` · ${frame.viewId}` : ""}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => host.openDevTools(frame.frameId)}
                      >
                        Inspect
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {extension.blockedRequests.length > 0 ? (
              <div className="text-sm">
                <p className="font-medium">Recently blocked requests</p>
                <ul className="mt-1 space-y-0.5 font-mono break-all" data-testid="blocked-requests">
                  {extension.blockedRequests.map((request, index) => (
                    <li key={index}>
                      {request.reason} · {request.resourceType} · {request.url}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </section>
  );
}

function ExtensionsPageContent({ host }: { host: ExtensionHost }) {
  const snapshot = useHostSnapshot(host);
  const serverSync = useServerExtensionSync();
  const bridge = window.agwDesktop!;
  const searchParams = useSearchParams();
  const categoryName = searchParams.get("category");
  const extensions = extensionsInCategory(sortExtensionsByName(snapshot.extensions), categoryName);
  const router = useRouter();
  const selectCategory = (category: string) =>
    router.replace(
      buildSettingsHref(
        category === ALL_CATEGORIES
          ? "/extensions/"
          : `/extensions/?category=${encodeURIComponent(category)}`,
        getDesktopChatReturnHref(searchParams.get("returnTo")),
      ),
    );
  const [uninstalling, setUninstalling] = React.useState<ExtensionState | null>(null);
  const [choosingInstallSource, setChoosingInstallSource] = React.useState(false);
  const [marketplace, setMarketplace] = React.useState(false);
  const [installing, setInstalling] = React.useState<string | null>(null);
  const [invalidPreview, setInvalidPreview] = React.useState<Extract<
    ExtensionInstallPreview,
    { canceled: false }
  > | null>(null);

  // 可以安装的包由主进程的确认窗口批准，批准之后才停用已安装的版本并提交。
  // The main process's confirmation window approves installable packages; only then is the installed version
  // deactivated and the install committed.
  const install = async (source: ExtensionInstallSource | MarketplaceSelection) => {
    setInstalling(typeof source === "string" ? source : source.id);
    try {
      const preview =
        typeof source === "string"
          ? await bridge.prepareExtensionInstall({ source })
          : await bridge.prepareMarketplaceInstall(source);
      if (preview.canceled) return;
      if (preview.errors.length > 0 || !preview.manifest) {
        setInvalidPreview(preview);
        return;
      }
      if (!(await bridge.approveExtensionInstall(preview.installId))) {
        await bridge.cancelExtensionInstall(preview.installId);
        return;
      }
      await host.prepareReplace(preview.manifest.id);
      const installed = await bridge.commitExtensionInstall(preview.installId);
      await host.afterInstall(installed.id);
      if (typeof source !== "string") {
        if (categoryName !== null) selectCategory(ALL_CATEGORIES);
        setMarketplace(false);
      }
      toast.success(`${extensionDisplayName(installed.manifest) ?? installed.id} installed.`);
    } finally {
      setInstalling(null);
    }
  };

  const installErrors = (
    <InstallErrorsDialog
      preview={invalidPreview}
      onClose={() => {
        const current = invalidPreview;
        setInvalidPreview(null);
        if (current) run(() => bridge.cancelExtensionInstall(current.installId));
      }}
    />
  );

  if (marketplace) {
    return (
      <div className="space-y-3">
        <header className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={installing !== null}
            onClick={() => setMarketplace(false)}
          >
            <ArrowLeft /> Extensions
          </Button>
          <h1 className="agw-page-title">Marketplace</h1>
        </header>
        <Tabs defaultValue="official">
          <TabsList>
            <TabsTrigger value="official" disabled={installing !== null}>
              Official catalog
            </TabsTrigger>
            <TabsTrigger value="server" disabled={installing !== null}>
              Server management
            </TabsTrigger>
          </TabsList>
          <TabsContent value="official" className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Server administrators can manage extensions on the connected Server in Server
              management.
            </p>
            <ExtensionMarketplacePage
              extensions={snapshot.extensions}
              installing={installing}
              onInstall={(selection) => run(() => install(selection))}
            />
          </TabsContent>
          <TabsContent value="server">
            <ServerExtensionsManager
              onChanged={() => serverSync?.refreshAfterChange() ?? Promise.resolve()}
            />
          </TabsContent>
        </Tabs>
        {installErrors}
      </div>
    );
  }

  return (
    <div className="agw-extensions-page @container w-full space-y-4">
      <header className="agw-extensions-header flex flex-wrap items-center justify-between gap-2">
        <h1 className="agw-page-title">Extensions</h1>
        <div className="agw-extensions-toolbar agw-toolbar flex-wrap">
          <Button
            size="sm"
            variant="outline"
            disabled={installing !== null}
            onClick={() => setMarketplace(true)}
          >
            <Store /> Marketplace
          </Button>
          {/* 未知类型时值为空字符串，显示 placeholder。An unknown type uses the empty value and shows the placeholder. */}
          <Select
            value={extensions ? (categoryName ?? ALL_CATEGORIES) : ""}
            onValueChange={selectCategory}
          >
            <SelectTrigger size="sm" aria-label="Extension type" className="min-w-36">
              <SelectValue placeholder="Type" />
            </SelectTrigger>
            <SelectContent position="popper" side="bottom" align="start" avoidCollisions={false}>
              <SelectItem value={ALL_CATEGORIES}>All types</SelectItem>
              {Object.entries(EXTENSION_CATEGORIES).map(([category, { label }]) => (
                <SelectItem key={category} value={category}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <TooltipIconButton
            label="Install extension"
            disabled={installing !== null}
            onClick={() => setChoosingInstallSource(true)}
          >
            <PackagePlus />
          </TooltipIconButton>
          <TooltipIconButton label="Rescan" onClick={() => run(() => host.rescan())}>
            <RefreshCw />
          </TooltipIconButton>
          <TooltipIconButton
            label="Open extensions folder"
            onClick={() => run(() => bridge.openExtensionsDirectory())}
          >
            <FolderOpen />
          </TooltipIconButton>
          <TooltipIconButton
            label="Save SDK types…"
            onClick={() =>
              run(async () => {
                const result = await bridge.saveExtensionSdkTypes();
                if (!result.canceled) toast.success(`SDK types saved to ${result.directory}`);
              })
            }
          >
            <SquareArrowRightExit />
          </TooltipIconButton>
        </div>
      </header>

      {snapshot.serverSyncError ? (
        <p role="alert" className="agw-extension-notice">
          Server extensions could not synchronize: {snapshot.serverSyncError}
        </p>
      ) : null}

      {snapshot.safeMode ? (
        <div role="status" className="agw-extension-notice" data-testid="safe-mode">
          <p className="font-medium">Extensions are paused (safe mode).</p>
          <p className="mt-1 text-muted-foreground">
            {snapshot.safeMode.reason === "manual"
              ? "Agw Desktop was reloaded without extensions."
              : `Agw Desktop ${snapshot.safeMode.reason === "crashed" ? "crashed" : "stopped responding"} while extensions were activating.`}
            {snapshot.safeMode.extensionIds.length > 0
              ? ` Involved: ${snapshot.safeMode.extensionIds.join(", ")}.`
              : ""}
          </p>
          <Button size="sm" className="mt-3" onClick={() => run(() => host.resume())}>
            Resume extensions
          </Button>
        </div>
      ) : null}

      {snapshot.recoveryNotices.map((notice) => (
        <p key={`${notice.extensionId}:${notice.operation}`} className="agw-extension-notice">
          {recoveryMessage(notice)}
        </p>
      ))}

      {extensions === null ? (
        <p className="agw-page-description">Unknown extension type: {categoryName}</p>
      ) : extensions.length === 0 ? (
        <p className="agw-page-description">
          {categoryName === null
            ? "No extensions are installed."
            : `No ${EXTENSION_CATEGORIES[categoryName].label.toLowerCase()} extensions are installed.`}
        </p>
      ) : (
        <div
          className="agw-extension-gallery grid grid-cols-1 gap-4 @min-[42rem]:grid-cols-2 @min-[75rem]:grid-cols-3"
          data-testid="extension-gallery"
        >
          {extensions.map((extension) => (
            <ExtensionCard
              key={extension.id}
              host={host}
              extension={extension}
              onEnable={(item) => run(async () => void (await host.enable(item.id)))}
              onUninstall={setUninstalling}
            />
          ))}
        </div>
      )}

      <InstallSourceDialog
        open={choosingInstallSource}
        onCancel={() => setChoosingInstallSource(false)}
        onSelect={(source) => {
          setChoosingInstallSource(false);
          run(() => install(source));
        }}
      />
      <UninstallDialog
        extension={uninstalling}
        onCancel={() => setUninstalling(null)}
        onConfirm={(deleteData) => {
          const extension = uninstalling!;
          setUninstalling(null);
          run(() => host.uninstall(extension.id, deleteData));
        }}
      />
      {installErrors}
    </div>
  );
}

export function DesktopExtensionsPage() {
  const runtime = useExtensionRuntime();
  if (!runtime || typeof window === "undefined" || !window.agwDesktop) {
    return <p className="agw-page-description">Extensions are available in Agw Desktop.</p>;
  }
  return <ExtensionsPageContent host={runtime.host} />;
}
