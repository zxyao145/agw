using System.Data;
using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Integrations.Contracts.ConfigurationTransfer;
using Agw.Providers.Contracts.ConfigurationTransfer;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Abstractions;
using Agw.Shared.Exceptions;
using Agw.Skills.Contracts.ConfigurationTransfer;
using Microsoft.AspNetCore.DataProtection;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

public sealed class ConfigurationTransferAppService
{
    private readonly AgentConfigurationTransfer _agents;
    private readonly IProviderTransferFacade _providers;
    private readonly IIntegrationTransferFacade _integrations;
    private readonly ISkillTransferFacade _skills;
    private readonly ITransaction _transaction;
    private readonly ICurrentUser _user;
    private readonly IApplicationLock _locks;
    private readonly IDataProtector _preview;

    public ConfigurationTransferAppService(
        AgentConfigurationTransfer agents,
        IProviderTransferFacade providers,
        IIntegrationTransferFacade integrations,
        ISkillTransferFacade skills,
        ITransaction transaction,
        ICurrentUser user,
        IApplicationLock locks,
        IDataProtectionProvider protection
    )
    {
        _agents = agents;
        _providers = providers;
        _integrations = integrations;
        _skills = skills;
        _transaction = transaction;
        _user = user;
        _locks = locks;
        _preview = protection.CreateProtector("Agw.ConfigurationTransfer.Preview.v1");
    }

    public async Task<ConfigurationTransferPreview> PreviewExportAsync(
        ExportConfigurationRequest request,
        CancellationToken cancellationToken
    ) => (await PrepareExportAsync(request, cancellationToken)).Preview;

    public async Task<byte[]> ExportAsync(ExportConfigurationRequest request, CancellationToken cancellationToken)
    {
        var (graph, preview) = await PrepareExportAsync(request, cancellationToken);
        CheckPreview(preview, request.PreviewVersion);
        return TransferPackage.Export(graph, request);
    }

    private async Task<(TransferGraph Graph, ConfigurationTransferPreview Preview)> PrepareExportAsync(
        ExportConfigurationRequest request,
        CancellationToken cancellationToken
    )
    {
        if (request.Selected is null || request.Excluded is null)
            throw new AgwException(ErrorCodes.InvalidParam);
        var graph = new TransferGraph(await InventoryAsync(cancellationToken));
        static string Token(TransferSelection item) =>
            item is null ? throw new AgwException(ErrorCodes.InvalidParam) : $"{item.Kind}/{item.Id}";
        graph.Select(request.Selected.Select(Token), request.Excluded.Select(Token), true);
        var skillIds = graph
            .Nodes.Values.Where(n => n.Kind == "Skill" && graph.Selected.Contains(n.Token))
            .Select(n => Guid.Parse(n.Key))
            .ToHashSet();
        if (skillIds.Count > 0)
        {
            var skills = await _skills.ReadSelectedAsync(skillIds, cancellationToken);
            if (skills.Count != skillIds.Count)
                throw new AgwException(ErrorCodes.ConfigurationTransferChanged);
            foreach (var entry in skills)
            {
                var node = TransferNode.FromEntry(entry);
                graph.Nodes[node.Token] = node;
            }
        }
        var items = graph
            .Nodes.Values.Select(n => new TransferPreviewItem(n.Kind, n.Key, DisplayName(n, graph))
            {
                Id = Guid.Parse(n.Key),
                Selected = graph.Selected.Contains(n.Token),
                Root = graph.Roots.Contains(n.Token),
                RequiredBy = graph.Parents(n.Token),
                Files = n.Files,
                RemoteUrl = n.RemoteUrl,
                Action = graph.Selected.Contains(n.Token) ? "export" : "skip",
                Differences = ImportPlanner.Differences(n, null),
            })
            .ToArray();
        var version = Fingerprint(
            new
            {
                User = _user.RequiredUserId,
                Roots = graph.Roots.Order(StringComparer.Ordinal),
                Nodes = graph
                    .Nodes.Values.Where(n => graph.IsRequired(n.Token))
                    .Select(n => new
                    {
                        n.Token,
                        Selected = graph.Selected.Contains(n.Token),
                        n.Data,
                    }),
            }
        );
        return (
            graph,
            new(
                _preview.Protect(version),
                graph.Selected.Count > 0 && !graph.Issues.Any(i => i.Blocking),
                false,
                items,
                graph.Issues
            )
        );
    }

    private static string DisplayName(TransferNode item, TransferGraph graph)
    {
        if (item.Kind != "ModelProvider")
            return item.Name;
        var model = graph.Nodes.GetValueOrDefault("Model/" + item.Data["modelRef"]);
        var provider = graph.Nodes.GetValueOrDefault("Provider/" + item.Data["providerRef"]);
        return $"{model?.Name} / {provider?.Name}";
    }

    internal async Task<ConfigurationImportPlan> PreviewImportAsync(
        JsonObject document,
        ImportConfigurationOptions options,
        string? password,
        Dictionary<string, string> secrets,
        CancellationToken cancellationToken
    )
    {
        var graph = TransferGraph.Parse(document, options);
        var encrypted = document.ContainsKey("encryptedSecrets");
        if (encrypted && !string.IsNullOrEmpty(password))
        {
            foreach (var (name, value) in TransferEncryption.Decrypt(document, password))
                secrets.TryAdd(name, value);
        }
        var targets = await InventoryAsync(cancellationToken);
        var snapshot = Fingerprint(targets);
        if (encrypted && string.IsNullOrEmpty(password))
            graph.Issues.Add(new("", "", "passwordRequired", "Enter the export password to verify the file."));
        if (options.ConfirmRemote && !graph.Issues.Any(i => i.Blocking))
            await ResolveRemoteSkillsAsync(graph, targets, options, cancellationToken);
        var planner = new ImportPlanner(graph, targets, options, secrets);
        planner.Build();
        if (!graph.Issues.Any(i => i.Blocking))
        {
            foreach (var group in planner.Writes.GroupBy(w => Module(w.Kind)))
            {
                try
                {
                    await group.Key.ValidateAsync(group.ToArray(), cancellationToken);
                }
                catch (AgwException ex)
                {
                    graph.Issues.Add(new(group.First().Kind, "", "invalidConfiguration", ex.Message));
                }
            }
        }
        var version = Fingerprint(
            new
            {
                snapshot,
                document,
                options = options with
                {
                    PreviewVersion = null,
                },
                user = _user.RequiredUserId,
                supplied = secrets.OrderBy(s => s.Key, StringComparer.Ordinal),
                decisions = planner.Items.Select(i => new
                {
                    i.Kind,
                    i.Key,
                    i.Action,
                    i.TargetId,
                }),
                versions = planner.Writes.Select(w => w.ContentVersion),
            }
        );
        var preview = new ConfigurationTransferPreview(
            _preview.Protect(version),
            graph.Selected.Count > 0 && !graph.Issues.Any(i => i.Blocking),
            encrypted,
            planner.Items,
            graph.Issues
        );
        return new(preview, snapshot, planner.Writes, planner.Results);
    }

    private async Task ResolveRemoteSkillsAsync(
        TransferGraph graph,
        List<TransferNode> targets,
        ImportConfigurationOptions options,
        CancellationToken token
    )
    {
        foreach (
            var source in graph.Nodes.Values.Where(n =>
                n.Kind == "Skill" && n.RemoteUrl is not null && graph.Selected.Contains(n.Token)
            )
        )
        {
            var decision = options.Decisions.FirstOrDefault(d => d is { Kind: "Skill" } && d.Key == source.Key);
            if (
                decision?.Action is "map" or "reuse"
                || targets.Any(t =>
                    t.Kind == "Skill"
                    && t.Data["kind"]?.ToString() == "Remote"
                    && (
                        JsonNode.DeepEquals(t.Data["remoteUrl"], source.Data["remoteUrl"])
                        || source.Data["name"] is not null && t.Name == source.Name
                    )
                )
            )
                continue;
            try
            {
                var lookup = new TransferWrite("Skill", Guid.CreateVersion7(), source.Data, false)
                {
                    ConfirmRemote = true,
                };
                await _skills.ValidateAsync([lookup], token);
            }
            catch (AgwException)
            {
                graph.Issues.Add(
                    new(
                        "Skill",
                        source.Key,
                        "unavailableRemote",
                        "Cannot verify the remote Skill. Exclude it or choose an existing Skill."
                    )
                );
            }
        }
    }

    internal async Task<ConfigurationImportResult> ApplyAsync(
        ConfigurationImportPlan plan,
        string? version,
        CancellationToken cancellationToken
    )
    {
        CheckPreview(plan.Preview, version);
        var batches = plan.Writes.ToLookup(w => Module(w.Kind));
        await using var definitions = await AgentDefinitionLock.AcquireScopeAsync(
            _locks,
            _user.RequiredUserId,
            cancellationToken
        );
        await using var plugins = await _integrations.AcquireAsync(batches[_integrations].ToArray(), definitions.Token);
        await using var skills = await _skills.AcquireAsync(batches[_skills].ToArray(), plugins.Token);
        var token = skills.Token;
        bool? committed = false;
        try
        {
            await _transaction.TransactionBeginAsync(IsolationLevel.Serializable, token);
            if (Fingerprint(await InventoryAsync(token)) != plan.TargetVersion)
                throw new AgwException(ErrorCodes.ConfigurationTransferChanged);
            foreach (var module in new ITransferModule[] { _providers, _integrations, _skills, _agents })
            {
                if (batches.Contains(module))
                    await module.ApplyAsync(batches[module].ToArray(), token);
            }
            // 提交结果未知时按持久化内容版本恢复目录。Check the stored revision if commit acknowledgement is lost.
            committed = null;
            await _transaction.TransactionCommitAsync(token);
            committed = true;
        }
        catch (Exception error) when (error.GetBaseException() is DbException { SqlState: "40001" })
        {
            throw new AgwException(ErrorCodes.ConfigurationTransferChanged);
        }
        finally
        {
            try
            {
                if (_transaction.HasActiveTransaction)
                    await _transaction.TransactionRollbackAsync(CancellationToken.None);
            }
            finally
            {
                await _skills.FinishAsync(committed, CancellationToken.None);
            }
        }
        return new(plan.Results, plan.Writes.Where(w => w.PendingAuthorization).Select(w => w.Id).ToArray());
    }

    private async Task<List<TransferNode>> InventoryAsync(CancellationToken cancellationToken)
    {
        _ = _user.RequiredUserId;
        var nodes = new List<TransferNode>();
        foreach (var module in new ITransferModule[] { _providers, _integrations, _skills, _agents })
        {
            var entries = await module.ReadAsync(false, cancellationToken);
            nodes.AddRange(entries.Select(TransferNode.FromEntry));
        }
        return nodes.OrderBy(n => n.Token, StringComparer.Ordinal).ToList();
    }

    private ITransferModule Module(string kind) =>
        kind switch
        {
            "Provider" or "Model" or "ModelProvider" => _providers,
            "Installation" or "Connection" => _integrations,
            "Skill" => _skills,
            "Agent" or "Agentflow" or "McpServer" => _agents,
            _ => throw new AgwException(ErrorCodes.InvalidParam),
        };

    private static string Fingerprint<T>(T data) =>
        Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(data)));

    private void CheckPreview(ConfigurationTransferPreview preview, string? version)
    {
        try
        {
            if (
                string.IsNullOrWhiteSpace(version)
                || _preview.Unprotect(version) != _preview.Unprotect(preview.PreviewVersion)
            )
                throw new AgwException(ErrorCodes.ConfigurationTransferChanged);
        }
        catch (CryptographicException)
        {
            throw new AgwException(ErrorCodes.ConfigurationTransferChanged);
        }
        if (!preview.CanApply)
            throw new AgwException(
                ErrorCodes.InvalidParam,
                preview.Issues.FirstOrDefault(i => i.Blocking)?.Message ?? "Select at least one configuration."
            );
    }
}
