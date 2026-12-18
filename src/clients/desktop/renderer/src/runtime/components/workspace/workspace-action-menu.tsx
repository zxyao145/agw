"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agw/components";
import type { WorkspaceMenuRequest } from "@agw/extension-sdk";
import { icons } from "lucide-react";

export function WorkspaceActionMenu({
  anchor,
  items,
  boundary,
  onClose,
}: WorkspaceMenuRequest & {
  boundary: HTMLElement;
  onClose(selection: string | null, restoreFocus: boolean): void;
}) {
  const point = anchor.kind === "point";
  return (
    <DropdownMenu open modal={false} onOpenChange={(open) => !open && onClose(null, false)}>
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          aria-label="Actions"
          className="agw-workspace-menu-anchor pointer-events-none fixed"
          style={{
            left: anchor.x,
            top: anchor.y,
            width: point ? 0 : anchor.width,
            height: point ? 0 : anchor.height,
          }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        portalContainer={boundary}
        collisionBoundary={boundary}
        collisionPadding={8}
        side={point ? "right" : "bottom"}
        align={point ? "start" : "end"}
        data-workspace-action-menu=""
        className="agw-workspace-menu w-max min-w-[min(8rem,var(--radix-dropdown-menu-content-available-width))] max-w-(--radix-dropdown-menu-content-available-width)"
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          onClose(null, true);
        }}
      >
        {items.map((item, index) => {
          if (item.kind === "separator")
            return <DropdownMenuSeparator key={`separator:${index}`} />;
          const Icon =
            item.icon && Object.hasOwn(icons, item.icon)
              ? icons[item.icon as keyof typeof icons]
              : null;
          return (
            <DropdownMenuItem
              key={`action:${item.id}`}
              disabled={item.disabled}
              title={item.disabledReason}
              aria-description={item.disabledReason}
              className={item.disabledReason ? "data-[disabled]:pointer-events-auto" : undefined}
              variant={item.destructive ? "destructive" : "default"}
              textValue={item.label}
              onSelect={(event) => {
                event.preventDefault();
                onClose(item.id, true);
              }}
            >
              {Icon && <Icon aria-hidden="true" />}
              <span className="min-w-0 [overflow-wrap:anywhere]">{item.label}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
