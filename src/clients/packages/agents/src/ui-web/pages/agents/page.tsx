"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@agw/components/query";
import { toast } from "sonner";

import { apiDelete, apiGet, apiPost, apiPut } from "@agw/api";
import { PaginatedTable } from "@agw/components";
import { Button, Input } from "@agw/components";
import { DEFAULT_PAGE_SIZE, getClampedPageIndex, type PagedResult } from "@agw/components";

import {
  AgentType,
  ExternalAgentKind,
  type AgentType as AgentTypeValue,
  type ExternalAgentKind as ExternalAgentKindValue,
  type AgentDto,
  type AgentCreateRequest,
  type AgentReasoningEffort,
  type AgentUpdateRequest,
  type ExternalAgentOptionDto,
  type ToolLiteInfo,
  type ModelProviderDto,
  type McpToolServerDto,
  type SkillDto,
} from "./components/types";
import { getApiErrorMessage } from "@agw/api";
import { createA2ACopyEndpointDraft, createAgentCopyRequest } from "../copy-requests";
import { createA2AEndpointDraft, type A2AEndpointDraft } from "./components/a2a-endpoint";
import type { ConnectionOption } from "./components/connection-selector";
import {
  toAgentEnvironmentVariableEntries,
  type AgentEnvironmentVariableEntry,
} from "./components/agent-environment-variables";
import { CreateAgentDialog } from "./components/create-agent-dialog";
import { CopyAgentDialog } from "./components/copy-agent-dialog";
import { EditAgentDialog } from "./components/edit-agent-dialog";
import { DeleteAgentDialog } from "./components/delete-agent-dialog";
import { ExecuteAgentDrawer } from "./components/execute-agent-drawer";
import { AgentsTable } from "./components/agents-table";
import { getExternalModelProviderError } from "./components/external-model-provider";
import { parseToolValues, type ToolValueObject } from "@agw/tools";

type AgentEnabledUpdateRequest = {
  agentId: string;
  enable: boolean;
};

export default function AgentsPage() {
  const queryClient = useQueryClient();
  const [pageIndex, setPageIndex] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(DEFAULT_PAGE_SIZE);
  const [searchInput, setSearchInput] = React.useState("");
  const keyword = searchInput.trim();
  const [pendingEnabledAgentIds, setPendingEnabledAgentIds] = React.useState<Set<string>>(
    () => new Set(),
  );

  const agentsQuery = useQuery({
    queryKey: ["agents", "paged", keyword, pageIndex, pageSize],
    queryFn: async ({ signal }) => {
      return (await apiGet("/api/agents/paged", {
        params: { query: { pageIndex, pageSize, keyword: keyword || undefined } },
        signal,
      })) as unknown as PagedResult<AgentDto>;
    },
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[2] === keyword ? previousData : undefined,
  });

  const total = Number(agentsQuery.data?.total ?? 0);

  React.useEffect(() => {
    if (!agentsQuery.data) return;
    const clampedPageIndex = getClampedPageIndex(total, pageIndex, pageSize);
    if (clampedPageIndex !== pageIndex) {
      setPageIndex(clampedPageIndex);
    }
  }, [agentsQuery.data, pageIndex, pageSize, total]);

  const modelProvidersQuery = useQuery({
    queryKey: ["modelProviders"],
    queryFn: async () => {
      return (await apiGet("/api/model-providers")) as unknown as ModelProviderDto[];
    },
  });

  const externalAgentOptionsQuery = useQuery({
    queryKey: ["agents", "external-options"],
    queryFn: async () => {
      return (await apiGet("/api/agents/external-options")) as unknown as ExternalAgentOptionDto[];
    },
  });

  const toolsQuery = useQuery({
    queryKey: ["tools"],
    queryFn: async () => {
      return (await apiGet("/api/tools")) as unknown as ToolLiteInfo[];
    },
  });

  const mcpToolServersQuery = useQuery({
    queryKey: ["mcpToolServers"],
    queryFn: async () => {
      return (await apiGet("/api/mcp-tool-servers")) as unknown as McpToolServerDto[];
    },
  });

  const skillsQuery = useQuery({
    queryKey: ["skills"],
    queryFn: async () => {
      return (await apiGet("/api/skills")) as unknown as SkillDto[];
    },
  });

  const connectionsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: async () => {
      return (await apiGet("/api/integrations/connections")) as unknown as ConnectionOption[];
    },
  });

  // Create dialog state
  const [createOpen, setCreateOpen] = React.useState(false);
  const [displayName, setDisplayName] = React.useState("");
  const [name, setName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [systemPrompt, setSystemPrompt] = React.useState("");
  const [modelProviderId, setModelProviderId] = React.useState("");
  const [summaryModelProviderId, setSummaryModelProviderId] = React.useState("");
  const [reasoningEffort, setReasoningEffort] = React.useState<AgentReasoningEffort | null>(null);
  const [enableSummary, setEnableSummary] = React.useState(false);
  const [agentType, setAgentType] = React.useState<AgentTypeValue>(AgentType.System);
  const [externalAgentKind, setExternalAgentKind] = React.useState<ExternalAgentKindValue>(
    ExternalAgentKind.None,
  );
  const [a2aEndpoint, setA2AEndpoint] = React.useState(createA2AEndpointDraft);
  const [a2aCopySource, setA2ACopySource] = React.useState<AgentDto | null>(null);
  const [extra, setExtra] = React.useState("");
  const [responseSchema, setResponseSchema] = React.useState("");
  const [selectedSkillIds, setSelectedSkillIds] = React.useState<string[]>([]);
  const [selectedConnectionIds, setSelectedConnectionIds] = React.useState<string[]>([]);
  const [tools, setTools] = React.useState<ToolValueObject[]>([]);
  const [selectedMcpToolServerIds, setSelectedMcpToolServerIds] = React.useState<string[]>([]);
  const [environmentVariables, setEnvironmentVariables] = React.useState<
    AgentEnvironmentVariableEntry[]
  >([]);

  // Edit dialog state
  const [editOpen, setEditOpen] = React.useState(false);
  const [editingAgent, setEditingAgent] = React.useState<AgentDto | null>(null);
  const [editA2AEndpoint, setEditA2AEndpoint] = React.useState<A2AEndpointDraft | null>(null);
  const [editDisplayName, setEditDisplayName] = React.useState("");
  const [editName, setEditName] = React.useState("");
  const [editDescription, setEditDescription] = React.useState("");
  const [editSystemPrompt, setEditSystemPrompt] = React.useState("");
  const [editModelProviderId, setEditModelProviderId] = React.useState("");
  const [editSummaryModelProviderId, setEditSummaryModelProviderId] = React.useState("");
  const [editReasoningEffort, setEditReasoningEffort] = React.useState<AgentReasoningEffort | null>(
    null,
  );
  const [editEnableSummary, setEditEnableSummary] = React.useState(false);
  const [editSelectedSkillIds, setEditSelectedSkillIds] = React.useState<string[]>([]);
  const [editSelectedConnectionIds, setEditSelectedConnectionIds] = React.useState<string[]>([]);
  const [editTools, setEditTools] = React.useState<ToolValueObject[]>([]);
  const [editSelectedMcpToolServerIds, setEditSelectedMcpToolServerIds] = React.useState<string[]>(
    [],
  );
  const [editExtra, setEditExtra] = React.useState("");
  const [editResponseSchema, setEditResponseSchema] = React.useState("");
  const [editEnvironmentVariables, setEditEnvironmentVariables] = React.useState<
    AgentEnvironmentVariableEntry[]
  >([]);

  const selectableAgentsQuery = useQuery({
    queryKey: ["agents"],
    queryFn: () => apiGet("/api/agents"),
    enabled: createOpen || editOpen,
  });

  // Delete dialog state
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deletingAgent, setDeletingAgent] = React.useState<AgentDto | null>(null);
  const [copyingAgent, setCopyingAgent] = React.useState<AgentDto | null>(null);

  // Execute sheet state
  const [executeOpen, setExecuteOpen] = React.useState(false);
  const [executingAgent, setExecutingAgent] = React.useState<AgentDto | null>(null);

  const resetCreateForm = () => {
    setDisplayName("");
    setName("");
    setDescription("");
    setSystemPrompt("");
    setModelProviderId("");
    setSummaryModelProviderId("");
    setReasoningEffort(null);
    setEnableSummary(false);
    setAgentType(AgentType.System);
    setExternalAgentKind(ExternalAgentKind.None);
    setA2AEndpoint(createA2AEndpointDraft());
    setA2ACopySource(null);
    setExtra("");
    setResponseSchema("");
    setSelectedSkillIds([]);
    setSelectedConnectionIds([]);
    setTools([]);
    setSelectedMcpToolServerIds([]);
    setEnvironmentVariables([]);
  };

  const createAgentMutation = useMutation({
    mutationFn: async (body: AgentCreateRequest) => {
      return await apiPost("/api/agents", { body });
    },
    onSuccess: async () => {
      toast.success("Agent created");
      setPageIndex(1);
      setCreateOpen(false);
      resetCreateForm();
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error) => {
      toast.error(`Create failed: ${getApiErrorMessage(error)}`);
    },
  });

  const copyAgentMutation = useMutation({
    mutationFn: async (body: AgentCreateRequest) => {
      return await apiPost("/api/agents", { body });
    },
    onSuccess: async (_data, body) => {
      toast.success(`Agent "${body.displayName || body.name}" copied`);
      setCopyingAgent(null);
      setPageIndex(1);
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
  });

  const updateAgentMutation = useMutation({
    mutationFn: async ({ id, body }: { id: string; body: AgentUpdateRequest }) => {
      return await apiPut("/api/agents/{id}", {
        params: { path: { id } },
        body,
      });
    },
    onSuccess: async () => {
      toast.success("Agent updated");
      setPageIndex(1);
      setEditOpen(false);
      setEditingAgent(null);
      setEditA2AEndpoint(null);
      setEditSummaryModelProviderId("");
      setEditReasoningEffort(null);
      setEditEnableSummary(false);
      setEditSelectedSkillIds([]);
      setEditSelectedConnectionIds([]);
      setEditEnvironmentVariables([]);
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error) => {
      toast.error(`Update failed: ${getApiErrorMessage(error)}`);
    },
  });

  const updateAgentEnabledMutation = useMutation({
    mutationFn: async (body: AgentEnabledUpdateRequest) => {
      return (await apiPut("/api/agents/enabled", { body })) as unknown as AgentDto;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error) => {
      toast.error(`Update failed: ${getApiErrorMessage(error)}`);
    },
    onSettled: (_data, _error, variables) => {
      setPendingEnabledAgentIds((current) => {
        const next = new Set(current);
        next.delete(variables.agentId);
        return next;
      });
    },
  });

  const deleteAgentMutation = useMutation({
    mutationFn: async (id: string) => {
      return await apiDelete("/api/agents/{id}", {
        params: { path: { id } },
      });
    },
    onSuccess: async () => {
      toast.success("Agent deleted");
      setDeleteOpen(false);
      setDeletingAgent(null);
      setPageIndex(getClampedPageIndex(Math.max(0, total - 1), pageIndex, pageSize));
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error) => {
      toast.error(`Delete failed: ${getApiErrorMessage(error)}`);
    },
  });

  const handleEdit = (agent: AgentDto) => {
    if (updateAgentMutation.isPending) {
      return;
    }

    setEditingAgent(agent);
    setEditA2AEndpoint(null);
    setEditDisplayName(agent.displayName);
    setEditName(agent.name);
    setEditDescription(agent.description);
    setEditSystemPrompt(agent.systemPrompt);
    setEditModelProviderId(agent.modelProviderId ?? "");
    setEditSummaryModelProviderId(agent.summaryModelProviderId ?? "");
    setEditReasoningEffort(agent.reasoningEffort ?? null);
    setEditEnableSummary(agent.enableSummary);
    setEditExtra(agent.extra || "");
    setEditResponseSchema(
      agent.externalAgentKind === ExternalAgentKind.Pi ? "" : (agent.responseSchema ?? ""),
    );
    setEditEnvironmentVariables(toAgentEnvironmentVariableEntries(agent.environmentVariables));
    setEditTools(parseToolValues(agent.tools));
    setEditSelectedSkillIds(agent.agentSkillRelations?.map((relation) => relation.skillId) ?? []);
    setEditSelectedConnectionIds(
      agent.agentConnectionRelations?.map((relation) => relation.connectionId) ?? [],
    );
    setEditSelectedMcpToolServerIds(agent.agentMcpToolServers?.map((x) => x.mcpToolServerId) ?? []);
    setEditOpen(true);
  };

  const handleCopy = (agent: AgentDto) => {
    if (copyAgentMutation.isPending || createAgentMutation.isPending) {
      return;
    }

    const endpoint = createA2ACopyEndpointDraft(agent);
    if (endpoint) {
      const copy = createAgentCopyRequest(agent);
      createAgentMutation.reset();
      resetCreateForm();
      setDisplayName(copy.displayName);
      setName(copy.name);
      setDescription(copy.description);
      setAgentType(AgentType.External);
      setExternalAgentKind(ExternalAgentKind.A2A);
      setA2AEndpoint(endpoint);
      setA2ACopySource(agent);
      setCreateOpen(true);
      return;
    }

    copyAgentMutation.reset();
    setCopyingAgent(agent);
  };

  const handleCreateAgentTypeChange = (nextAgentType: AgentTypeValue) => {
    setAgentType(nextAgentType);
    if (nextAgentType === AgentType.System) {
      setExternalAgentKind(ExternalAgentKind.None);
      setA2AEndpoint(createA2AEndpointDraft());
      setExtra("");
    }
  };

  const handleCreateExternalAgentKindChange = (nextKind: ExternalAgentKindValue) => {
    if (nextKind === externalAgentKind) return;

    const currentDefault = externalAgentOptionsQuery.data?.find(
      (option) => option.kind === externalAgentKind,
    )?.defaultExtra;
    const hasCustomExtra = Boolean(extra.trim()) && extra !== currentDefault;
    if (
      hasCustomExtra &&
      !window.confirm("Changing the external agent kind will replace the current Extra Settings.")
    ) {
      return;
    }

    const nextOption = externalAgentOptionsQuery.data?.find((option) => option.kind === nextKind);
    setExternalAgentKind(nextKind);
    setExtra(nextOption?.defaultExtra ?? "");
    if (externalAgentKind === ExternalAgentKind.A2A) setA2AEndpoint(createA2AEndpointDraft());
    if (
      modelProviderId &&
      (nextKind === ExternalAgentKind.A2A ||
        nextKind === ExternalAgentKind.ACP ||
        getExternalModelProviderError(
          nextKind,
          modelProviderId,
          modelProvidersQuery.data,
          externalAgentOptionsQuery.data,
        ))
    ) {
      setModelProviderId("");
      toast.info(
        "Model provider selection cleared because it is incompatible with this external agent.",
      );
    }
    if (nextKind === ExternalAgentKind.Pi || nextKind === ExternalAgentKind.ACP) {
      setResponseSchema("");
    }
  };

  const handleDelete = (agent: AgentDto) => {
    setDeletingAgent(agent);
    setDeleteOpen(true);
  };

  const handleExecute = (agent: AgentDto) => {
    setExecutingAgent(agent);
    setExecuteOpen(true);
  };

  const handleEnabledChange = (agent: AgentDto, enable: boolean) => {
    if (pendingEnabledAgentIds.has(agent.id)) return;

    setPendingEnabledAgentIds((current) => new Set(current).add(agent.id));
    updateAgentEnabledMutation.mutate({ agentId: agent.id, enable });
  };

  const toggleSkill = (skillId: string, isEdit: boolean = false) => {
    if (isEdit) {
      setEditSelectedSkillIds((prev) =>
        prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
      );
      return;
    }

    setSelectedSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
    );
  };

  const toggleConnection = (connectionId: string, isEdit: boolean = false) => {
    if (isEdit) {
      setEditSelectedConnectionIds((prev) =>
        prev.includes(connectionId)
          ? prev.filter((id) => id !== connectionId)
          : [...prev, connectionId],
      );
      return;
    }

    setSelectedConnectionIds((prev) =>
      prev.includes(connectionId)
        ? prev.filter((id) => id !== connectionId)
        : [...prev, connectionId],
    );
  };

  const toggleMcpToolServer = (mcpToolServerId: string, isEdit: boolean = false) => {
    if (isEdit) {
      setEditSelectedMcpToolServerIds((prev) =>
        prev.includes(mcpToolServerId)
          ? prev.filter((id) => id !== mcpToolServerId)
          : [...prev, mcpToolServerId],
      );
      return;
    }

    setSelectedMcpToolServerIds((prev) =>
      prev.includes(mcpToolServerId)
        ? prev.filter((id) => id !== mcpToolServerId)
        : [...prev, mcpToolServerId],
    );
  };

  return (
    <div className="space-y-6 w-full">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold">Agents</h1>
          <p className="text-sm text-muted-foreground">
            Manage System and External Agents. System Agents require a Model Provider.
          </p>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            type="search"
            aria-label="Search agents"
            placeholder="Search by name or display name"
            className="sm:w-64 [&::-webkit-search-cancel-button]:cursor-pointer"
            value={searchInput}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setSearchInput(value);
              if (value.trim() !== keyword) setPageIndex(1);
            }}
          />
          <Button
            variant="outline"
            onClick={() => agentsQuery.refetch()}
            disabled={agentsQuery.isFetching}
          >
            Refresh
          </Button>

          <CreateAgentDialog
            open={createOpen}
            setOpen={(open) => {
              if (!open) {
                if (a2aCopySource) resetCreateForm();
                else setA2AEndpoint(createA2AEndpointDraft());
              }
              setCreateOpen(open);
            }}
            a2aEndpoint={a2aEndpoint}
            a2aInterfaceUrl={
              a2aEndpoint.cardUrl === a2aCopySource?.a2aEndpoint?.cardUrl
                ? a2aCopySource?.a2aEndpoint?.interfaceUrl
                : undefined
            }
            setA2AEndpoint={setA2AEndpoint}
            displayName={displayName}
            setDisplayName={setDisplayName}
            name={name}
            setName={setName}
            description={description}
            setDescription={setDescription}
            systemPrompt={systemPrompt}
            setSystemPrompt={setSystemPrompt}
            modelProviderId={modelProviderId}
            setModelProviderId={setModelProviderId}
            summaryModelProviderId={summaryModelProviderId}
            setSummaryModelProviderId={setSummaryModelProviderId}
            reasoningEffort={reasoningEffort}
            setReasoningEffort={setReasoningEffort}
            enableSummary={enableSummary}
            setEnableSummary={setEnableSummary}
            agentType={agentType}
            setAgentType={handleCreateAgentTypeChange}
            externalAgentKind={externalAgentKind}
            setExternalAgentKind={handleCreateExternalAgentKindChange}
            externalAgentOptionsQuery={externalAgentOptionsQuery}
            extra={extra}
            setExtra={setExtra}
            responseSchema={responseSchema}
            setResponseSchema={setResponseSchema}
            environmentVariables={environmentVariables}
            setEnvironmentVariables={setEnvironmentVariables}
            selectedSkillIds={selectedSkillIds}
            connectionOptions={connectionsQuery.data ?? []}
            selectedConnectionIds={selectedConnectionIds}
            tools={tools}
            setTools={setTools}
            agentOptions={selectableAgentsQuery.data ?? []}
            modelProvidersQuery={modelProvidersQuery}
            skillsQuery={skillsQuery}
            toolsQuery={toolsQuery}
            mcpToolServersQuery={mcpToolServersQuery}
            selectedMcpToolServerIds={selectedMcpToolServerIds}
            createAgentMutation={createAgentMutation}
            toggleSkill={(skillId) => toggleSkill(skillId, false)}
            toggleConnection={(connectionId) => toggleConnection(connectionId, false)}
            toggleMcpToolServer={(mcpToolServerId) => toggleMcpToolServer(mcpToolServerId, false)}
          />
        </div>
      </div>

      <PaginatedTable
        pageIndex={pageIndex}
        pageSize={pageSize}
        total={total}
        isFetching={agentsQuery.isFetching}
        onPageIndexChange={setPageIndex}
        onPageSizeChange={(value) => {
          setPageSize(value);
          setPageIndex(1);
        }}
      >
        <AgentsTable
          embedded
          agentsQuery={agentsQuery}
          isFiltered={Boolean(keyword)}
          onEdit={handleEdit}
          onCopy={handleCopy}
          onDelete={handleDelete}
          onExecute={handleExecute}
          onEnabledChange={handleEnabledChange}
          pendingEnabledAgentIds={pendingEnabledAgentIds}
          isCopying={copyAgentMutation.isPending}
        />
      </PaginatedTable>

      {copyingAgent ? (
        <CopyAgentDialog
          key={copyingAgent.id}
          agent={copyingAgent}
          onClose={() => setCopyingAgent(null)}
          copyAgentMutation={copyAgentMutation}
        />
      ) : null}

      <EditAgentDialog
        open={editOpen}
        setOpen={(open) => {
          if (!open) setEditA2AEndpoint(null);
          setEditOpen(open);
        }}
        editingAgent={editingAgent}
        a2aEndpointDraft={editA2AEndpoint}
        setA2AEndpointDraft={setEditA2AEndpoint}
        onA2AEndpointRefreshed={(id, endpoint) => {
          setEditingAgent((current) =>
            current?.id === id ? { ...current, a2aEndpoint: endpoint } : current,
          );
          void queryClient.invalidateQueries({ queryKey: ["agents"] });
        }}
        displayName={editDisplayName}
        setDisplayName={setEditDisplayName}
        name={editName}
        setName={setEditName}
        description={editDescription}
        setDescription={setEditDescription}
        systemPrompt={editSystemPrompt}
        setSystemPrompt={setEditSystemPrompt}
        modelProviderId={editModelProviderId}
        setModelProviderId={setEditModelProviderId}
        summaryModelProviderId={editSummaryModelProviderId}
        setSummaryModelProviderId={setEditSummaryModelProviderId}
        reasoningEffort={editReasoningEffort}
        setReasoningEffort={setEditReasoningEffort}
        enableSummary={editEnableSummary}
        setEnableSummary={setEditEnableSummary}
        externalAgentOptionsQuery={externalAgentOptionsQuery}
        extra={editExtra}
        setExtra={setEditExtra}
        responseSchema={editResponseSchema}
        setResponseSchema={setEditResponseSchema}
        environmentVariables={editEnvironmentVariables}
        setEnvironmentVariables={setEditEnvironmentVariables}
        selectedSkillIds={editSelectedSkillIds}
        connectionOptions={connectionsQuery.data ?? []}
        selectedConnectionIds={editSelectedConnectionIds}
        tools={editTools}
        setTools={setEditTools}
        agentOptions={selectableAgentsQuery.data ?? []}
        modelProvidersQuery={modelProvidersQuery}
        skillsQuery={skillsQuery}
        toolsQuery={toolsQuery}
        mcpToolServersQuery={mcpToolServersQuery}
        selectedMcpToolServerIds={editSelectedMcpToolServerIds}
        updateAgentMutation={updateAgentMutation}
        toggleSkill={(skillId) => toggleSkill(skillId, true)}
        toggleConnection={(connectionId) => toggleConnection(connectionId, true)}
        toggleMcpToolServer={(mcpToolServerId) => toggleMcpToolServer(mcpToolServerId, true)}
      />

      <DeleteAgentDialog
        open={deleteOpen}
        setOpen={setDeleteOpen}
        deletingAgent={deletingAgent}
        deleteAgentMutation={deleteAgentMutation}
      />

      <ExecuteAgentDrawer
        open={executeOpen}
        setOpen={setExecuteOpen}
        executingAgent={executingAgent}
      />
    </div>
  );
}
