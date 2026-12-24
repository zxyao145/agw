"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Settings2 } from "lucide-react";

import { AgwLogo, Button } from "@agw/components";
import { useDesktopRuntime } from "./runtime-provider";
import { SERVER_WAIT_SECONDS } from "./server-connection";

function ConnectionTimer({ startedAt }: { startedAt: number }) {
  const [seconds, setSeconds] = React.useState(0);
  React.useEffect(() => {
    const update = () => setSeconds(Math.floor((performance.now() - startedAt) / 1_000));
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [startedAt]);

  return (
    <span role="timer" className="text-muted-foreground tabular-nums">
      {Math.min(seconds, SERVER_WAIT_SECONDS)}s / {SERVER_WAIT_SECONDS}s
    </span>
  );
}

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
      <div className="agw-connection-loading relative grid h-dvh place-items-center overflow-hidden bg-background text-foreground">
        <div className="absolute inset-x-0 top-0 h-10 [-webkit-app-region:drag]" />
        <div aria-hidden="true" className="absolute grid size-[64vmin] place-items-center">
          <div className="absolute size-full rounded-full border border-border/40" />
          <div className="absolute size-2/3 rounded-full border border-border/70 motion-safe:animate-[spin_24s_linear_infinite]">
            <span className="absolute top-1/2 -left-1 size-2 rounded-full bg-muted-foreground/50" />
            <span className="absolute top-1/2 -right-1 size-2 rounded-full bg-muted-foreground/50" />
          </div>
          <div className="absolute size-1/3 rounded-full bg-muted/60 motion-safe:animate-pulse" />
        </div>
        <AgwLogo
          className="relative flex-col"
          markClassName="size-16 rounded-2xl"
          labelClassName="text-xl font-semibold tracking-tight"
        />
        <div className="absolute bottom-[5vh] flex flex-col items-center gap-2">
          <div className="flex items-center gap-2 rounded-full bg-muted px-3 py-1.5 text-sm">
            <span className="size-1.5 rounded-full bg-foreground motion-safe:animate-pulse" />
            <span role="status">Connecting to Agw Server…</span>
            {desktop.connectionStartedAt !== null && (
              <ConnectionTimer startedAt={desktop.connectionStartedAt} />
            )}
          </div>
          <Button asChild variant="ghost" size="sm" className="text-muted-foreground">
            <Link href="/settings/">
              <Settings2 aria-hidden="true" className="size-4" />
              Open settings
            </Link>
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
        <p role="alert" className="agw-page-description mt-1 wrap-anywhere">
          {message}
        </p>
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
