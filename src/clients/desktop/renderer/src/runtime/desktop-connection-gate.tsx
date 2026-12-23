"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LoaderCircle } from "lucide-react";

import { AgwLogo, Button } from "@agw/components";
import { useDesktopRuntime } from "./runtime-provider";

export function DesktopConnectionGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const desktop = useDesktopRuntime();
  React.useEffect(() => {
    window.agwDesktop?.markStartup("connection-ui");
  }, []);

  // Settings 与 Extensions 在 Server 不可用时也能使用。Settings and Extensions work while the Server is unavailable.
  if (
    desktop.status === "ready" ||
    desktop.status === "authentication-required" ||
    pathname.startsWith("/settings") ||
    pathname.startsWith("/extensions")
  ) {
    return children;
  }

  if (desktop.status === "loading") {
    return (
      <div className="agw-connection-loading grid min-h-screen place-items-center bg-background text-foreground">
        <div className="flex flex-col items-center gap-3">
          <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
            <LoaderCircle aria-hidden="true" className="size-5 animate-spin" />
            <span>Connecting to Agw Server…</span>
          </div>
          <Button asChild variant="outline">
            <Link href="/settings/">Open settings</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (desktop.status === "setup-required") {
    return <div className="min-h-screen bg-background" />;
  }

  const message =
    desktop.status === "incompatible"
      ? "This Desktop requires Server API major version 1."
      : desktop.error || "Agw Server is unavailable.";

  return (
    <div className="agw-connection-error grid min-h-screen place-items-center bg-background p-4 text-foreground">
      <div className="agw-connection-panel w-full max-w-md rounded-xl border bg-card p-4 text-card-foreground">
        <AgwLogo
          className="mb-4"
          markClassName="size-10"
          labelClassName="text-base font-semibold tracking-tight"
        />
        <p className="agw-section-label">Server connection</p>
        <h1 className="agw-page-title mt-1">Agw Desktop needs attention</h1>
        <p className="agw-page-description mt-1">{message}</p>
        <div className="agw-connection-actions mt-4 flex flex-wrap gap-2">
          <Button onClick={() => void desktop.refresh()}>Try again</Button>
          <Button asChild variant="outline">
            <Link href="/settings/">Open settings</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
