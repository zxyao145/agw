import { UseMutationResult } from "@agw/components/query";
import { Button, ConfigTransferExportButton } from "@agw/components";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@agw/components";
import { ButtonGroup } from "@agw/components";
import { Copy, Pencil, Trash2, Play, Waypoints } from "lucide-react";
import type { AgentflowDto } from "../../../../types/agentflow";
import { getApiErrorMessage } from "@agw/api";
import { formatLocalDateTime } from "@agw/components";
import { Switch } from "@agw/components";

interface AgentflowsTableProps {
  embedded?: boolean;
  agentflows: AgentflowDto[];
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  deleteMutation: UseMutationResult<unknown, Error, string>;
  onEdit: (agentflow: AgentflowDto) => void;
  onCopy: (agentflow: AgentflowDto) => void;
  onDelete: (agentflow: AgentflowDto) => void;
  onExecute: (agentflow: AgentflowDto) => void;
  onViewMermaid: (agentflow: AgentflowDto) => void;
  onEnabledChange: (agentflow: AgentflowDto, enable: boolean) => void;
  pendingEnabledAgentflowIds: ReadonlySet<string>;
  isCopying: boolean;
}

export function AgentflowsTable({
  embedded = false,
  agentflows,
  isLoading,
  isError,
  error,
  deleteMutation,
  onEdit,
  onCopy,
  onDelete,
  onExecute,
  onViewMermaid,
  onEnabledChange,
  pendingEnabledAgentflowIds,
  isCopying,
}: AgentflowsTableProps) {
  if (isLoading) {
    return <div className="text-sm text-muted-foreground">Loading...</div>;
  }

  if (isError) {
    return (
      <div className="text-sm text-destructive">
        Failed to load agentflows: {getApiErrorMessage(error)}
      </div>
    );
  }

  if (!agentflows || agentflows.length === 0) {
    return (
      <div className="text-sm text-muted-foreground">
        No agentflows found. Create one to get started.
      </div>
    );
  }

  return (
    <div className={embedded ? "overflow-hidden" : "overflow-hidden rounded-md border"}>
      <Table>
        <TableHeader className="bg-muted/30">
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Description</TableHead>
            <TableHead>Version</TableHead>
            <TableHead>Enabled</TableHead>
            <TableHead>Updated</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {agentflows.map((agentflow) => (
            <TableRow key={agentflow.id}>
              <TableCell>
                <div className="font-medium">{agentflow.name}</div>
                <div className="font-mono text-xs break-all text-muted-foreground">
                  {agentflow.id}
                </div>
              </TableCell>
              <TableCell className="max-w-xs truncate">{agentflow.description || "-"}</TableCell>
              <TableCell>
                {agentflow.publishedRevision > 0
                  ? `v${agentflow.publishedRevision}`
                  : "Not published"}
                {agentflow.latestRevision > agentflow.publishedRevision ? (
                  <div className="text-xs text-muted-foreground">
                    v{agentflow.latestRevision} not published
                  </div>
                ) : null}
              </TableCell>
              <TableCell>
                <Switch
                  checked={agentflow.enable}
                  onCheckedChange={(enable) => onEnabledChange(agentflow, enable)}
                  disabled={pendingEnabledAgentflowIds.has(agentflow.id)}
                  aria-label={`${agentflow.name} enabled`}
                />
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {formatLocalDateTime(agentflow.updateTime ?? agentflow.createTime)}
              </TableCell>
              <TableCell>
                <div className="flex justify-end">
                  <ButtonGroup>
                    <ConfigTransferExportButton
                      kind="Agentflow"
                      id={agentflow.id}
                      name={agentflow.name}
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onExecute(agentflow)}
                      disabled={!agentflow.enable || agentflow.publishedRevision === 0}
                      title="Run agentflow"
                    >
                      <Play className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="cursor-pointer"
                      size="icon-sm"
                      onClick={() => onEdit(agentflow)}
                      title="Edit agentflow"
                    >
                      <Pencil className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onCopy(agentflow)}
                      disabled={isCopying}
                      title="Copy agentflow"
                      aria-label="Copy agentflow"
                    >
                      <Copy className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="cursor-pointer"
                      size="icon-sm"
                      onClick={() => onViewMermaid(agentflow)}
                      title="View Mermaid chart"
                    >
                      <Waypoints className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onDelete(agentflow)}
                      disabled={deleteMutation.isPending}
                      title="Delete agentflow"
                      className="text-destructive hover:text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </ButtonGroup>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
