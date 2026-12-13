import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import type { RpcEndpoint } from "@agw/extension-sdk";
import type {
  EncodeTextOptions,
  ExtensionEvent,
  ExtensionFileSystemRequest,
  ExtensionGrants,
  ExtensionWatchRequest,
  ServerExtensionCatalogRelease,
  ServerExtensionOrigin,
} from "../shared/contracts";
import type { ExtensionSource } from "../shared/contracts";
import type { HostPermission } from "../shared/extension-host-permissions";
import {
  declaredGrants,
  readExtensionDirectory,
  scanExtensionDirectory,
  type SourcedCatalogEntry,
} from "../main/extensions/extension-catalog";
import { ExtensionAccessGrants } from "../main/extensions/extension-access-grants";
import { ExtensionEgressProxy } from "../main/extensions/extension-egress-proxy";
import {
  ExtensionFileSystem,
  type FileAccessContext,
} from "../main/extensions/extension-file-system";
import { ExtensionFileWatcher } from "../main/extensions/extension-file-watcher";
import { ExtensionInstaller } from "../main/extensions/extension-installer";
import { packageDigest } from "../main/extensions/extension-package-digest";
import { encodeText, decodeText, listTextEncodings } from "../main/extensions/text-codec";
import { ReplacedFileRegistry } from "../main/extensions/replaced-file-registry";
import { ServerExtensionPackageStore } from "../main/extensions/server-extension-package-store";
import type { ResourceOwner } from "../main/extensions/extension-resource-tracker";

export type { FileAccessContext } from "../main/extensions/extension-file-system";

const MAX_EXTENSION_NATIVE_EVENTS_PER_SECOND = 128;
const MAX_NATIVE_EVENTS_PER_SECOND = 1_024;
const MAX_ACTIVE_EXTENSION_SCANS = 4;
const EXTENSION_SCAN_TTL_MS = 5 * 60 * 1_000;

type InitializeArgs = {
  userDataDirectory: string;
  appVersion: string;
  bundledExtensionsDirectory: string;
};

type InstallApproval = {
  digest: string;
  version: string;
  grants: ExtensionGrants;
};

type ProxyArgs = { extensionId: string; permissions: readonly HostPermission[] };

type FileSystemArgs = { context: FileAccessContext; request: ExtensionFileSystemRequest };
type WatchArgs = {
  context: FileAccessContext;
  owner: ResourceOwner;
  request: ExtensionWatchRequest;
};

type ExtensionScan = {
  entries: SourcedCatalogEntry[] | null;
  readIndices: Set<number>;
  startedAt: number;
};

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

export class ExtensionNativeServices {
  private readonly grants = new ExtensionAccessGrants();
  private readonly replacedFiles = new ReplacedFileRegistry();
  private readonly files = new ExtensionFileSystem(this.grants, this.replacedFiles);
  private readonly watchers: ExtensionFileWatcher;
  private readonly proxies = new Map<string, ExtensionEgressProxy>();
  private readonly proxyPermissions = new Map<string, readonly HostPermission[]>();
  private readonly eventWindows = new Map<string, { startedAt: number; count: number }>();
  private readonly scans = new Map<string, ExtensionScan>();
  private nativeEventWindow = { startedAt: 0, count: 0 };
  private installer: ExtensionInstaller | null = null;
  private serverPackages: ServerExtensionPackageStore | null = null;
  private appVersion: string | null = null;
  private userDataDirectory: string | null = null;
  private bundledExtensionsDirectory: string | null = null;
  private readonly onFileEvent?: (event: Extract<ExtensionEvent, { type: "file-change" }>) => void;

  public constructor(
    private readonly native: RpcEndpoint,
    onFileEvent?: (event: Extract<ExtensionEvent, { type: "file-change" }>) => void,
  ) {
    this.onFileEvent = onFileEvent;
    this.watchers = new ExtensionFileWatcher(
      (event) => this.emitFileEvent(event),
      this.replacedFiles,
    );
  }

  public async request(method: string, args: unknown, signal: AbortSignal): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(args as InitializeArgs);
      case "scanExtensionDirectory": {
        const value = args as { directory: string; appVersion?: string; source: ExtensionSource };
        return scanExtensionDirectory(
          value.directory,
          value.appVersion ?? this.requireAppVersion(),
          value.source,
        );
      }
      case "beginExtensionScan":
        return this.beginExtensionScan(args, signal);
      case "readExtensionScanEntry": {
        const value = args as { scanId: string; index: number };
        return this.readExtensionScanEntry(value.scanId, value.index);
      }
      case "releaseExtensionScan": {
        const value = args as { scanId: string };
        this.releaseExtensionScan(value.scanId);
        return null;
      }
      case "readExtensionDirectory": {
        const value = args as {
          directory: string;
          appVersion?: string;
          expectedId?: string | null;
          options?: { serverProjection?: boolean };
        };
        return readExtensionDirectory(
          value.directory,
          value.appVersion ?? this.requireAppVersion(),
          value.expectedId,
          value.options,
        );
      }
      case "scanBundledExtensions":
        return scanExtensionDirectory(
          this.requireBundledExtensionsDirectory(),
          this.requireAppVersion(),
          "bundled",
        );
      case "scanUserExtensions":
        return scanExtensionDirectory(
          join(this.requireUserDataDirectory(), "extensions", "packages"),
          this.requireAppVersion(),
          "user",
        );
      case "packageDigest": {
        const value = args as { directory: string };
        return packageDigest(value.directory);
      }
      case "prepareFromDirectory": {
        const value = args as { source: string };
        return this.requireInstaller().prepareFromDirectory(value.source);
      }
      case "prepareFromArchive": {
        const value = args as { file: string };
        return this.requireInstaller().prepareFromArchive(value.file);
      }
      case "inspect": {
        const value = args as { installId: string };
        return this.requireInstaller().inspect(value.installId);
      }
      case "commit": {
        const value = args as { installId: string; approval: InstallApproval };
        return this.requireInstaller().commit(value.installId, async (directory, staged) => {
          const manifest = staged.manifest;
          if (!manifest) throw new Error("An install with errors cannot be committed.");
          const grants = declaredGrants(manifest);
          if (
            manifest.version !== value.approval.version ||
            !sameMembers(grants.permissions, value.approval.grants.permissions) ||
            !sameMembers(grants.hostPermissions, value.approval.grants.hostPermissions) ||
            (await packageDigest(directory)) !== value.approval.digest
          ) {
            throw new Error("The extension package changed after it was approved.");
          }
        });
      }
      case "cancel": {
        const value = args as { installId: string };
        return this.requireInstaller().cancel(value.installId);
      }
      case "uninstall": {
        const value = args as { extensionId: string; deleteData: boolean };
        return this.requireInstaller().uninstall(value.extensionId, value.deleteData);
      }
      case "removeBundled": {
        const value = args as { extensionId: string; deleteData: boolean };
        return this.requireInstaller().removeBundled(value.extensionId, value.deleteData);
      }
      case "recover":
        return this.requireInstaller().recover();
      case "initializeServerPackages":
        return this.requireServerPackages().initialize();
      case "hasServerPackage": {
        const value = args as {
          origin: ServerExtensionOrigin;
          extensionId: string;
          releaseHash: string;
        };
        return this.requireServerPackages().has(value.origin, value.extensionId, value.releaseHash);
      }
      case "loadServerPackage": {
        const value = args as {
          origin: ServerExtensionOrigin;
          release: ServerExtensionCatalogRelease;
        };
        return this.requireServerPackages().load(
          value.origin,
          value.release.id,
          value.release.releaseHash,
        );
      }
      case "cacheServerPackage": {
        const value = args as {
          origin: ServerExtensionOrigin;
          release: ServerExtensionCatalogRelease;
          archive: Uint8Array;
        };
        return this.requireServerPackages().cache(value.origin, value.release, value.archive);
      }
      case "pruneServerPackages": {
        const value = args as { retainedReleaseHashes: string[] };
        return this.requireServerPackages().prune(new Set(value.retainedReleaseHashes));
      }
      case "extensionFileSystem": {
        const value = args as FileSystemArgs;
        return this.files.execute(value.context, value.request);
      }
      case "extensionWatch": {
        const value = args as WatchArgs;
        let generation: symbol | undefined;
        await this.files.withReadAccess(value.context, value.request.uri, async (path) => {
          generation = await this.watchers.add(
            value.owner,
            value.request.watchId,
            path,
            value.request.recursive,
          );
        });
        if (signal.aborted) {
          if (generation) {
            this.watchers.remove(value.owner.extensionId, value.request.watchId, generation);
          }
          signal.throwIfAborted();
        }
        return null;
      }
      case "extensionUnwatch": {
        const value = args as { extensionId: string; watchId: string };
        this.watchers.remove(value.extensionId, value.watchId);
        return null;
      }
      case "extensionGrantRead": {
        const value = args as { extensionId: string; path: string };
        await this.grants.grantRead(value.extensionId, value.path);
        return null;
      }
      case "extensionGrantWrite": {
        const value = args as { extensionId: string; path: string };
        await this.grants.grantWrite(value.extensionId, value.path);
        return null;
      }
      case "extensionRevealPath": {
        const value = args as { context: FileAccessContext; uri: string };
        return this.files.withReadAccess(value.context, value.uri, (path) =>
          this.native.request("extensionRevealPath", { path }, { signal }),
        );
      }
      case "extensionReleasePage": {
        const value = args as { frameId: string; pageId: string };
        this.watchers.releasePage(value.frameId, value.pageId);
        return null;
      }
      case "extensionReleaseFrame": {
        const value = args as { extensionId: string; frameId: string };
        this.watchers.releaseFrame(value.extensionId, value.frameId);
        return null;
      }
      case "extensionReleaseExtension": {
        const value = args as { extensionId: string };
        this.watchers.releaseExtension(value.extensionId);
        this.grants.release(value.extensionId);
        this.eventWindows.delete(value.extensionId);
        await this.closeProxy(value.extensionId);
        return null;
      }
      case "extensionReleaseAll":
        this.watchers.releaseAll();
        this.grants.releaseAll();
        this.eventWindows.clear();
        await this.closeAllProxies();
        return null;
      case "extensionFrameResources": {
        const value = args as { frameId: string; pageId?: string };
        const owner = (item: ResourceOwner) =>
          item.frameId === value.frameId &&
          (value.pageId === undefined || item.pageId === value.pageId);
        return { watchers: this.watchers.count(owner) };
      }
      case "extensionProxyStart":
        return this.startProxy(args as ProxyArgs);
      case "extensionProxyPermissions": {
        const value = args as ProxyArgs;
        this.proxyPermissions.set(value.extensionId, value.permissions);
        return null;
      }
      case "extensionProxyClose": {
        const value = args as { extensionId: string };
        await this.closeProxy(value.extensionId);
        return null;
      }
      case "decodeText": {
        const value = args as { bytes: Uint8Array; encoding?: string };
        return decodeText(value.bytes, value.encoding);
      }
      case "encodeText": {
        const value = args as { text: string; options: EncodeTextOptions };
        return encodeText(value.text, value.options);
      }
      case "listTextEncodings":
        return listTextEncodings();
      default:
        throw new Error(`Unknown extension native method: ${method}`);
    }
  }

  private initialize(args: InitializeArgs): void {
    if (this.appVersion !== null)
      throw new Error("Extension native services are already initialized.");
    this.appVersion = args.appVersion;
    this.userDataDirectory = args.userDataDirectory;
    this.bundledExtensionsDirectory = args.bundledExtensionsDirectory;
    const extensionsDirectory = join(args.userDataDirectory, "extensions");
    const packagesDirectory = join(extensionsDirectory, "packages");
    const dataDirectory = join(extensionsDirectory, "data");
    this.installer = new ExtensionInstaller(
      { packagesDirectory, dataDirectory, appVersion: args.appVersion },
      {
        settings: {
          applyInstalledExtension: async (extensionId, declared) => {
            await this.native.request("extensionInstallerSetting", {
              method: "applyInstalledExtension",
              args: { extensionId, declared },
            });
          },
          removeExtension: async (extensionId) => {
            await this.native.request("extensionInstallerSetting", {
              method: "removeExtension",
              args: { extensionId },
            });
          },
          removeBundledExtension: async (extensionId) => {
            await this.native.request("extensionInstallerSetting", {
              method: "removeBundledExtension",
              args: { extensionId },
            });
          },
        },
        clearSessionData: async (extensionId) => {
          await this.native.request("clearExtensionSessionData", { extensionId });
        },
        finishDataRemoval: async (extensionId) => {
          await this.native.request("finishExtensionDataRemoval", { extensionId });
        },
        log: (message) => {
          void this.native.request("extensionServiceLog", { message });
        },
      },
    );
    this.serverPackages = new ServerExtensionPackageStore(
      join(extensionsDirectory, "server-packages"),
      args.appVersion,
    );
  }

  private async beginExtensionScan(
    args: unknown,
    signal: AbortSignal,
  ): Promise<{ scanId: string; count: number }> {
    const value = args as { directory: string; appVersion: string; source: ExtensionSource };
    this.pruneScans();
    if (this.scans.size >= MAX_ACTIVE_EXTENSION_SCANS) {
      throw new Error("Too many extension catalog scans are active.");
    }
    const scanId = randomUUID();
    const scan: ExtensionScan = {
      entries: null,
      readIndices: new Set(),
      startedAt: performance.now(),
    };
    this.scans.set(scanId, scan);
    try {
      const entries = await scanExtensionDirectory(value.directory, value.appVersion, value.source);
      signal.throwIfAborted();
      if (entries.length === 0) {
        this.scans.delete(scanId);
      } else {
        scan.entries = entries;
      }
      return { scanId, count: entries.length };
    } catch (error) {
      this.scans.delete(scanId);
      throw error;
    }
  }

  private readExtensionScanEntry(scanId: string, index: number): SourcedCatalogEntry | null {
    this.pruneScans();
    const scan = this.scans.get(scanId);
    if (!scan?.entries) throw new Error("The extension catalog scan is not available.");
    if (!Number.isSafeInteger(index) || index < 0 || index >= scan.entries.length) return null;
    const entry = scan.entries[index];
    scan.readIndices.add(index);
    if (scan.readIndices.size === scan.entries.length) this.scans.delete(scanId);
    return entry;
  }

  private releaseExtensionScan(scanId: string): void {
    this.scans.delete(scanId);
  }

  private pruneScans(): void {
    const now = performance.now();
    for (const [scanId, scan] of this.scans) {
      if (now - scan.startedAt >= EXTENSION_SCAN_TTL_MS) this.scans.delete(scanId);
    }
  }

  private requireInstaller(): ExtensionInstaller {
    if (!this.installer) throw new Error("Extension native services are not initialized.");
    return this.installer;
  }

  private requireServerPackages(): ServerExtensionPackageStore {
    if (!this.serverPackages) throw new Error("Extension native services are not initialized.");
    return this.serverPackages;
  }

  private requireAppVersion(): string {
    if (!this.appVersion) throw new Error("Extension native services are not initialized.");
    return this.appVersion;
  }

  private requireUserDataDirectory(): string {
    if (!this.userDataDirectory) throw new Error("Extension native services are not initialized.");
    return this.userDataDirectory;
  }

  private requireBundledExtensionsDirectory(): string {
    if (!this.bundledExtensionsDirectory) {
      throw new Error("Extension native services are not initialized.");
    }
    return this.bundledExtensionsDirectory;
  }

  private emitFileEvent(event: Extract<ExtensionEvent, { type: "file-change" }>): void {
    if (!this.allowNativeEvent(event.extensionId)) return;
    if (this.onFileEvent) {
      this.onFileEvent(event);
      return;
    }
    void this.native.request("extensionFileEvent", event);
  }

  private allowNativeEvent(extensionId: string): boolean {
    const now = performance.now();
    for (const [id, window] of this.eventWindows) {
      if (now - window.startedAt >= 1_000) this.eventWindows.delete(id);
    }
    let current = this.eventWindows.get(extensionId);
    if (!current || now - current.startedAt >= 1_000) {
      current = { startedAt: now, count: 0 };
      this.eventWindows.set(extensionId, current);
    }
    if (now - this.nativeEventWindow.startedAt >= 1_000) {
      this.nativeEventWindow = { startedAt: now, count: 0 };
    }
    if (
      current.count >= MAX_EXTENSION_NATIVE_EVENTS_PER_SECOND ||
      this.nativeEventWindow.count >= MAX_NATIVE_EVENTS_PER_SECOND
    ) {
      return false;
    }
    current.count += 1;
    this.nativeEventWindow.count += 1;
    return true;
  }

  private async startProxy(args: ProxyArgs): Promise<number> {
    await this.closeProxy(args.extensionId);
    this.proxyPermissions.set(args.extensionId, args.permissions);
    const proxy = new ExtensionEgressProxy({
      getPermissions: () => this.proxyPermissions.get(args.extensionId) ?? [],
      resolveUpstream: (url) => this.native.request<string>("resolveExtensionProxy", { url }),
      onBlocked: (event) => {
        if (!this.allowNativeEvent(args.extensionId)) return;
        void this.native.request("extensionNetworkEvent", {
          extensionId: args.extensionId,
          ...event,
        });
      },
    });
    this.proxies.set(args.extensionId, proxy);
    return proxy.start();
  }

  private async closeProxy(extensionId: string): Promise<void> {
    const proxy = this.proxies.get(extensionId);
    this.proxies.delete(extensionId);
    this.proxyPermissions.delete(extensionId);
    await proxy?.close();
  }

  private async closeAllProxies(): Promise<void> {
    const proxies = [...this.proxies.entries()];
    this.proxies.clear();
    this.proxyPermissions.clear();
    await Promise.all(proxies.map(([, proxy]) => proxy.close()));
  }
}
