"use client";

import * as React from "react";
import { LoaderCircle, MessagesSquare } from "lucide-react";
import {
  getExecutionSessionKey,
  isActiveExecutionStatus,
  type ConversationActivity,
  type ExecutionSessionKey,
} from "@agw/chat-runtime";
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agw/components";
import type { ServerProfile } from "@desktop/shared/contracts";
import { STATUS_LABEL, StatusDot } from "./execution-status-dot";

type ConversationMenuProps = {
  conversations: readonly ConversationActivity[];
  profiles: readonly Pick<ServerProfile, "id" | "name">[];
  serverId: string;
  onOpen(key: ExecutionSessionKey): void;
};

export function BackgroundConversations({
  className,
  activeCount,
  ...props
}: ConversationMenuProps & { className?: string; activeCount: number }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn("agw-task-button", className)}
          title="Background conversations"
        >
          {activeCount > 0 ? (
            <LoaderCircle className="animate-spin text-(--agw-status-running)" />
          ) : (
            <MessagesSquare />
          )}
          <span className="agw-task-label">Conversations</span>
          {activeCount > 0 ? (
            <span className="agw-task-count text-xs font-medium tabular-nums">{activeCount}</span>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="agw-task-menu w-96 max-w-[calc(100vw-1rem)]">
        <ConversationRows {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ConversationRows({ conversations, profiles, serverId, onOpen }: ConversationMenuProps) {
  const names = new Map(profiles.map(({ id, name }) => [id, name]));
  const active = new Map<string, ConversationActivity[]>();
  const unread: ConversationActivity[] = [];
  for (const conversation of conversations) {
    if (!isActiveExecutionStatus(conversation.status)) {
      unread.push(conversation);
      continue;
    }
    const id = conversation.key.serverId;
    const group = active.get(id) ?? [];
    group.push(conversation);
    active.set(id, group);
  }

  const row = ({ key, status, title, projectName }: ConversationActivity) => {
    const label = title?.trim() || `Untitled · ${key.conversationId.slice(-8)}`;
    const project = projectName || key.projectId;
    const subtitle = isActiveExecutionStatus(status)
      ? project
      : `${names.get(key.serverId) ?? key.serverId} · ${project}`;
    return (
      <DropdownMenuItem
        key={getExecutionSessionKey(key)}
        onSelect={() => onOpen(key)}
        textValue={label}
        className="cursor-pointer"
      >
        <StatusDot status={status} />
        <span className="min-w-0 flex-1">
          <span className="block truncate" title={label}>
            {label}
          </span>
          <span className="block truncate text-xs text-muted-foreground" title={subtitle}>
            {subtitle}
          </span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{STATUS_LABEL[status]}</span>
      </DropdownMenuItem>
    );
  };
  const servers = [...active.keys()].sort(
    (a, b) => Number(b === serverId) - Number(a === serverId),
  );
  return (
    <>
      <DropdownMenuLabel>Background conversations</DropdownMenuLabel>
      {servers.map((id) => (
        <React.Fragment key={id}>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="flex items-center gap-2 text-xs">
            <span className="truncate">{names.get(id) ?? id}</span>
            {id === serverId && <span className="font-normal text-muted-foreground">Current</span>}
          </DropdownMenuLabel>
          {active.get(id)?.map(row)}
        </React.Fragment>
      ))}
      {unread.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs">Unread</DropdownMenuLabel>
          {unread.map(row)}
        </>
      )}
      {conversations.length === 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled>No background conversations</DropdownMenuItem>
        </>
      )}
    </>
  );
}
