"use client";

import * as React from "react";
import type { ChatSettingsDraft } from "@agw/chat";
import { getApiErrorMessage, getApiRuntime } from "@agw/api";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  Switch,
  formatFriendlyLocalDateTime2,
} from "@agw/components";
import { useQuery } from "@agw/components/query";
import {
  archiveProviderSession,
  getProviderSessions,
  groupProviderSessions,
  type ConversationSummary,
  type ProviderSessionRecord,
} from "@agw/projects";
import { Archive, ChevronRight, Info, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { sameConversationRuntime } from "./use-conversation-sidebar-query";

export function DesktopConversationSettings({
  serverId,
  projectId,
  conversationId,
  currentConversation,
  running,
  getDraft,
  onSave,
}: {
  serverId: string;
  projectId: string;
  conversationId: string | null;
  currentConversation: ConversationSummary | null;
  running: boolean;
  getDraft: (projectId: string | null) => ChatSettingsDraft;
  onSave: (draft: ChatSettingsDraft) => boolean;
}) {
  const [draft, setDraft] = React.useState<ChatSettingsDraft | null>(null);
  const resultOnlyId = React.useId();
  const changeVariable = (index: number, field: "key" | "value", value: string) => {
    setDraft(
      (current) =>
        current && {
          ...current,
          envVars: current.envVars.map((entry, position) =>
            position === index ? { ...entry, [field]: value } : entry,
          ),
        },
    );
  };
  const info = [
    ["ID", conversationId],
    ["Messages", currentConversation?.messageCount],
    [
      "Created",
      currentConversation && formatFriendlyLocalDateTime2(currentConversation.createTime),
    ],
    [
      "Updated",
      currentConversation?.updateTime &&
        formatFriendlyLocalDateTime2(currentConversation.updateTime),
    ],
  ];

  return (
    <Dialog
      open={draft !== null}
      onOpenChange={(open) => setDraft(open ? getDraft(projectId || null) : null)}
    >
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="cursor-pointer"
          aria-label="Open chat settings"
          disabled={!projectId}
        >
          <Info />
        </Button>
      </DialogTrigger>
      <DialogContent
        size="lg"
        aria-describedby={undefined}
        className="agw-conversation-settings flex max-h-[90vh] flex-col gap-3 overflow-hidden p-4 [&>[data-slot=dialog-close]]:cursor-pointer"
      >
        <DialogHeader>
          <DialogTitle>Conversation Settings</DialogTitle>
        </DialogHeader>
        {draft && (
          <div className="agw-scrollbar grid min-h-0 gap-4 overflow-y-auto pr-1">
            <section className="grid gap-2">
              <Label>Conversation Information</Label>
              {conversationId === null ? (
                <p className="text-sm text-muted-foreground">No active conversation.</p>
              ) : (
                <dl className="divide-y rounded-md border text-xs tabular-nums">
                  {info.map(([label, value]) => (
                    <div key={label} className="flex justify-between gap-3 p-2">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="break-all text-right">{value ?? "—"}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
            {projectId && conversationId && (
              <ProviderSessions
                key={conversationId}
                serverId={serverId}
                projectId={projectId}
                conversationId={conversationId}
                running={running}
              />
            )}
            <div className="flex items-start justify-between gap-2 rounded-md bg-muted/50 p-3">
              <div className="space-y-1">
                <Label htmlFor={resultOnlyId} className="cursor-pointer">
                  Only Stream Turn Result
                </Label>
                <p className="text-xs text-muted-foreground">
                  Stream only the result message and decline questions and tool approvals. Applies
                  to external Agents and to system Agents with Generate Turn Summary enabled.
                </p>
              </div>
              <Switch
                id={resultOnlyId}
                className="cursor-pointer"
                checked={draft.resultOnly}
                onCheckedChange={(resultOnly) => setDraft({ ...draft, resultOnly })}
              />
            </div>
            <section className="grid gap-2">
              <div className="flex items-center justify-between">
                <Label>Environment Variables</Label>
                <Button
                  variant="ghost"
                  size="sm"
                  className="cursor-pointer"
                  onClick={() =>
                    setDraft({ ...draft, envVars: [...draft.envVars, { key: "", value: "" }] })
                  }
                >
                  <Plus /> Add
                </Button>
              </div>
              {draft.envVars.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No environment variables configured.
                </p>
              )}
              {draft.envVars.map((entry, index) => (
                <div
                  key={index}
                  className="grid grid-cols-[minmax(0,5fr)_minmax(0,6fr)_auto] gap-2"
                >
                  <Input
                    value={entry.key}
                    onChange={(event) => changeVariable(index, "key", event.target.value)}
                    aria-label={`Variable ${index + 1} key`}
                    placeholder="KEY"
                    className="h-8"
                  />
                  <Input
                    value={entry.value}
                    onChange={(event) => changeVariable(index, "value", event.target.value)}
                    aria-label={`Variable ${index + 1} value`}
                    placeholder="value"
                    className="h-8"
                  />
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="cursor-pointer"
                    aria-label={`Remove variable ${index + 1}`}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        envVars: draft.envVars.filter((_, position) => position !== index),
                      })
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
            </section>
          </div>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" className="cursor-pointer">
              Close
            </Button>
          </DialogClose>
          <Button
            className="cursor-pointer"
            onClick={() => {
              if (!draft) return;
              const envVars = draft.envVars
                .map(({ key, value }) => ({ key: key.trim(), value }))
                .filter(({ key, value }) => key.length > 0 || value.trim().length > 0);
              if (onSave({ ...draft, envVars })) setDraft(null);
            }}
          >
            Save Settings
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProviderSessions({
  serverId,
  projectId,
  conversationId,
  running,
}: {
  serverId: string;
  projectId: string;
  conversationId: string;
  running: boolean;
}) {
  const [runtime] = React.useState(getApiRuntime);
  const target = { projectId, conversationId };
  const sessions = useQuery({
    queryKey: ["provider-sessions", serverId, projectId, conversationId],
    queryFn: ({ signal }) => getProviderSessions(target, signal),
    staleTime: 0,
    refetchOnMount: "always",
  });
  const { refetch } = sessions;
  const [archiving, setArchiving] = React.useState<string | null>(null);
  const wasRunning = React.useRef(running);
  React.useEffect(() => {
    if (wasRunning.current && !running) void refetch();
    wasRunning.current = running;
  }, [running, refetch]);
  const groups = sessions.data ? groupProviderSessions(sessions.data) : [];

  const archive = async (record: ProviderSessionRecord) => {
    if (running || archiving || !sameConversationRuntime(runtime)) return;
    setArchiving(record.id);
    try {
      await archiveProviderSession({ ...target, bindingId: record.id });
      toast.success(`Archived the ${record.externalAgentName} engine session`);
      if (sameConversationRuntime(runtime)) await refetch();
    } catch (error) {
      toast.error(`Failed to archive the engine session: ${getApiErrorMessage(error)}`);
    } finally {
      setArchiving(null);
    }
  };

  return (
    <section className="grid gap-2" aria-label="Engine Sessions">
      <Label>Engine Sessions</Label>
      {running && (
        <p className="text-xs text-muted-foreground">
          Archiving is available after the current run finishes.
        </p>
      )}
      {sessions.isPending && (
        <p role="status" className="text-xs text-muted-foreground">
          Loading engine sessions…
        </p>
      )}
      {sessions.isError && (
        <div className="flex items-center justify-between gap-2 text-xs text-destructive">
          <span>Couldn't load engine sessions: {getApiErrorMessage(sessions.error)}</span>
          <Button
            variant="ghost"
            size="sm"
            className="cursor-pointer"
            onClick={() => void refetch()}
          >
            Retry
          </Button>
        </div>
      )}
      {sessions.data && groups.length === 0 && (
        <p className="text-sm text-muted-foreground">No engine sessions yet.</p>
      )}
      {groups.map(({ key, externalAgentName, active, history }) => (
        <div key={key} className="rounded-md border text-xs">
          <div className="flex items-center justify-between gap-2 p-2">
            <span className="font-medium">
              {externalAgentName}{" "}
              <span className="font-normal text-muted-foreground">
                · {active ? "Active" : "No active session"}
              </span>
            </span>
            {active && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 cursor-pointer"
                disabled={running || archiving !== null}
                aria-label={`Archive the ${externalAgentName} engine session`}
                onClick={() => void archive(active)}
              >
                {archiving === active.id ? <LoaderCircle className="animate-spin" /> : <Archive />}
                {archiving === active.id ? "Archiving…" : "Archive"}
              </Button>
            )}
          </div>
          {active && (
            <div className="grid gap-1 border-t p-2">
              <div className="flex justify-between gap-2 text-muted-foreground tabular-nums">
                <span>Current session</span>
                <span>Started {formatFriendlyLocalDateTime2(active.createTime)}</span>
              </div>
              <span className="break-all font-mono">{active.providerSessionId}</span>
            </div>
          )}
          {history.length > 0 && (
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="group w-full cursor-pointer justify-start border-t text-xs"
                >
                  <ChevronRight className="size-3 group-data-[state=open]:rotate-90" />
                  History ({history.length})
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ol className="divide-y border-t bg-muted/30">
                  {history.map((record) => (
                    <li key={record.id} className="flex justify-between gap-2 p-2 tabular-nums">
                      <span className="min-w-0 break-all font-mono">
                        {record.providerSessionId}
                      </span>
                      <span className="text-muted-foreground">
                        {formatFriendlyLocalDateTime2(record.createTime)}
                      </span>
                    </li>
                  ))}
                </ol>
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
      ))}
    </section>
  );
}
