export type DesktopUpdateStatus = "available" | "up-to-date" | "ahead";

export type DesktopUpdateCheckResult = {
  status: DesktopUpdateStatus;
  currentVersion: string;
  latestVersion: string;
  publishedAt: string;
  releaseUrl: string;
  asset: { name: string; url: string; size: number; digest: string } | null;
};

export type DesktopUpdateProgress =
  | { phase: "downloading"; percent: number }
  | { phase: "installing" | "restarting" };
