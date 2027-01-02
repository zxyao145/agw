"use client";

import { ConfigTransferPage } from "@agw/settings";

export default function DesktopConfigTransferPage() {
  return (
    <ConfigTransferPage
      completionTarget="Desktop"
      openAuthorization={async (url) => {
        const bridge = window.agwDesktop;
        if (!bridge) throw new Error("Agw Desktop bridge is unavailable.");
        await bridge.openExternal(url);
      }}
    />
  );
}
