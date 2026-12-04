import * as React from "react";
import { Button, Separator } from "@agw/components";
import { getExternalModelProviderError } from "./external-model-provider";
import { UseQueryResult } from "@agw/components/query";

import {
  ConnectionsPanel,
  EnvironmentVariablesPanel,
  McpToolServersPanel,
  SkillsPanel,
  type ConnectionOption,
  type EnvironmentVariableEntry,
  type McpToolServerDto,
  type SkillDto,
} from "@agw/integrations";
import { SearchableSelect, type SearchableSelectOption } from "@agw/components";
import { Input } from "@agw/components";
import { Label } from "@agw/components";
import { Switch } from "@agw/components";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@agw/components";
import { Textarea } from "@agw/components";
import { ToolsPanel, type ToolLiteInfo, type ToolValueObject } from "@agw/tools";

import { getAgentExtraSettingsError } from "./agent-extra-settings";
import { isA2AAgent } from "./a2a-endpoint";
import { A2AEndpointFields, type A2AEndpointFieldsProps } from "./a2a-endpoint-fields";
import { AcpRegistryPicker } from "./acp-registry-picker";
import { getAcpSettingsError, isAcpAgent } from "./acp-settings";
import {
  AGENT_RESPONSE_SCHEMA_EXAMPLE,
  getAgentResponseSchemaError,
} from "./agent-response-schema";
import {
  AgentType,
  ExternalAgentKind,
  type AgentType as AgentTypeValue,
  type ExternalAgentKind as ExternalAgentKindValue,
  type AgentReasoningEffort,
  type ExternalAgentOptionDto,
  type ModelProviderDto,
} from "./types";
import { AGENT_REASONING_EFFORT_OPTIONS, toAgentReasoningEffort } from "./agent-reasoning-effort";

type AgentFormMode = "create" | "edit";

interface AgentFormFieldsProps {
  mode: AgentFormMode;
  displayName: string;
  setDisplayName: (value: string) => void;
  name: string;
  setName: (value: string) => void;
  description: string;
  setDescription: (value: string) => void;
  systemPrompt: string;
  setSystemPrompt: (value: string) => void;
  modelProviderId: string;
  setModelProviderId: (value: string) => void;
  summaryModelProviderId: string;
  setSummaryModelProviderId: (value: string) => void;
  reasoningEffort: AgentReasoningEffort | null;
  setReasoningEffort: (value: AgentReasoningEffort | null) => void;
  enableSummary: boolean;
  setEnableSummary: (value: boolean) => void;
  agentType: AgentTypeValue;
  setAgentType?: (value: AgentTypeValue) => void;
  externalAgentKind: ExternalAgentKindValue;
  setExternalAgentKind?: (value: ExternalAgentKindValue) => void;
  externalAgentOptionsQuery: UseQueryResult<ExternalAgentOptionDto[], Error>;
  extra: string;
  setExtra: (value: string) => void;
  responseSchema: string;
  setResponseSchema: (value: string) => void;
  environmentVariables: EnvironmentVariableEntry[];
  setEnvironmentVariables: (entries: EnvironmentVariableEntry[]) => void;
  selectedSkillIds: string[];
  connectionOptions: ConnectionOption[];
  selectedConnectionIds: string[];
  toggleConnection: (connectionId: string) => void;
  tools: ToolValueObject[];
  setTools: (value: ToolValueObject[]) => void;
  agentOptions: Array<{ id: string; name: string; displayName?: string }>;
  modelProvidersQuery: UseQueryResult<ModelProviderDto[], Error>;
  skillsQuery: UseQueryResult<SkillDto[], Error>;
  toolsQuery: UseQueryResult<ToolLiteInfo[], Error>;
  mcpToolServersQuery: UseQueryResult<McpToolServerDto[], Error>;
  toggleSkill: (skillId: string) => void;
  selectedMcpToolServerIds: string[];
  toggleMcpToolServer: (mcpToolServerId: string) => void;
  a2aEndpoint?: A2AEndpointFieldsProps;
  idPrefix?: string;
}

function ExternalAgentNotice({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

export function AgentFormFields({
  mode,
  displayName,
  setDisplayName,
  name,
  setName,
  description,
  setDescription,
  systemPrompt,
  setSystemPrompt,
  modelProviderId,
  setModelProviderId,
  summaryModelProviderId,
  setSummaryModelProviderId,
  reasoningEffort,
  setReasoningEffort,
  enableSummary,
  setEnableSummary,
  agentType,
  setAgentType,
  externalAgentKind,
  setExternalAgentKind,
  externalAgentOptionsQuery,
  extra,
  setExtra,
  responseSchema,
  setResponseSchema,
  environmentVariables,
  setEnvironmentVariables,
  selectedSkillIds,
  connectionOptions,
  selectedConnectionIds,
  toggleConnection,
  tools,
  setTools,
  agentOptions,
  modelProvidersQuery,
  skillsQuery,
  toolsQuery,
  mcpToolServersQuery,
  toggleSkill,
  selectedMcpToolServerIds,
  toggleMcpToolServer,
  a2aEndpoint,
  idPrefix = "",
}: AgentFormFieldsProps) {
  const isExternalAgent = agentType === AgentType.External;
  const isA2A = isA2AAgent(agentType, externalAgentKind);
  const isAcp = isAcpAgent(agentType, externalAgentKind);
  const showsLocalSettings = !isA2A;
  const effectiveSummaryModelProviderId = isExternalAgent
    ? summaryModelProviderId
    : summaryModelProviderId || modelProviderId;
  const canEditExtra = isExternalAgent && showsLocalSettings;
  const extraError = canEditExtra
    ? (isAcp ? getAcpSettingsError : getAgentExtraSettingsError)(extra)
    : null;
  const responseSchemaError = getAgentResponseSchemaError(responseSchema);
  const supportsResponseSchema =
    showsLocalSettings &&
    !isAcp &&
    !(isExternalAgent && externalAgentKind === ExternalAgentKind.Pi);
  const usesStructuredResult = supportsResponseSchema && responseSchema.trim().length > 0;
  const modelProviderOptions = React.useMemo<SearchableSelectOption[]>(
    () =>
      (modelProvidersQuery.data ?? []).map((modelProvider) => ({
        value: modelProvider.id,
        title: `${modelProvider.modelName} (${modelProvider.providerName}-${modelProvider.providerType})`,
        group: "Available Model Providers",
      })),
    [modelProvidersQuery.data],
  );
  const modelProviderError = isExternalAgent
    ? getExternalModelProviderError(
        externalAgentKind,
        modelProviderId,
        modelProvidersQuery.data,
        externalAgentOptionsQuery.data,
      )
    : null;
  const compatibleModelProviderOptions = modelProviderOptions.filter(
    (option) =>
      !getExternalModelProviderError(
        externalAgentKind,
        option.value,
        modelProvidersQuery.data,
        externalAgentOptionsQuery.data,
      ),
  );
  const externalAgentKindOptions = React.useMemo<SearchableSelectOption[]>(
    () =>
      (externalAgentOptionsQuery.data ?? []).map((option) => ({
        value: option.kind.toString(),
        title: option.displayName,
      })),
    [externalAgentOptionsQuery.data],
  );
  const externalAgentKindDisplayName = externalAgentOptionsQuery.data?.find(
    (option) => option.kind === externalAgentKind,
  )?.displayName;

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,45%)_minmax(0,1fr)] overflow-hidden lg:grid-cols-[360px_minmax(0,1fr)] lg:grid-rows-1">
      <div className="overflow-y-auto agw-scrollbar border-b bg-muted/20 p-4 lg:border-r lg:border-b-0">
        <div className="grid gap-5">
          <div className="grid gap-2">
            <Label htmlFor={`${idPrefix}displayName`}>
              Display Name
              {isExternalAgent ? (
                <span className="ml-2 text-xs text-muted-foreground">(Optional)</span>
              ) : null}
            </Label>
            <Input
              id={`${idPrefix}displayName`}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="Agent display name"
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor={`${idPrefix}name`}>Name (Optional)</Label>
            <Input
              id={`${idPrefix}name`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="agent id"
              readOnly={mode === "edit"}
              className={mode === "edit" ? "bg-muted/50" : undefined}
            />
            {mode === "edit" ? (
              <p className="text-xs text-muted-foreground">
                The agent name is a stable identifier.
              </p>
            ) : null}
          </div>

          <div className="grid gap-2">
            <Label htmlFor={`${idPrefix}description`}>
              Description
              {isExternalAgent ? (
                <span className="ml-2 text-xs text-muted-foreground">(Optional)</span>
              ) : null}
            </Label>
            <Input
              id={`${idPrefix}description`}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Agent description..."
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor={`${idPrefix}agentType`}>Agent Type</Label>
            {mode === "create" ? (
              <SearchableSelect
                id={`${idPrefix}agentType`}
                ariaLabel="Agent Type"
                value={agentType.toString()}
                onValueChange={(value) => setAgentType?.(Number(value) as AgentTypeValue)}
                options={[
                  { value: AgentType.System.toString(), title: "System" },
                  { value: AgentType.External.toString(), title: "External" },
                ]}
                placeholder="Select an agent type..."
                searchPlaceholder="Search agent types..."
              />
            ) : (
              <Input
                id={`${idPrefix}agentType`}
                value={isExternalAgent ? "External" : "System"}
                readOnly
                className="bg-muted/50"
              />
            )}
          </div>

          {isExternalAgent ? (
            <div className="grid gap-2">
              <Label htmlFor={`${idPrefix}externalAgentKind`}>External Agent</Label>
              {mode === "create" ? (
                <SearchableSelect
                  id={`${idPrefix}externalAgentKind`}
                  ariaLabel="External Agent"
                  value={
                    externalAgentKind === ExternalAgentKind.None ? "" : externalAgentKind.toString()
                  }
                  onValueChange={(value) =>
                    setExternalAgentKind?.(Number(value) as ExternalAgentKindValue)
                  }
                  options={externalAgentKindOptions}
                  placeholder="Select an external agent..."
                  searchPlaceholder="Search external agents..."
                  isLoading={externalAgentOptionsQuery.isLoading}
                />
              ) : (
                <Input
                  id={`${idPrefix}externalAgentKind`}
                  value={externalAgentKindDisplayName ?? "Unknown"}
                  readOnly
                  className="bg-muted/50"
                />
              )}
              {mode === "edit" ? (
                <p className="text-xs text-muted-foreground">
                  The external agent kind is fixed after creation.
                </p>
              ) : null}
            </div>
          ) : null}

          {showsLocalSettings && !isAcp && (
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={`${idPrefix}modelProviderId`}>
                  Model Provider
                  {isExternalAgent ? (
                    <span className="ml-2 text-xs text-muted-foreground">(Optional)</span>
                  ) : null}
                </Label>
                {isExternalAgent && modelProviderId ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-auto shrink-0 px-2 py-1"
                    aria-label="Clear model provider selection"
                    onClick={() => setModelProviderId("")}
                  >
                    Clear selection
                  </Button>
                ) : null}
              </div>
              <SearchableSelect
                id={`${idPrefix}modelProviderId`}
                ariaLabel="Model Provider"
                value={modelProviderId}
                onValueChange={setModelProviderId}
                options={isExternalAgent ? compatibleModelProviderOptions : modelProviderOptions}
                placeholder={
                  isExternalAgent
                    ? "Optional: Select a model provider..."
                    : "Select a model provider..."
                }
                searchPlaceholder="Search model providers..."
                isLoading={modelProvidersQuery.isLoading}
                clearable={isExternalAgent}
              />
              {modelProviderError ? (
                <p role="alert" className="text-xs text-destructive">
                  {modelProviderError}
                </p>
              ) : null}
              {isExternalAgent && !modelProviderId ? (
                <p className="text-xs text-muted-foreground">
                  Uses Extra Settings or the external agent's default model configuration.
                </p>
              ) : null}
            </div>
          )}

          {!isExternalAgent ? (
            <>
              <div className="grid gap-2">
                <Label htmlFor={`${idPrefix}reasoningEffort`} className="cursor-pointer">
                  Thinking Level
                </Label>
                <SearchableSelect
                  id={`${idPrefix}reasoningEffort`}
                  ariaLabel="Thinking Level"
                  value={reasoningEffort ?? ""}
                  onValueChange={(value) => setReasoningEffort(toAgentReasoningEffort(value))}
                  options={AGENT_REASONING_EFFORT_OPTIONS}
                  placeholder="Model default"
                  searchPlaceholder="Search thinking levels..."
                />
                <p className="text-xs text-muted-foreground">
                  Leave empty to use the model&apos;s default. The model rejects levels it does not
                  support.
                </p>
              </div>

              <div className="flex items-start justify-between gap-4 rounded-lg border bg-background px-4 py-3">
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}enableSummary`} className="cursor-pointer">
                    Generate Turn Summary
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    {usesStructuredResult
                      ? "Append the Agent's final JSON response directly after each successful turn."
                      : "Append a Markdown summary after each successful turn using the selected Summary Model Provider."}
                  </p>
                </div>
                <Switch
                  id={`${idPrefix}enableSummary`}
                  checked={enableSummary}
                  onCheckedChange={setEnableSummary}
                />
              </div>

              {enableSummary ? (
                <div className="grid gap-2">
                  <Label htmlFor={`${idPrefix}summaryModelProviderId`}>
                    Summary Model Provider
                    {!summaryModelProviderId ? (
                      <span className="ml-2 text-xs text-muted-foreground">
                        (Defaults to Agent Model Provider)
                      </span>
                    ) : null}
                  </Label>
                  <SearchableSelect
                    id={`${idPrefix}summaryModelProviderId`}
                    ariaLabel="Summary Model Provider"
                    value={effectiveSummaryModelProviderId}
                    onValueChange={setSummaryModelProviderId}
                    options={modelProviderOptions}
                    placeholder="Select a summary model provider..."
                    searchPlaceholder="Search model providers..."
                    isLoading={modelProvidersQuery.isLoading}
                    clearable={Boolean(summaryModelProviderId)}
                    disabled={usesStructuredResult}
                  />
                  {usesStructuredResult ? (
                    <p className="text-xs text-muted-foreground">
                      Response Schema mode reuses the final JSON and does not call the Summary Model
                      Provider. This selection is preserved for later use.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 overflow-hidden bg-background">
        <Tabs
          key={isA2A ? "a2a" : isAcp ? "acp" : "agent"}
          defaultValue={isA2A ? "a2a-endpoint" : "system-prompt"}
          className="flex h-full min-h-0 flex-col"
        >
          <div className="shrink-0 overflow-x-auto agw-scrollbar border-b px-6 py-3">
            <TabsList className="h-auto w-max">
              {isA2A ? <TabsTrigger value="a2a-endpoint">A2A Endpoint</TabsTrigger> : null}
              <TabsTrigger value="system-prompt">Instructions</TabsTrigger>
              <TabsTrigger value="tools">Tools</TabsTrigger>
              <TabsTrigger value="skills">Skills</TabsTrigger>
              <TabsTrigger value="mcp-tool-servers">MCP Tool Server</TabsTrigger>
              <TabsTrigger value="connections">Integrations</TabsTrigger>
              {showsLocalSettings && (
                <>
                  <TabsTrigger value="environment-variables">Environment Variables</TabsTrigger>
                  {!isAcp && (
                    <TabsTrigger value="response-schema" disabled={!supportsResponseSchema}>
                      Response Schema
                    </TabsTrigger>
                  )}
                  <TabsTrigger value="extra-settings" disabled={!canEditExtra}>
                    Extra Settings
                  </TabsTrigger>
                </>
              )}
            </TabsList>
            {showsLocalSettings && (
              <p className="mt-2 max-w-4xl text-xs text-muted-foreground">
                Agw recommends configuring Skills, Tools, MCP Tool Servers, Integrations, and
                Environment Variables in the Project. When the agent runs, it merges the
                configurations from both the agent and the project.
              </p>
            )}
          </div>

          {isA2A && a2aEndpoint ? (
            <TabsContent
              value="a2a-endpoint"
              forceMount
              className="m-0 min-h-0 flex-1 overflow-y-auto agw-scrollbar p-6 data-[state=inactive]:hidden"
            >
              <A2AEndpointFields {...a2aEndpoint} />
            </TabsContent>
          ) : null}

          <TabsContent
            value="system-prompt"
            className="m-0 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto agw-scrollbar p-6"
          >
            <div>
              <h3 className="font-medium">Instructions</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Define the instructions and operating context for this agent.
              </p>
            </div>
            {isExternalAgent ? (
              <ExternalAgentNotice>
                External agents do not support instructions configuration.
              </ExternalAgentNotice>
            ) : null}
            <Textarea
              id={`${idPrefix}systemPrompt`}
              value={systemPrompt}
              onChange={(event) => setSystemPrompt(event.target.value)}
              readOnly={isExternalAgent}
              className="min-h-80 flex-1 resize-none font-mono text-sm"
            />
          </TabsContent>

          {supportsResponseSchema ? (
            <TabsContent
              value="response-schema"
              className="m-0 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto agw-scrollbar p-6"
            >
              <div>
                <h3 className="font-medium">Response Schema</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Require this agent&apos;s final response to conform to a JSON Schema. Available
                  for both System and External agents.
                </p>
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-2">
                <Label htmlFor={`${idPrefix}responseSchema`}>JSON Schema object</Label>
                <Textarea
                  id={`${idPrefix}responseSchema`}
                  value={responseSchema}
                  onChange={(event) => setResponseSchema(event.target.value)}
                  placeholder={AGENT_RESPONSE_SCHEMA_EXAMPLE}
                  aria-invalid={Boolean(responseSchemaError)}
                  className="min-h-80 flex-1 resize-none font-mono"
                />
                {responseSchemaError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {responseSchemaError}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  Example: {AGENT_RESPONSE_SCHEMA_EXAMPLE}. JSON Schema draft-07 is recommended.
                  Leave empty to disable structured output and keep plain-text responses.
                </p>
              </div>
            </TabsContent>
          ) : null}

          <TabsContent
            value="skills"
            className="m-0 min-h-0 flex-1 overflow-y-auto agw-scrollbar p-6"
          >
            <SkillsPanel
              idPrefix={idPrefix}
              skillsQuery={skillsQuery}
              selectedSkillIds={selectedSkillIds}
              toggleSkill={toggleSkill}
              disabled={isExternalAgent}
              notice={
                isExternalAgent ? (
                  <ExternalAgentNotice>
                    External agents do not support skill configuration.
                  </ExternalAgentNotice>
                ) : null
              }
            />
          </TabsContent>

          <TabsContent
            value="tools"
            className="m-0 min-h-0 flex-1 overflow-y-auto agw-scrollbar p-6"
          >
            <ToolsPanel
              scope="agent"
              idPrefix={idPrefix}
              toolsQuery={toolsQuery}
              values={tools}
              setValues={setTools}
              agentOptions={agentOptions}
              disabled={isExternalAgent}
              notice={
                isExternalAgent ? (
                  <ExternalAgentNotice>
                    External agents do not support tool configuration.
                  </ExternalAgentNotice>
                ) : null
              }
            />
          </TabsContent>

          <TabsContent
            value="mcp-tool-servers"
            className="m-0 min-h-0 flex-1 overflow-y-auto agw-scrollbar p-6"
          >
            <McpToolServersPanel
              idPrefix={idPrefix}
              mcpToolServersQuery={mcpToolServersQuery}
              selectedMcpToolServerIds={selectedMcpToolServerIds}
              toggleMcpToolServer={toggleMcpToolServer}
              disabled={isExternalAgent}
              notice={
                isExternalAgent ? (
                  <ExternalAgentNotice>
                    External agents do not support MCP tool server configuration.
                  </ExternalAgentNotice>
                ) : null
              }
            />
          </TabsContent>

          <TabsContent
            value="connections"
            className="m-0 min-h-0 flex-1 overflow-y-auto agw-scrollbar p-6"
          >
            <ConnectionsPanel
              idPrefix={idPrefix}
              connectionOptions={connectionOptions}
              selectedConnectionIds={selectedConnectionIds}
              toggleConnection={toggleConnection}
              disabled={isExternalAgent}
              notice={
                isExternalAgent ? (
                  <ExternalAgentNotice>
                    External agents do not support integration configuration.
                  </ExternalAgentNotice>
                ) : null
              }
            />
          </TabsContent>

          {showsLocalSettings && (
            <>
              <TabsContent
                value="environment-variables"
                className="m-0 min-h-0 flex-1 overflow-y-auto agw-scrollbar p-6"
              >
                <EnvironmentVariablesPanel
                  entries={environmentVariables}
                  setEntries={setEnvironmentVariables}
                  idPrefix={idPrefix}
                  ownerLabel="agent"
                />
              </TabsContent>

              <TabsContent
                value="extra-settings"
                className="m-0 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto agw-scrollbar p-6"
              >
                <div>
                  <h3 className="font-medium">Extra Settings</h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {canEditExtra
                      ? "Configure the JSON options for this external agent."
                      : "Extra Settings are available for external agents."}
                  </p>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2">
                  {isAcp && (
                    <AcpRegistryPicker extra={extra} setExtra={setExtra} idPrefix={idPrefix} />
                  )}
                  <Label htmlFor={`${idPrefix}extra`}>JSON object</Label>
                  <Textarea
                    id={`${idPrefix}extra`}
                    value={extra}
                    onChange={(event) => setExtra(event.target.value)}
                    placeholder="{}"
                    readOnly={!canEditExtra}
                    aria-invalid={Boolean(extraError)}
                    className={`min-h-80 flex-1 resize-none font-mono ${
                      canEditExtra ? "" : "bg-muted/50"
                    }`}
                  />
                  {extraError ? <p className="text-xs text-destructive">{extraError}</p> : null}
                </div>
              </TabsContent>
            </>
          )}
        </Tabs>
      </div>
    </div>
  );
}
