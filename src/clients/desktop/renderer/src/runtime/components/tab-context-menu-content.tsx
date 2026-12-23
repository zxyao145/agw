"use client";

import type { ReactNode } from "react";
import { ContextMenuContent } from "@agw/components";

export function TabContextMenuContent({ children }: { children: ReactNode }) {
  return (
    <ContextMenuContent
      className="animate-none!"
      onPointerUpCapture={(event) => {
        // 松开打开菜单的右键时，禁止 Radix 选中指针下的菜单项。
        // Don't let Radix select the item under the pointer when the opening right-click ends.
        if (event.button === 2) event.preventDefault();
      }}
    >
      {children}
    </ContextMenuContent>
  );
}
