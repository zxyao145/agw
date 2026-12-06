import { UseQueryResult } from "@agw/components/query";
import { Button } from "@agw/components";
import { ButtonGroup } from "@agw/components";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@agw/components";
import { Copy, Pencil, Trash2, Play } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@agw/components";
import { ExternalAgentKind, type AgentDto } from "./types";
import { getApiErrorMessage } from "@agw/api";
import { StaticTable } from "@agw/components";
import { Empty } from "@agw/components";
import { formatLocalDateTime } from "@agw/components";
import type { PagedResult } from "@agw/components";
import { Switch } from "@agw/components";

interface AgentsTableProps {
  embedded?: boolean;
  agentsQuery: UseQueryResult<PagedResult<AgentDto>, Error>;
  isFiltered?: boolean;
  onEdit: (agent: AgentDto) => void;
  onCopy: (agent: AgentDto) => void;
  onDelete: (agent: AgentDto) => void;
  onExecute: (agent: AgentDto) => void;
  onEnabledChange: (agent: AgentDto, enable: boolean) => void;
  pendingEnabledAgentIds: ReadonlySet<string>;
  isCopying: boolean;
}

export function AgentsTable({
  embedded = false,
  agentsQuery,
  isFiltered = false,
  onEdit,
  onCopy,
  onDelete,
  onExecute,
  onEnabledChange,
  pendingEnabledAgentIds,
  isCopying,
}: AgentsTableProps) {
  const agents = agentsQuery.data?.items ?? [];

  if (agentsQuery.isLoading) {
    return <div className="text-sm text-muted-foreground">Loading...</div>;
  }
  if (agentsQuery.isError) {
    return (
      <div className="text-sm text-destructive">
        Failed to load agents: {getApiErrorMessage(agentsQuery.error)}
      </div>
    );
  }

  return (
    <StaticTable embedded={embedded} isEmpty={agents.length === 0}>
      <Empty>
        <div className="text-sm text-muted-foreground">
          {isFiltered
            ? "No agents match your search."
            : "No agents found. Create one to get started."}
        </div>
      </Empty>

      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead className="min-w-40">Display Name</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>Description</TableHead>
          <TableHead>Tools</TableHead>
          <TableHead>Enabled</TableHead>
          <TableHead>Updated</TableHead>
          <TableHead className="text-right">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {agents.map((agent) => {
          const isCopyDisabled = isCopying;
          const externalAgentName =
            agent.externalAgentKind === ExternalAgentKind.ClaudeCode
              ? "Claude Code"
              : agent.externalAgentKind === ExternalAgentKind.Codex
                ? "Codex"
                : agent.externalAgentKind === ExternalAgentKind.A2A
                  ? "A2A"
                  : agent.externalAgentKind === ExternalAgentKind.Pi
                    ? "Pi"
                    : agent.externalAgentKind === ExternalAgentKind.ACP
                      ? "ACP"
                      : "Unknown";

          return (
            <TableRow key={agent.id}>
              <TableCell>
                <div className="font-medium">{agent.name}</div>
                <div className="font-mono text-xs break-all text-muted-foreground">{agent.id}</div>
              </TableCell>
              <TableCell className="font-medium">{agent.displayName}</TableCell>
              <TableCell>
                <span
                  className={`text-xs px-2 py-1 rounded-full ${
                    agent.type === 0
                      ? "bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300"
                      : "bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300"
                  }`}
                >
                  {agent.type === 0 ? "System" : `External · ${externalAgentName}`}
                </span>
              </TableCell>
              <TableCell className="max-w-xs truncate">{agent.description || "-"}</TableCell>
              <TableCell>{agent.tools.length}</TableCell>
              <TableCell>
                <Switch
                  className="cursor-pointer"
                  checked={agent.enable}
                  onCheckedChange={(enable) => onEnabledChange(agent, enable)}
                  disabled={pendingEnabledAgentIds.has(agent.id)}
                  aria-label={`${agent.displayName || agent.name} enabled`}
                />
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {formatLocalDateTime(agent.updateTime ?? agent.createTime)}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex justify-end gap-2">
                  <ButtonGroup>
                    <Button
                      variant="ghost"
                      className="cursor-pointer"
                      size="sm"
                      onClick={() => onExecute(agent)}
                    >
                      <Play className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="cursor-pointer"
                      size="sm"
                      onClick={() => onEdit(agent)}
                    >
                      <Pencil className="w-4 h-4" />
                    </Button>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span
                          className={`inline-flex [&>button]:rounded-none ${isCopyDisabled ? "cursor-not-allowed" : ""}`}
                        >
                          <Button
                            variant="ghost"
                            className={isCopyDisabled ? undefined : "cursor-pointer"}
                            size="sm"
                            onClick={() => onCopy(agent)}
                            disabled={isCopyDisabled}
                            aria-label="Copy agent"
                          >
                            <Copy className="w-4 h-4" />
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>Copy agent</TooltipContent>
                    </Tooltip>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onDelete(agent)}
                      className="cursor-pointer text-destructive hover:text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </ButtonGroup>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </StaticTable>
  );
}
