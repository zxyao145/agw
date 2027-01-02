using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Behaviors;
using Agw.Agents.Definitions.Domain.Repositories;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Auth.Contracts;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Agw.Tools;
using Agw.Tools.Contracts;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

public sealed class AgentConfigurationTransfer : ITransferModule
{
    private readonly AgentAppService _agents;
    private readonly AgentflowAppService _flows;
    private readonly McpToolServerAppService _servers;
    private readonly IAgentDefinitionRepository _definitions;
    private readonly ToolRegistryService _tools;
    private readonly IUserInfoService _user;
    private readonly Dictionary<Guid, A2AEndpointSnapshot> _endpoints = [];

    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        Converters = { new JsonStringEnumConverter(allowIntegerValues: false) },
    };

    public AgentConfigurationTransfer(
        AgentAppService agents,
        AgentflowAppService flows,
        McpToolServerAppService servers,
        IAgentDefinitionRepository definitions,
        ToolRegistryService tools,
        IUserInfoService user
    )
    {
        _agents = agents;
        _flows = flows;
        _servers = servers;
        _definitions = definitions;
        _tools = tools;
        _user = user;
    }

    public async Task<IReadOnlyList<TransferEntry>> ReadAsync(bool includeFiles, CancellationToken cancellationToken)
    {
        var result = new List<TransferEntry>();
        foreach (var server in await _servers.ListMcpToolServersAsync())
        {
            result.Add(new("McpServer", server.Id, ExportServer(server)));
        }
        foreach (var agent in await _agents.ListAgentsAsync())
        {
            result.Add(new("Agent", agent.Id, ExportAgent(agent)));
        }
        foreach (var flow in await _flows.ListForTransferAsync(cancellationToken))
        {
            var revision = flow.PublishedRevision > 0 ? flow.PublishedRevision : flow.LatestRevision;
            var detail = await _flows.GetDetailAsync(flow.Id, revision, cancellationToken);
            result.Add(
                new(
                    "Agentflow",
                    flow.Id,
                    new JsonObject
                    {
                        ["name"] = flow.Name,
                        ["description"] = flow.Description,
                        ["enable"] = flow.Enable,
                        ["systemPrompt"] = flow.SystemPrompt,
                        ["published"] = flow.PublishedRevision > 0,
                        ["definition"] = AgentConfigurationTransferFlow.Export(detail.Definition),
                    }
                )
            );
        }
        return result;
    }

    public async Task ValidateAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        _endpoints.Clear();
        foreach (var write in writes)
        {
            cancellationToken.ThrowIfCancellationRequested();
            switch (write.Kind)
            {
                case "McpServer":
                    var server = ReadServer(write.Data);
                    if (write.Overwrite)
                    {
                        await PrepareServerUpdateAsync(write, server);
                    }
                    break;
                case "Agent":
                    var (agent, command) = ReadAgent(write);
                    ValidateTools(agent.Tools);
                    if (write.Overwrite)
                    {
                        var existing =
                            await _agents.GetAgentAsync(write.Id)
                            ?? throw new AgwException(ErrorCodes.ResourceNotFound);
                        EnsureSameAgent(existing, agent);
                        command = PreserveAgentSecrets(write, agent, command, existing);
                    }
                    if (command.A2AEndpoint is { } endpoint && write.ConfirmRemote)
                    {
                        _endpoints[write.Id] = await _agents.ResolveTransferEndpointAsync(
                            endpoint,
                            write.Overwrite ? write.Id : null,
                            cancellationToken
                        );
                    }
                    break;
                case "Agentflow":
                    break;
                default:
                    throw new AgwException(ErrorCodes.InvalidParam);
            }
        }
        _ = OrderFlows(writes);
    }

    public async Task ApplyAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        foreach (var write in writes.Where(write => write.Kind == "McpServer"))
        {
            var server = ReadServer(write.Data);
            server.Id = write.Id;
            if (write.Overwrite)
            {
                await PrepareServerUpdateAsync(write, server);
                _ =
                    await _servers.UpdateMcpToolServerAsync(
                        write.Id,
                        existing =>
                        {
                            existing.Name = server.Name;
                            existing.Description = server.Description;
                            existing.TransportType = server.TransportType;
                            existing.Command = server.Command;
                            existing.Arguments = server.Arguments;
                            existing.WorkingDirectory = server.WorkingDirectory;
                            existing.EnvironmentVariables = server.EnvironmentVariables;
                            existing.Url = server.Url;
                            existing.Headers = server.Headers;
                            existing.Enabled = server.Enabled;
                        },
                        _user.RequiredUserId
                    ) ?? throw new AgwException(ErrorCodes.ResourceNotFound);
            }
            else
            {
                await _servers.CreateMcpToolServerAsync(server, null, _user.RequiredUserId);
            }
        }

        var agentWrites = writes.Where(write => write.Kind == "Agent").ToArray();
        foreach (var write in agentWrites)
        {
            var (agent, command) = ReadAgent(write);
            ValidateTools(agent.Tools);
            var endpoint = command.A2AEndpoint is null
                ? null
                : _endpoints.GetValueOrDefault(write.Id)
                    ?? throw new AgwException(ErrorCodes.InvalidParam, "A2A card access requires confirmation.");
            if (write.Overwrite)
            {
                var existing =
                    await _agents.GetAgentAsync(write.Id) ?? throw new AgwException(ErrorCodes.ResourceNotFound);
                EnsureSameAgent(existing, agent);
                command = PreserveAgentSecrets(write, agent, command, existing);
                var update = UpdateCommand(agent, command);
                _ =
                    await _agents.UpdateAgentInDefinitionScopeAsync(write.Id, update, cancellationToken, endpoint)
                    ?? throw new AgwException(ErrorCodes.InvalidParam, "An agent reference is unavailable.");
                _ =
                    await _agents.UpdateAgentEnabledAsync(write.Id, agent.Enable, cancellationToken)
                    ?? throw new AgwException(ErrorCodes.ResourceNotFound);
            }
            else
            {
                _ =
                    await _agents.CreateAgentInDefinitionScopeAsync(agent, command, cancellationToken, endpoint)
                    ?? throw new AgwException(ErrorCodes.InvalidParam, "An agent reference is unavailable.");
            }
        }
        // Agent 引用可以形成环，所有 Agent 创建后再验证。Agent references may form cycles, so validate after creating them.
        foreach (var write in agentWrites)
        {
            var (agent, _) = ReadAgent(write);
            var ids = agent
                .Tools.OfType<ToolBlockValue>()
                .Select(value => value.Definition)
                .OfType<BackgroundAgentsToolBlockDefinition>()
                .SelectMany(block => block.Options.AllowedAgentIds)
                .Distinct()
                .ToArray();
            var owned = await _definitions.FilterOwnedAgentIdsAsync(ids);
            if (owned.Count != ids.Length)
            {
                throw new AgwException(ErrorCodes.InvalidParam, "A background agent is unavailable.");
            }
        }

        foreach (var write in OrderFlows(writes))
        {
            var flow = ReadFlow(write.Data);
            await _flows.SaveTransferInDefinitionScopeAsync(
                write.Id,
                write.Overwrite,
                flow.Data.Name,
                flow.Data.Description,
                flow.Data.SystemPrompt,
                flow.Data.Enable,
                flow.Data.Published,
                flow.Definition,
                cancellationToken
            );
        }
    }

    private static IReadOnlyList<TransferWrite> OrderFlows(IReadOnlyList<TransferWrite> writes)
    {
        var flows = writes.Where(write => write.Kind == "Agentflow").ToDictionary(write => write.Id);
        var visiting = new HashSet<Guid>();
        var saved = new HashSet<Guid>();
        var ordered = new List<TransferWrite>();
        foreach (var id in flows.Keys)
        {
            Visit(id);
        }
        return ordered;

        void Visit(Guid id)
        {
            if (saved.Contains(id))
            {
                return;
            }
            if (!visiting.Add(id))
            {
                throw new AgwException(ErrorCodes.AgentflowDefinitionInvalid);
            }
            var write = flows[id];
            var flow = ReadFlow(write.Data);
            if (AgentflowBehavior.Validate(flow.Data.Name, flow.Definition).Count > 0)
            {
                throw new AgwException(ErrorCodes.AgentflowDefinitionInvalid);
            }
            var nested = flow
                .Definition.Nodes.Where(node => node.Kind == AgentflowNodeKind.WorkflowAsAgent)
                .Select(node => node.RelateId)
                .Concat(
                    flow.Definition.Members.Where(member => member.Kind == AgentflowNodeKind.WorkflowAsAgent)
                        .Select(member => (Guid?)member.RelateId)
                );
            foreach (var child in nested.Where(value => value.HasValue).Select(value => value!.Value).Distinct())
            {
                if (flows.TryGetValue(child, out var nestedWrite))
                {
                    if (!ReadFlow(nestedWrite.Data).Data.Published)
                    {
                        if (!nestedWrite.Overwrite)
                        {
                            throw new AgwException(
                                ErrorCodes.AgentflowDefinitionInvalid,
                                "A nested Agentflow must be published."
                            );
                        }
                        continue;
                    }
                    Visit(child);
                }
            }
            visiting.Remove(id);
            saved.Add(id);
            ordered.Add(write);
        }
    }

    internal static JsonObject ExportServer(McpServer server) =>
        new()
        {
            ["name"] = server.Name,
            ["description"] = server.Description,
            ["transportType"] = server.TransportType,
            ["enabled"] = server.Enabled,
            ["command"] = server.Command,
            ["arguments"] = JsonSerializer.SerializeToNode(server.Arguments, Options),
            ["workingDirectory"] = server.WorkingDirectory,
            ["environmentVariables"] = ExportSecrets(server.EnvironmentVariables),
            ["url"] = server.Url,
            ["headers"] = ExportSecrets(server.Headers),
        };

    internal static JsonObject ExportAgent(Agent agent)
    {
        var tools = JsonNode.Parse(ToolValueObjectJson.Serialize(agent.Tools))!.AsArray();
        foreach (var tool in tools.Select(value => value!.AsObject()))
        {
            if (tool["definition"]?["options"] is JsonObject options && options.Remove("allowedAgentIds", out var ids))
            {
                options["allowedAgentRefs"] = ids;
            }
        }
        var extra = agent.Extra is null ? null : JsonNode.Parse(agent.Extra)?.AsObject();
        if (extra is not null)
        {
            RemoveRuntimeSettings(extra, agent.ExternalAgentKind);
            PrepareExportExtra(extra);
        }
        JsonObject? endpoint = null;
        if (agent.A2AEndpoint is { } a2a)
        {
            var credentials = A2AEndpointCredentialsJson.Deserialize(a2a.Credentials);
            endpoint = new JsonObject
            {
                ["cardUrl"] = a2a.CardUrl,
                ["credentials"] = new JsonArray(
                    credentials
                        .HeadersByOrigin.OrderBy(group => group.Key, StringComparer.Ordinal)
                        .Select(group =>
                            (JsonNode)
                                new JsonObject { ["origin"] = group.Key, ["headers"] = ExportSecrets(group.Value) }
                        )
                        .ToArray()
                ),
            };
        }
        return new JsonObject
        {
            ["name"] = agent.Name,
            ["displayName"] = agent.DisplayName,
            ["description"] = agent.Description,
            ["enable"] = agent.Enable,
            ["type"] = agent.Type.ToString(),
            ["externalAgentKind"] = agent.ExternalAgentKind.ToString(),
            ["systemPrompt"] = agent.SystemPrompt,
            ["modelProviderRef"] = agent.ModelProviderId?.ToString(),
            ["enableSummary"] = agent.EnableSummary,
            ["summaryModelProviderRef"] = agent.SummaryModelProviderId?.ToString(),
            ["reasoningEffort"] = agent.ReasoningEffort?.ToString(),
            ["responseSchema"] = agent.ResponseSchema,
            ["tools"] = tools,
            ["environmentVariables"] = ExportSecrets(agent.EnvironmentVariables),
            ["extra"] = extra,
            ["a2aEndpoint"] = endpoint,
            ["skillRefs"] = JsonSerializer.SerializeToNode(
                agent.AgentSkillRelations.Select(link => link.SkillId).Order(),
                Options
            ),
            ["mcpServerRefs"] = JsonSerializer.SerializeToNode(
                agent.AgentMcpToolServers.Select(link => link.McpToolServerId).Order(),
                Options
            ),
            ["connectionRefs"] = JsonSerializer.SerializeToNode(
                agent.AgentConnectionRelations.Select(link => link.ConnectionId).Order(),
                Options
            ),
        };
    }

    private static JsonObject ExportSecrets(IEnumerable<KeyValuePair<string, string>> values)
    {
        var result = new JsonObject();
        foreach (var (key, value) in values.OrderBy(pair => pair.Key, StringComparer.Ordinal))
        {
            result[key] = (JsonNode?)TransferSecret.Wrap(value) ?? JsonValue.Create(value);
        }
        return result;
    }

    private static void PrepareExportExtra(JsonObject extra)
    {
        foreach (var (key, value) in extra.ToArray())
        {
            if (IsSecretSetting(key) && value is JsonValue scalar && scalar.TryGetValue<string>(out var secret))
            {
                extra[key] = TransferSecret.Wrap(secret);
            }
            else if (IsSecretDictionary(key) && value is JsonObject env)
            {
                foreach (var (name, variable) in env.ToArray())
                {
                    if (variable is JsonValue)
                    {
                        env[name] = (JsonNode?)TransferSecret.Wrap(variable.GetValue<string>()) ?? JsonValue.Create("");
                    }
                }
            }
            else if (value is JsonObject child)
            {
                PrepareExportExtra(child);
            }
            else if (value is JsonArray array)
            {
                foreach (var entry in array.OfType<JsonObject>())
                    PrepareExportExtra(entry);
            }
        }
    }

    internal static bool IsSecretDictionary(string key) =>
        key[(key.LastIndexOf('.') + 1)..].ToLowerInvariant()
            is "env"
                or "environmentvariables"
                or "http_headers"
                or "headers";

    internal static bool IsSecretSetting(string key)
    {
        var last = key.LastIndexOf('.');
        if (last > 0 && IsSecretDictionary(key[..last]))
            return true;
        return key[(last + 1)..].Replace("_", "").Replace("-", "").ToLowerInvariant()
            is "apikey"
                or "authtoken"
                or "accesstoken"
                or "refreshtoken"
                or "password"
                or "clientsecret"
                or "experimentalbearertoken"
                or "bearertoken"
                or "authorization";
    }

    private static void RemoveRuntimeSettings(JsonObject extra, EngineKind kind)
    {
        var fields = kind switch
        {
            EngineKind.Codex => new[] { "threadId", "isResume", "onThreadStartedAsync", "chatHistoryProvider" },
            EngineKind.Pi => ["sessionId", "isResume"],
            _ => [],
        };
        foreach (var key in extra.Select(pair => pair.Key).ToArray())
        {
            if (fields.Contains(key, StringComparer.OrdinalIgnoreCase))
            {
                extra.Remove(key);
            }
        }
    }

    private void ValidateTools(IEnumerable<ToolValueObject> tools)
    {
        foreach (var tool in tools)
        {
            var name = tool.GetDefinitionName();
            var info = _tools.GetTool(name);
            var kind = tool is ToolBlockValue ? ToolCatalogItemKind.ToolBlock : ToolCatalogItemKind.Tool;
            if (
                info is null
                || info.Kind != kind
                || !info.Scopes.HasFlag(ToolScope.Agent)
                || tool is ToolValue { Definition: ExtensionToolDefinition } && info.RequiredPermission is null
            )
            {
                throw new AgwException(ErrorCodes.InvalidParam, $"Agent tool '{name}' is unavailable.");
            }
        }
    }

    private static void EnsureSameAgent(Agent existing, Agent incoming)
    {
        if (
            existing.Name != incoming.Name
            || existing.Type != incoming.Type
            || existing.ExternalAgentKind != incoming.ExternalAgentKind
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam, "An existing agent's name and type cannot be changed.");
        }
    }

    private async Task PrepareServerUpdateAsync(TransferWrite write, McpServer server)
    {
        var existing =
            await _servers.GetMcpToolServerAsync(write.Id) ?? throw new AgwException(ErrorCodes.ResourceNotFound);
        var sameScope =
            existing.TransportType == server.TransportType
            && existing.Url == server.Url
            && existing.Command == server.Command
            && existing.WorkingDirectory == server.WorkingDirectory
            && existing.Arguments.SequenceEqual(server.Arguments);
        server.Headers = MergeSecrets(existing.Headers, server.Headers, write.Data.ContainsKey("headers"), sameScope);
        server.EnvironmentVariables = MergeSecrets(
            existing.EnvironmentVariables,
            server.EnvironmentVariables,
            write.Data.ContainsKey("environmentVariables"),
            sameScope
        );
    }

    internal static Dictionary<string, string> MergeSecrets(
        Dictionary<string, string> existing,
        Dictionary<string, string> incoming,
        bool specified,
        bool sameScope
    )
    {
        if (specified && incoming.Count == 0)
        {
            return incoming;
        }
        var result = new Dictionary<string, string>(incoming, StringComparer.Ordinal);
        foreach (var (name, value) in existing)
        {
            if (result.ContainsKey(name))
            {
                continue;
            }
            if (!sameScope)
            {
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Provide credentials again for the changed service or command."
                );
            }
            result.Add(name, value);
        }
        return result;
    }

    internal static AgentCreateCommand PreserveAgentSecrets(
        TransferWrite write,
        Agent incoming,
        AgentCreateCommand command,
        Agent existing
    )
    {
        var preserveExtra = !write.Data.ContainsKey("extra") || incoming.Extra is null;
        if (preserveExtra)
        {
            incoming.Extra = existing.Extra;
        }
        var sameScope =
            incoming.ModelProviderId == existing.ModelProviderId
            && JsonNode.DeepEquals(AgentCredentialScope(incoming.Extra), AgentCredentialScope(existing.Extra));
        if (
            preserveExtra
            && !sameScope
            && existing.Extra is { } previousExtra
            && MergeExtraSecrets(JsonNode.Parse(previousExtra)!.AsObject(), new JsonObject())
        )
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "Provide credentials again for the changed service or command."
            );
        }
        incoming.EnvironmentVariables = MergeSecrets(
            existing.EnvironmentVariables,
            incoming.EnvironmentVariables,
            write.Data.ContainsKey("environmentVariables"),
            sameScope
        );
        if (write.Data.ContainsKey("extra") && existing.Extra is { } oldExtra && incoming.Extra is { } newExtra)
        {
            var previous = JsonNode.Parse(oldExtra)!.AsObject();
            var next = JsonNode.Parse(newExtra)!.AsObject();
            var merged = MergeExtraSecrets(previous, next);
            if (merged && !sameScope)
            {
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Provide credentials again for the changed service or command."
                );
            }
            incoming.Extra = next.ToJsonString();
        }
        if (command.A2AEndpoint is { } endpoint && existing.A2AEndpoint is { } saved)
        {
            if (endpoint.Credentials is null && endpoint.CardUrl != saved.CardUrl && saved.Credentials.Count > 0)
            {
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Provide A2A credentials again for the changed card URL."
                );
            }
            if (endpoint.CardUrl == saved.CardUrl && endpoint.Credentials is { Count: > 0 })
            {
                var stored = A2AEndpointCredentialsJson.Deserialize(saved.Credentials);
                var provided = A2AEndpointRules.ResolveCredentials(stored, endpoint.Credentials);
                var groups = stored.HeadersByOrigin.ToDictionary(
                    pair => pair.Key,
                    pair => new Dictionary<string, string>(pair.Value, StringComparer.OrdinalIgnoreCase),
                    StringComparer.Ordinal
                );
                foreach (var (origin, headers) in provided.HeadersByOrigin)
                {
                    if (!groups.TryGetValue(origin, out var current))
                    {
                        groups[origin] = current = new(StringComparer.OrdinalIgnoreCase);
                    }
                    foreach (var (name, value) in headers)
                    {
                        current[name] = value;
                    }
                }
                command = new AgentCreateCommand
                {
                    McpToolServerIds = command.McpToolServerIds,
                    SkillIds = command.SkillIds,
                    ConnectionIds = command.ConnectionIds,
                    A2AEndpoint = endpoint with
                    {
                        Credentials = groups
                            .Select(pair => new A2AOriginCredentialsInput(
                                pair.Key,
                                pair.Value.ToDictionary(header => header.Key, header => (string?)header.Value)
                            ))
                            .ToArray(),
                    },
                };
            }
        }
        return command;
    }

    private static JsonObject AgentCredentialScope(string? extra)
    {
        var scope = new JsonObject();
        if (extra is null)
        {
            return scope;
        }
        var source = JsonNode.Parse(extra)!.AsObject();
        foreach (var (key, value) in source)
        {
            var normalized = key.ToLowerInvariant();
            if (
                normalized
                is "command"
                    or "args"
                    or "registry"
                    or "authmethodid"
                    or "baseurl"
                    or "clipath"
                    or "workingdirectory"
            )
            {
                scope[normalized] = value?.DeepClone();
            }
            else if (normalized is "codexoptions" or "threadoptions" or "globaloptions" or "sessionoptions")
            {
                if (value is JsonObject options)
                {
                    var selected = new JsonObject();
                    foreach (var (field, setting) in options)
                    {
                        var name = field.ToLowerInvariant();
                        if (
                            name
                            is "codexpathoverride"
                                or "baseurl"
                                or "workingdirectory"
                                or "pipathoverride"
                                or "provider"
                                or "model"
                                or "config"
                        )
                        {
                            selected[name] = name == "config" ? ScopeConfig(setting) : setting?.DeepClone();
                        }
                    }
                    if (selected.Count > 0)
                    {
                        scope[normalized] = selected;
                    }
                }
            }
        }
        return scope;
    }

    private static JsonNode? ScopeConfig(JsonNode? node)
    {
        if (node is JsonObject obj)
        {
            var result = new JsonObject();
            foreach (var (key, value) in obj)
            {
                if (
                    !IsSecretSetting(key)
                    && !key.Equals("env", StringComparison.OrdinalIgnoreCase)
                    && !key.Equals("environmentVariables", StringComparison.OrdinalIgnoreCase)
                )
                {
                    result[key] = ScopeConfig(value);
                }
            }
            return result;
        }
        if (node is JsonArray array)
        {
            return new JsonArray(array.Select(ScopeConfig).ToArray());
        }
        return node?.DeepClone();
    }

    private static bool MergeExtraSecrets(JsonObject previous, JsonObject next)
    {
        var merged = false;
        foreach (var (key, value) in previous)
        {
            var matchingKeys = next.Select(pair => pair.Key)
                .Where(name => name.Equals(key, StringComparison.OrdinalIgnoreCase))
                .ToArray();
            if (matchingKeys.Length > 1)
            {
                throw new AgwException(ErrorCodes.InvalidParam, "Duplicate external agent setting.");
            }
            var nextKey = matchingKeys.FirstOrDefault() ?? key;
            if (IsSecretSetting(key) && value is not null)
            {
                if (next[nextKey] is null)
                {
                    next[nextKey] = value.DeepClone();
                    merged = true;
                }
            }
            else if (IsSecretDictionary(key) && value is JsonObject env)
            {
                if (!next.ContainsKey(nextKey) || next[nextKey] is null)
                {
                    next[nextKey] = env.DeepClone();
                    merged |= env.Count > 0;
                }
                else if (next[nextKey] is JsonObject supplied && supplied.Count > 0)
                {
                    foreach (var (name, secret) in env)
                    {
                        if (!supplied.ContainsKey(name))
                        {
                            supplied[name] = secret?.DeepClone();
                            merged = true;
                        }
                    }
                }
            }
            else if (value is JsonObject oldChild)
            {
                if (next[nextKey] is JsonObject newChild)
                {
                    merged |= MergeExtraSecrets(oldChild, newChild);
                }
                else if (!next.ContainsKey(nextKey) || next[nextKey] is null)
                {
                    var child = new JsonObject();
                    if (MergeExtraSecrets(oldChild, child))
                    {
                        next[nextKey] = child;
                        merged = true;
                    }
                }
            }
        }
        return merged;
    }

    private static AgentUpdateCommand UpdateCommand(Agent agent, AgentCreateCommand command)
    {
        var fields = new List<AgentUpdateField>
        {
            AgentUpdateField.DisplayName,
            AgentUpdateField.Description,
            AgentUpdateField.ResponseSchema,
        };
        if (agent.Type == AgentType.System)
        {
            fields.AddRange([
                AgentUpdateField.SystemPrompt,
                AgentUpdateField.ModelProviderId,
                AgentUpdateField.Tools,
                AgentUpdateField.McpToolServerIds,
                AgentUpdateField.SkillIds,
                AgentUpdateField.ConnectionIds,
                AgentUpdateField.EnvironmentVariables,
                AgentUpdateField.EnableSummary,
                AgentUpdateField.SummaryModelProviderId,
                AgentUpdateField.ReasoningEffort,
            ]);
        }
        else if (command.A2AEndpoint is not null)
        {
            fields.Add(AgentUpdateField.A2AEndpoint);
        }
        else
        {
            fields.AddRange([
                AgentUpdateField.ModelProviderId,
                AgentUpdateField.Extra,
                AgentUpdateField.EnvironmentVariables,
            ]);
        }
        return new AgentUpdateCommand(
            agent.DisplayName,
            agent.Description,
            agent.SystemPrompt,
            agent.ModelProviderId,
            agent.Tools,
            command.McpToolServerIds?.ToList(),
            command.SkillIds?.ToList(),
            command.ConnectionIds?.ToList(),
            agent.Extra,
            agent.EnvironmentVariables,
            agent.EnableSummary,
            agent.SummaryModelProviderId,
            agent.ResponseSchema,
            agent.ReasoningEffort,
            fields
        )
        {
            A2AEndpoint = command.A2AEndpoint,
        };
    }

    internal static McpServer ReadServer(JsonObject data)
    {
        var value = Deserialize<ServerData>(data);
        if (
            string.IsNullOrWhiteSpace(value.Name)
            || value.Arguments is null
            || value.EnvironmentVariables is null
            || value.Headers is null
            || value.TransportType is not ("stdio" or "http" or "sse")
            || value.TransportType == "stdio" && string.IsNullOrWhiteSpace(value.Command)
            || value.TransportType != "stdio" && string.IsNullOrWhiteSpace(value.Url)
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid MCP server configuration.");
        }
        return new McpServer
        {
            Name = value.Name,
            Description = value.Description,
            TransportType = value.TransportType,
            Enabled = value.Enabled,
            Command = value.Command,
            Arguments = value.Arguments,
            WorkingDirectory = value.WorkingDirectory,
            EnvironmentVariables = value.EnvironmentVariables,
            Url = value.Url,
            Headers = value.Headers,
        };
    }

    internal static (Agent Agent, AgentCreateCommand Command) ReadAgent(TransferWrite write)
    {
        var data = (JsonObject)write.Data.DeepClone();
        if (data["tools"] is JsonArray tools)
        {
            foreach (var item in tools)
            {
                if (item is not JsonObject tool)
                {
                    throw new AgwException(ErrorCodes.InvalidParam, "Invalid agent tools.");
                }
                if (
                    tool["definition"] is JsonObject definition
                    && definition["options"] is JsonObject options
                    && options.Remove("allowedAgentRefs", out var ids)
                )
                {
                    if (options.ContainsKey("allowedAgentIds"))
                    {
                        throw new AgwException(ErrorCodes.InvalidParam);
                    }
                    options["allowedAgentIds"] = ids;
                }
                else if (
                    tool["definition"] is JsonObject existingDefinition
                    && existingDefinition["options"] is JsonObject existingOptions
                    && existingOptions.ContainsKey("allowedAgentIds")
                )
                {
                    throw new AgwException(ErrorCodes.InvalidParam, "Use allowedAgentRefs for agent references.");
                }
            }
        }
        var value = Deserialize<AgentData>(data);
        if (
            value.ExternalAgentKind is EngineKind.Codex or EngineKind.Pi
            && value.Extra is { } extra
            && extra.Any(pair =>
                pair.Key.Equals("threadId", StringComparison.OrdinalIgnoreCase)
                || pair.Key.Equals("sessionId", StringComparison.OrdinalIgnoreCase)
                || pair.Key.Equals("isResume", StringComparison.OrdinalIgnoreCase)
                || pair.Key.Equals("onThreadStartedAsync", StringComparison.OrdinalIgnoreCase)
                || pair.Key.Equals("chatHistoryProvider", StringComparison.OrdinalIgnoreCase)
            )
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam, "External agent runtime state cannot be imported.");
        }
        List<ToolValueObject> toolValues;
        try
        {
            toolValues = ToolValueObjectJson.Deserialize(value.Tools?.ToJsonString());
        }
        catch (JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid agent tools.");
        }
        if (
            string.IsNullOrWhiteSpace(value.Name)
            || value.DisplayName is null
            || value.Description is null
            || value.SystemPrompt is null
            || value.EnvironmentVariables is null
            || value.SkillRefs is null
            || value.McpServerRefs is null
            || value.ConnectionRefs is null
            || value.Type == AgentType.External
                && (
                    toolValues.Count > 0
                    || value.SkillRefs.Count > 0
                    || value.McpServerRefs.Count > 0
                    || value.ConnectionRefs.Count > 0
                )
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid agent configuration.");
        }
        var agent = new Agent
        {
            Id = write.Id,
            Name = value.Name,
            DisplayName = value.DisplayName,
            Description = value.Description,
            Enable = value.Enable,
            Type = value.Type,
            ExternalAgentKind = value.ExternalAgentKind,
            SystemPrompt = value.SystemPrompt,
            ModelProviderId = value.ModelProviderRef,
            EnableSummary = value.EnableSummary,
            SummaryModelProviderId = value.SummaryModelProviderRef,
            ReasoningEffort = value.ReasoningEffort,
            ResponseSchema = value.ResponseSchema,
            Tools = toolValues,
            EnvironmentVariables = value.EnvironmentVariables,
            Extra = value.Extra?.ToJsonString(),
        };
        if (value.A2aEndpoint?.Credentials?.Any(group => group is null || group.Headers is null) == true)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid A2A credentials.");
        }
        var endpoint = value.A2aEndpoint is null
            ? null
            : new A2AEndpointInput(
                value.A2aEndpoint.CardUrl,
                value
                    .A2aEndpoint.Credentials?.Select(group => new A2AOriginCredentialsInput(
                        group.Origin,
                        group.Headers.ToDictionary(pair => pair.Key, pair => (string?)pair.Value)
                    ))
                    .ToArray()
            );
        new Agw.Agents.Definitions.Domain.Behaviors.AgentBehavior(agent).EnsureA2AEndpointInput(endpoint);
        return (
            agent,
            new AgentCreateCommand
            {
                McpToolServerIds = value.McpServerRefs,
                SkillIds = value.SkillRefs,
                ConnectionIds = value.ConnectionRefs,
                A2AEndpoint = endpoint,
            }
        );
    }

    private static (FlowData Data, Agw.Agents.Definitions.Domain.ValueObjects.AgentflowDefinition Definition) ReadFlow(
        JsonObject data
    )
    {
        var value = Deserialize<FlowData>(data);
        if (string.IsNullOrWhiteSpace(value.Name) || value.SystemPrompt is null || value.Definition is null)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid Agentflow configuration.");
        }
        return (value, AgentConfigurationTransferFlow.Import(value.Definition));
    }

    private static T Deserialize<T>(JsonObject data)
    {
        try
        {
            return data.Deserialize<T>(Options) ?? throw new AgwException(ErrorCodes.InvalidParam);
        }
        catch (JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid configuration transfer data.");
        }
    }

    private sealed record ServerData
    {
        public string Name { get; init; } = "";
        public string? Description { get; init; }
        public string TransportType { get; init; } = "stdio";
        public bool Enabled { get; init; } = true;
        public string? Command { get; init; }
        public List<string> Arguments { get; init; } = [];
        public string? WorkingDirectory { get; init; }
        public Dictionary<string, string> EnvironmentVariables { get; init; } = [];
        public string? Url { get; init; }
        public Dictionary<string, string> Headers { get; init; } = [];
    }

    private sealed record AgentData
    {
        public string Name { get; init; } = "";
        public string DisplayName { get; init; } = "";
        public string Description { get; init; } = "";
        public bool Enable { get; init; } = true;
        public AgentType Type { get; init; } = AgentType.System;
        public EngineKind ExternalAgentKind { get; init; } = EngineKind.Maf;
        public string SystemPrompt { get; init; } = "";
        public Guid? ModelProviderRef { get; init; }
        public bool EnableSummary { get; init; }
        public Guid? SummaryModelProviderRef { get; init; }
        public AgentReasoningEffort? ReasoningEffort { get; init; }
        public string? ResponseSchema { get; init; }
        public JsonArray? Tools { get; init; }
        public Dictionary<string, string> EnvironmentVariables { get; init; } = [];
        public JsonObject? Extra { get; init; }
        public List<Guid> SkillRefs { get; init; } = [];
        public List<Guid> McpServerRefs { get; init; } = [];
        public List<Guid> ConnectionRefs { get; init; } = [];
        public EndpointData? A2aEndpoint { get; init; }
    }

    private sealed record EndpointData(string CardUrl, List<OriginData>? Credentials);

    private sealed record OriginData(string Origin, Dictionary<string, string> Headers);

    private sealed record FlowData
    {
        public string Name { get; init; } = "";
        public string? Description { get; init; }
        public bool Enable { get; init; } = true;
        public string SystemPrompt { get; init; } = "";
        public bool Published { get; init; }
        public required JsonObject Definition { get; init; }
    }
}
