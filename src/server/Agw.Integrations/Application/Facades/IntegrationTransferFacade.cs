using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Auth.Contracts;
using Agw.Integrations.Application.Management;
using Agw.Integrations.Application.Persistence;
using Agw.Integrations.Application.Plugins;
using Agw.Integrations.Contracts.ConfigurationTransfer;
using Agw.Integrations.Contracts.Management;
using Agw.Integrations.Contracts.Plugins;
using Agw.Integrations.Domain.Behaviors;
using Agw.Integrations.Domain.Plugins;
using Agw.Integrations.Domain.Services;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Integrations.Application.Facades;

public sealed class IntegrationTransferFacade : IIntegrationTransferFacade
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    };

    private readonly IIntegrationsDbContext _dbContext;
    private readonly IPluginCatalog _plugins;
    private readonly IUserInfoService _userInfo;
    private readonly IntegrationMutationCoordinator _mutations;
    private readonly PluginInstallationReadinessDomainService _readiness;
    private readonly TimeProvider _timeProvider;

    public IntegrationTransferFacade(
        IIntegrationsDbContext dbContext,
        IPluginCatalog plugins,
        IUserInfoService userInfo,
        IntegrationMutationCoordinator mutations,
        PluginInstallationReadinessDomainService readiness,
        TimeProvider timeProvider
    )
    {
        _dbContext = dbContext;
        _plugins = plugins;
        _userInfo = userInfo;
        _mutations = mutations;
        _readiness = readiness;
        _timeProvider = timeProvider;
    }

    public async Task<IReadOnlyList<TransferEntry>> ReadAsync(bool includeFiles, CancellationToken cancellationToken)
    {
        var owner = _userInfo.RequiredUserId;
        var installations = await _dbContext
            .PluginInstallations.AsNoTracking()
            .Include(i => i.Credentials)
            .Where(i => i.CreateBy == owner)
            .ToListAsync(cancellationToken);
        var connections = await _dbContext
            .Connections.AsNoTracking()
            .Include(c => c.Credentials)
            .Where(c => c.CreateBy == owner)
            .ToListAsync(cancellationToken);
        var entries = new List<TransferEntry>();
        foreach (var installation in installations)
        {
            var scopes = ReadScopes(installation);
            if (scopes.Count == 0)
            {
                var fallback = _plugins
                    .Find(installation.PluginId)
                    ?.Connectors.SelectMany(c => c.AuthSchemes.Select(a => new ScopeKey(c.Id, a.Id)))
                    .FirstOrDefault();
                scopes.Add(fallback ?? new ScopeKey(string.Empty, string.Empty), new ScopeValues());
            }
            var ordered = scopes
                .OrderBy(s => s.Key.ConnectorId, StringComparer.Ordinal)
                .ThenBy(s => s.Key.AuthSchemeId, StringComparer.Ordinal)
                .ToArray();
            var data = ScopeJson(ordered[0].Key, ordered[0].Value);
            data["pluginId"] = installation.PluginId;
            data["enabled"] = installation.Enabled;
            if (ordered.Length > 1)
            {
                var additional = new JsonArray();
                foreach (var scope in ordered.Skip(1))
                    additional.Add(ScopeJson(scope.Key, scope.Value));
                data["additionalScopes"] = additional;
            }
            entries.Add(new TransferEntry("Installation", installation.Id, data));
        }
        var installationByPlugin = installations.ToDictionary(i => i.PluginId, StringComparer.OrdinalIgnoreCase);
        foreach (var connection in connections)
        {
            var storedConfiguration = IntegrationConfigurationCodec.Read(connection.ConfigurationJson);
            IntegrationDefinitionResolver.TryResolve(
                _plugins,
                connection.PluginId,
                connection.ConnectorId,
                connection.AuthSchemeId,
                out var definition
            );
            var configuration = new Dictionary<string, string?>();
            var secrets = new JsonObject();
            foreach (var (field, value) in storedConfiguration.OrderBy(pair => pair.Key, StringComparer.Ordinal))
            {
                if (IsPublicField(definition?.AuthScheme.ConnectionFields, field))
                    configuration[field] = value;
                else
                    secrets[field] = TransferSecret.Wrap(value);
            }
            foreach (
                var credential in connection
                    .Credentials.Where(c => c.Slot.StartsWith("field:", StringComparison.Ordinal))
                    .OrderBy(c => c.Slot, StringComparer.Ordinal)
            )
                secrets[credential.Slot["field:".Length..]] = TransferSecret.Wrap(credential.Value);
            var data = new JsonObject
            {
                ["pluginId"] = connection.PluginId,
                ["connectorId"] = connection.ConnectorId,
                ["authSchemeId"] = connection.AuthSchemeId,
                ["alias"] = connection.Alias,
                ["displayName"] = connection.DisplayName,
                ["enabled"] = connection.Enabled,
                ["configuration"] = JsonSerializer.SerializeToNode(configuration),
                ["secrets"] = secrets,
            };
            if (
                installationByPlugin.TryGetValue(connection.PluginId, out var installation)
                && (definition == null || definition.AuthScheme.InstallationFields.Count > 0)
            )
                data["installationRef"] = installation.Id.ToString();
            entries.Add(new TransferEntry("Connection", connection.Id, data));
        }
        return entries;
    }

    public async Task<ITransferLockScope> AcquireAsync(
        IReadOnlyList<TransferWrite> writes,
        CancellationToken cancellationToken
    )
    {
        var plugins = writes
            .Select(write =>
            {
                var item = write.Kind switch
                {
                    "Installation" => (PluginData)Parse<InstallationData>(write.Data),
                    "Connection" => Parse<ConnectionData>(write.Data),
                    _ => throw new AgwException(ErrorCodes.InvalidParam),
                };
                return IntegrationDefinitionResolver
                    .Resolve(_plugins, item.PluginId, item.ConnectorId, item.AuthSchemeId)
                    .Plugin.Id;
            })
            .Distinct(StringComparer.Ordinal)
            .Order(StringComparer.Ordinal)
            .ToArray();
        var scopes = new List<ApplicationLockScope>();
        try
        {
            foreach (var plugin in plugins)
                scopes.Add(
                    await _mutations.AcquirePluginAsync(
                        plugin,
                        scopes.Count == 0 ? cancellationToken : scopes[^1].Token
                    )
                );
            return new IntegrationTransferLockScope(scopes, cancellationToken);
        }
        catch
        {
            for (var i = scopes.Count - 1; i >= 0; i--)
                await scopes[i].DisposeAsync();
            throw;
        }
    }

    public async Task ValidateAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        var owner = _userInfo.RequiredUserId;
        var installations = await _dbContext
            .PluginInstallations.AsNoTracking()
            .Include(i => i.Credentials)
            .Where(i => i.CreateBy == owner)
            .ToDictionaryAsync(i => i.Id, cancellationToken);
        var connections = await _dbContext
            .Connections.AsNoTracking()
            .Include(c => c.Credentials)
            .Where(c => c.CreateBy == owner)
            .ToDictionaryAsync(c => c.Id, cancellationToken);
        if (
            writes.Select(w => (w.Kind, w.Id)).Distinct().Count() != writes.Count
            || writes.Any(w => w.Id == Guid.Empty)
        )
            throw new AgwException(ErrorCodes.InvalidParam);
        var pluginById = installations.ToDictionary(p => p.Key, p => p.Value.PluginId, EqualityComparer<Guid>.Default);
        var aliases = connections.ToDictionary(p => p.Key, p => p.Value.Alias);

        foreach (var write in writes.Where(w => w.Kind == "Installation"))
        {
            var input = Parse<InstallationData>(write.Data);
            var definition = IntegrationDefinitionResolver.Resolve(
                _plugins,
                input.PluginId,
                input.ConnectorId,
                input.AuthSchemeId
            );
            if (
                write.Overwrite != installations.TryGetValue(write.Id, out var existing)
                || (existing != null && existing.PluginId != definition.Plugin.Id)
                || pluginById.Any(p =>
                    p.Key != write.Id
                    && string.Equals(p.Value, definition.Plugin.Id, StringComparison.OrdinalIgnoreCase)
                )
            )
                throw new AgwException(ErrorCodes.IntegrationConfigurationInvalid);
            pluginById[write.Id] = definition.Plugin.Id;
            ValidateInstallation(input, existing);
        }
        foreach (var write in writes.Where(w => w.Kind == "Connection"))
        {
            var input = Parse<ConnectionData>(write.Data);
            var definition = IntegrationDefinitionResolver.Resolve(
                _plugins,
                input.PluginId,
                input.ConnectorId,
                input.AuthSchemeId
            );
            if (write.Overwrite != connections.TryGetValue(write.Id, out var existing))
                throw new AgwException(ErrorCodes.ConnectionNotFound);
            var alias = ConnectionBehavior.NormalizeAlias(input.Alias);
            if (aliases.Any(p => p.Key != write.Id && p.Value == alias))
                throw new AgwException(ErrorCodes.ConnectionAliasAlreadyExists);
            aliases[write.Id] = alias;
            if (
                (
                    input.InstallationRef.HasValue
                    && (
                        !pluginById.TryGetValue(input.InstallationRef.Value, out var plugin)
                        || plugin != definition.Plugin.Id
                    )
                ) || (!input.InstallationRef.HasValue && definition.AuthScheme.InstallationFields.Count > 0)
            )
                throw new AgwException(ErrorCodes.IntegrationConfigurationInvalid);
            var candidate =
                existing == null
                    ? new Connection()
                    : new Connection
                    {
                        PluginId = existing.PluginId,
                        ConnectorId = existing.ConnectorId,
                        AuthSchemeId = existing.AuthSchemeId,
                        Alias = existing.Alias,
                    };
            var behavior = new ConnectionBehavior(candidate);
            if (existing == null)
                behavior.Create(definition, alias, input.DisplayName, input.Enabled);
            else
                behavior.Update(definition, alias, input.DisplayName, input.Enabled);
            ValidateConnectionInput(input, definition, existing);
        }
        if (writes.Any(w => w.Kind != "Installation" && w.Kind != "Connection"))
            throw new AgwException(ErrorCodes.InvalidParam);
    }

    public async Task ApplyAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        await ValidateAsync(writes, cancellationToken);
        var owner = _userInfo.RequiredUserId;
        var now = _timeProvider.GetUtcNow();
        foreach (var write in writes.Where(w => w.Kind == "Installation"))
        {
            var input = Parse<InstallationData>(write.Data);
            var installation = write.Overwrite
                ? await _dbContext
                    .PluginInstallations.Include(i => i.Credentials)
                    .SingleAsync(i => i.Id == write.Id && i.CreateBy == owner, cancellationToken)
                : new PluginInstallation
                {
                    Id = write.Id,
                    PluginId = IntegrationDefinitionResolver
                        .Resolve(_plugins, input.PluginId, input.ConnectorId, input.AuthSchemeId)
                        .Plugin.Id,
                    CreateBy = owner,
                    CreateTime = now,
                };
            var scopes = ValidateInstallation(input, installation);
            installation.Enabled = input.Enabled;
            if (write.Overwrite)
            {
                installation.UpdateBy = owner;
                installation.UpdateTime = now;
            }
            else
                _dbContext.PluginInstallations.Add(installation);
            var allConfiguration = IntegrationConfigurationCodec.Read(installation.ConfigurationJson);
            foreach (var (definition, validated) in scopes)
            {
                IntegrationConfigurationCodec.ReplaceInstallationScope(
                    allConfiguration,
                    definition.Connector.Id,
                    definition.AuthScheme.Id,
                    definition
                        .AuthScheme.InstallationFields.Where(f => f.Type != FormFieldType.Secret)
                        .Select(f => f.Id)
                        .ToArray(),
                    validated.Configuration
                );
                new PluginInstallationBehavior(installation).ApplySecretUpdates(
                    definition,
                    validated.SecretsToSet,
                    validated.ClearedSecretFieldIds,
                    owner,
                    now
                );
            }
            installation.ConfigurationJson = IntegrationConfigurationCodec.Write(allConfiguration);
            await _dbContext.SaveChangesAsync(cancellationToken);
            foreach (var (definition, validated) in scopes)
            {
                var affected = await _readiness.ResetAffectedConnectionsAsync(
                    installation,
                    definition,
                    validated.Configuration,
                    cancellationToken
                );
                foreach (var connection in affected)
                {
                    connection.UpdateBy = owner;
                    connection.UpdateTime = now;
                }
            }
        }
        await _dbContext.SaveChangesAsync(cancellationToken);

        foreach (var write in writes.Where(w => w.Kind == "Connection"))
        {
            var input = Parse<ConnectionData>(write.Data);
            var definition = IntegrationDefinitionResolver.Resolve(
                _plugins,
                input.PluginId,
                input.ConnectorId,
                input.AuthSchemeId
            );
            var connection = write.Overwrite
                ? await _dbContext
                    .Connections.Include(c => c.Credentials)
                    .SingleAsync(c => c.Id == write.Id && c.CreateBy == owner, cancellationToken)
                : new Connection
                {
                    Id = write.Id,
                    CreateBy = owner,
                    CreateTime = now,
                };
            var validated = ValidateConnectionInput(input, definition, write.Overwrite ? connection : null);
            var behavior = new ConnectionBehavior(connection);
            if (write.Overwrite)
            {
                behavior.Update(definition, input.Alias, input.DisplayName, input.Enabled);
                behavior.CancelPendingAuthorization();
                connection.LastValidatedAtUtc = null;
                connection.ValidationMetadataJson = null;
                connection.UpdateBy = owner;
                connection.UpdateTime = now;
            }
            else
            {
                behavior.Create(definition, input.Alias, input.DisplayName, input.Enabled);
                _dbContext.Connections.Add(connection);
            }
            connection.ConfigurationJson = IntegrationConfigurationCodec.Write(validated.Configuration);
            behavior.ApplySecretUpdates(validated.SecretsToSet, validated.ClearedSecretFieldIds, owner, now);
            var (configured, _) = await _readiness.ResolveInstallationAsync(definition, cancellationToken);
            behavior.ApplyConfigurationStatus(configured, definition.AuthScheme.Type);
            write.PendingAuthorization = connection.Status == ConnectionStatus.PendingAuthorization;
        }
        await _dbContext.SaveChangesAsync(cancellationToken);
    }

    private List<(ResolvedIntegrationDefinition Definition, ValidatedIntegrationInput Input)> ValidateInstallation(
        InstallationData input,
        PluginInstallation? existing
    )
    {
        var scopes = new List<ScopeData> { input };
        if (input.AdditionalScopes != null)
        {
            if (input.AdditionalScopes.Any(scope => scope == null))
                throw new AgwException(ErrorCodes.IntegrationConfigurationInvalid);
            scopes.AddRange(input.AdditionalScopes);
        }
        var seen = new HashSet<(string, string)>();
        var result = new List<(ResolvedIntegrationDefinition, ValidatedIntegrationInput)>();
        var all = IntegrationConfigurationCodec.Read(existing?.ConfigurationJson);
        foreach (var scope in scopes)
        {
            var definition = IntegrationDefinitionResolver.Resolve(
                _plugins,
                input.PluginId,
                scope.ConnectorId,
                scope.AuthSchemeId
            );
            var connector = definition.Connector.Id;
            var auth = definition.AuthScheme.Id;
            if (!seen.Add((connector.ToLowerInvariant(), auth.ToLowerInvariant())))
                throw new AgwException(ErrorCodes.IntegrationConfigurationInvalid);
            var fields = definition.AuthScheme.InstallationFields;
            var previous = IntegrationConfigurationCodec.ReadInstallationScope(
                all,
                connector,
                auth,
                fields.Where(f => f.Type != FormFieldType.Secret).Select(f => f.Id).ToArray()
            );
            var slots = existing?.Credentials.Select(c => c.Slot).ToArray() ?? [];
            var validated = ValidateInput(
                fields,
                scope.Configuration,
                scope.Secrets,
                previous,
                slots,
                id => IntegrationCredentialSlots.InstallationField(connector, auth, id),
                !input.Enabled
            );
            result.Add((definition, validated));
        }
        return result;
    }

    private static ValidatedIntegrationInput ValidateConnectionInput(
        ConnectionData input,
        ResolvedIntegrationDefinition definition,
        Connection? existing
    ) =>
        ValidateInput(
            definition.AuthScheme.ConnectionFields,
            input.Configuration,
            input.Secrets,
            IntegrationConfigurationCodec.Read(existing?.ConfigurationJson),
            existing?.Credentials.Select(c => c.Slot).ToArray() ?? [],
            IntegrationCredentialSlots.ConnectionField,
            false
        );

    private static ValidatedIntegrationInput ValidateInput(
        IReadOnlyList<FormFieldDefinition> fields,
        Dictionary<string, string?>? configuration,
        Dictionary<string, string?>? secrets,
        IReadOnlyDictionary<string, string?> previousConfiguration,
        IReadOnlyCollection<string> slots,
        Func<string, string> slotFactory,
        bool allowMissingRequiredFields
    )
    {
        if (
            configuration?.Keys.Distinct(StringComparer.OrdinalIgnoreCase).Count() != configuration?.Count
            || secrets?.Keys.Distinct(StringComparer.OrdinalIgnoreCase).Count() != secrets?.Count
        )
            throw new AgwException(ErrorCodes.IntegrationConfigurationInvalid);
        var config = new Dictionary<string, string?>(configuration ?? [], StringComparer.OrdinalIgnoreCase);
        var updates = new Dictionary<string, SecretFieldUpdateRequest>(StringComparer.OrdinalIgnoreCase);
        foreach (var (field, value) in secrets ?? [])
            if (value != null)
                updates.Add(
                    field,
                    new SecretFieldUpdateRequest { Action = SecretUpdateAction.Set, SecretValue = value }
                );
            else
                updates.Add(field, new SecretFieldUpdateRequest { Action = SecretUpdateAction.Keep });

        var normalized = IntegrationInputValidator.Validate(
            fields,
            config,
            updates,
            slots,
            slotFactory,
            allowMissingRequiredFields: allowMissingRequiredFields
        );
        var sameConfiguration =
            previousConfiguration.Count == normalized.Configuration.Count
            && previousConfiguration.All(pair =>
                normalized.Configuration.TryGetValue(pair.Key, out var value) && value == pair.Value
            );
        if (
            !sameConfiguration
            && fields
                .Where(f => f.Type == FormFieldType.Secret)
                .Any(f =>
                    slots.Contains(slotFactory(f.Id), StringComparer.OrdinalIgnoreCase)
                    && !normalized.SecretsToSet.ContainsKey(f.Id)
                )
        )
            throw new AgwException(
                ErrorCodes.IntegrationConfigurationInvalid,
                "Provide credentials for the changed configuration."
            );
        return normalized;
    }

    private Dictionary<ScopeKey, ScopeValues> ReadScopes(PluginInstallation installation)
    {
        var scopes = new Dictionary<ScopeKey, ScopeValues>();
        ScopeValues Get(ScopeKey key)
        {
            if (!scopes.TryGetValue(key, out var values))
                scopes.Add(key, values = new ScopeValues());
            return values;
        }
        foreach (var (key, value) in IntegrationConfigurationCodec.Read(installation.ConfigurationJson))
        {
            var parts = key.Split(':', 3);
            if (parts.Length != 3)
                throw new AgwException(ErrorCodes.IntegrationDataInvalid);
            IntegrationDefinitionResolver.TryResolve(
                _plugins,
                installation.PluginId,
                parts[0],
                parts[1],
                out var definition
            );
            var scope = Get(new ScopeKey(parts[0], parts[1]));
            if (IsPublicField(definition?.AuthScheme.InstallationFields, parts[2]))
                scope.Configuration[parts[2]] = value;
            else
                scope.Secrets[parts[2]] = value;
        }
        foreach (var credential in installation.Credentials)
        {
            var parts = credential.Slot.Split(':', 4);
            if (parts.Length != 4 || parts[0] != "field")
                throw new AgwException(ErrorCodes.IntegrationDataInvalid);
            Get(new ScopeKey(parts[1], parts[2])).Secrets[parts[3]] = credential.Value;
        }
        return scopes;
    }

    private static bool IsPublicField(IReadOnlyList<FormFieldDefinition>? fields, string id) =>
        fields?.Any(field =>
            field.Type != FormFieldType.Secret && string.Equals(field.Id, id, StringComparison.OrdinalIgnoreCase)
        ) == true;

    private static JsonObject ScopeJson(ScopeKey key, ScopeValues values)
    {
        var secrets = new JsonObject();
        foreach (var (field, value) in values.Secrets.OrderBy(pair => pair.Key, StringComparer.Ordinal))
            secrets[field] = TransferSecret.Wrap(value);
        var configuration = new JsonObject();
        foreach (var (field, value) in values.Configuration.OrderBy(pair => pair.Key, StringComparer.Ordinal))
            configuration[field] = value;
        return new JsonObject
        {
            ["connectorId"] = key.ConnectorId,
            ["authSchemeId"] = key.AuthSchemeId,
            ["configuration"] = configuration,
            ["secrets"] = secrets,
        };
    }

    private static T Parse<T>(JsonObject data)
    {
        try
        {
            return data.Deserialize<T>(JsonOptions) ?? throw new AgwException(ErrorCodes.InvalidParam);
        }
        catch (JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
    }

    private sealed class IntegrationTransferLockScope : ITransferLockScope
    {
        private readonly List<ApplicationLockScope> _scopes;
        public CancellationToken Token { get; }

        public IntegrationTransferLockScope(List<ApplicationLockScope> scopes, CancellationToken cancellationToken)
        {
            _scopes = scopes;
            Token = scopes.Count == 0 ? cancellationToken : scopes[^1].Token;
        }

        public async ValueTask DisposeAsync()
        {
            for (var i = _scopes.Count - 1; i >= 0; i--)
                await _scopes[i].DisposeAsync();
        }
    }

    private sealed record ScopeKey(string ConnectorId, string AuthSchemeId);

    private sealed class ScopeValues
    {
        public Dictionary<string, string?> Configuration { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, string?> Secrets { get; } = new(StringComparer.OrdinalIgnoreCase);
    }

    private class ScopeData
    {
        public required string ConnectorId { get; init; }
        public required string AuthSchemeId { get; init; }
        public Dictionary<string, string?>? Configuration { get; init; }
        public Dictionary<string, string?>? Secrets { get; init; }
    }

    private class PluginData : ScopeData
    {
        public required string PluginId { get; init; }
    }

    private sealed class InstallationData : PluginData
    {
        public bool Enabled { get; init; } = true;
        public List<ScopeData>? AdditionalScopes { get; init; }
    }

    private sealed class ConnectionData : PluginData
    {
        public required string Alias { get; init; }
        public required string DisplayName { get; init; }
        public bool Enabled { get; init; } = true;
        public Guid? InstallationRef { get; init; }
    }
}
