import semver from "semver";

import type { ServerExtensionStatus } from "../services/server-extensions";
import type {
  MarketplaceAction,
  MarketplaceEntry,
  MarketplaceInstallation,
} from "../services/server-marketplace";

export const SERVER_TARGET = 1;
export const DESKTOP_TARGET = 2;

export function marketplaceTargets(targets: number): string {
  return [
    (targets & SERVER_TARGET) !== 0 ? "Server" : null,
    (targets & DESKTOP_TARGET) !== 0 ? "Desktop" : null,
  ]
    .filter((target): target is string => target !== null)
    .join(" + ");
}

export function filterMarketplaceEntries(
  entries: readonly MarketplaceEntry[],
  query: string,
  type: string,
  target: string,
): MarketplaceEntry[] {
  const search = query.trim().toLowerCase();
  return entries.filter(
    (entry) =>
      (!search ||
        [entry.displayName, entry.slug, entry.author, entry.description, entry.id].some((value) =>
          value.toLowerCase().includes(search),
        )) &&
      (type === "all" || entry.types.includes(type)) &&
      (target === "all" || entry.targets === Number(target)),
  );
}

export function isManagedInstallation(installation: MarketplaceInstallation | undefined): boolean {
  return (
    installation !== undefined &&
    !["retained", "uninstalled", "purgeFailed"].includes(installation.state)
  );
}

export function isPendingInstallation(installation: MarketplaceInstallation | undefined): boolean {
  return (
    !!installation &&
    ["installing", "upgrading", "uninstalling", "purging"].includes(installation.state)
  );
}

export function marketplaceAction(
  version: string,
  installation: MarketplaceInstallation | undefined,
  status: ServerExtensionStatus | undefined,
  indexUrl: string,
): MarketplaceAction | null {
  const managed = isManagedInstallation(installation);
  const retained = installation?.state === "retained" || installation?.state === "purgeFailed";
  if (installation?.state === "purgeFailed" || isPendingInstallation(installation)) return null;
  if (status && !managed && !retained) {
    return status.currentVersion && version === status.currentVersion ? "adopt" : null;
  }
  if (installation && (managed || retained) && installation.source !== indexUrl) {
    return version === installation.version ? "switchSource" : null;
  }
  if (!managed || !installation) return status?.currentVersion ? null : "install";
  if (
    (installation.state === "failed" || !status?.currentVersion) &&
    version === installation.version
  ) {
    return "upgrade";
  }
  if (
    semver.valid(version) &&
    semver.valid(installation.version) &&
    semver.gt(version, installation.version)
  ) {
    return "upgrade";
  }
  return null;
}

export function requiresCurrentVersion(
  installation: MarketplaceInstallation | undefined,
  status: ServerExtensionStatus | undefined,
  indexUrl: string,
): boolean {
  return (
    (!!status && !isManagedInstallation(installation)) ||
    (!!installation &&
      (isManagedInstallation(installation) || installation.state === "retained") &&
      installation.source !== indexUrl)
  );
}
