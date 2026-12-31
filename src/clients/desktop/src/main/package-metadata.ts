import { execFileSync } from "node:child_process";

import type { PackageFlavor } from "../shared/contracts";
import { compareDesktopVersions, isSupportedDesktopVersion } from "./update/github-release-updater";

export type DesktopPackageMetadata = {
  packageFlavor: PackageFlavor;
  appVersion: string;
};

export function readDevelopmentPackageMetadata(
  applicationPath: string,
  packageFlavor: PackageFlavor,
  packageVersion?: string,
): DesktopPackageMetadata {
  const tag = execFileSync("git", ["describe", "--tags", "--match", "v[0-9]*", "--abbrev=0"], {
    cwd: applicationPath,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  const metadata = parseDesktopPackageMetadata({ packageFlavor, appVersion: tag.slice(1) });
  // 新版内置扩展可能要求尚未发布的 Desktop 版本。Bundled extensions may target the next release before it is tagged.
  if (packageVersion && compareDesktopVersions(packageVersion, metadata.appVersion) > 0)
    return { packageFlavor, appVersion: packageVersion };
  return metadata;
}

export function parseDesktopPackageMetadata(value: unknown): DesktopPackageMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid Desktop package metadata.");
  }

  const metadata = value as Record<string, unknown>;
  if (
    (metadata.packageFlavor !== "full" && metadata.packageFlavor !== "client") ||
    typeof metadata.appVersion !== "string" ||
    !isSupportedDesktopVersion(metadata.appVersion)
  ) {
    throw new Error("Invalid Desktop package metadata.");
  }

  return {
    packageFlavor: metadata.packageFlavor,
    appVersion: metadata.appVersion,
  };
}
