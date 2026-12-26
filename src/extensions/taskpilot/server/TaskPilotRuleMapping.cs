using System.Text.Json;

namespace Agw.Extensions.TaskPilot;

internal static class TaskPilotRuleMapping
{
    public static TaskPilotRuleDetails ToDetails(TaskPilotRule rule, JsonSerializerOptions jsonOptions)
    {
        ArgumentNullException.ThrowIfNull(rule);
        ArgumentNullException.ThrowIfNull(jsonOptions);

        return new TaskPilotRuleDetails
        {
            Rule = ToSummary(rule),
            SourceIds = JsonSerializer.Deserialize<Guid[]>(rule.SourceIdsJson, jsonOptions) ?? [],
            EventTypes = JsonSerializer.Deserialize<string[]>(rule.EventTypesJson, jsonOptions) ?? [],
            Condition = ParseOptionalJson(rule.ConditionJson),
            MatterKey = ParseOptionalJson(rule.MatterKeyJson),
            TargetKind = rule.TargetKind,
            TargetId = rule.TargetId,
            ProjectId = rule.ProjectId,
            Instructions = rule.Instructions,
            DataScope = JsonSerializer.Deserialize<TaskPilotDataScope>(rule.DataScopeJson, jsonOptions) ?? new(),
            PermissionMode = rule.PermissionMode,
            GroupKey = rule.GroupKey,
            MaxConcurrency = rule.MaxConcurrency,
            SessionPolicy = rule.SessionPolicy,
            NotifyPolicy = rule.NotifyPolicy,
            EmitTypes = JsonSerializer.Deserialize<string[]>(rule.EmitTypesJson, jsonOptions) ?? [],
            Retry = ReadRetry(rule.RetryJson, jsonOptions),
            Delivery = ParseOptionalJson(rule.DeliveryJson),
        };
    }

    public static TaskPilotRetryPolicy ReadRetry(string json, JsonSerializerOptions jsonOptions)
    {
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        var retry = root.Deserialize<TaskPilotRetryPolicy>(jsonOptions) ?? new();
        // 保留旧规则的实际等待时间。Preserve the effective delays of existing rules.
        if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("maximumDelayMinutes", out var maximum))
        {
            int limit = maximum.GetInt32();
            return retry with { DelayMinutes = retry.DelayMinutes.Select(delay => Math.Min(delay, limit)).ToArray() };
        }
        return retry;
    }

    public static TaskPilotRuleSummary ToSummary(TaskPilotRule rule) =>
        new()
        {
            Id = rule.Id,
            Name = rule.Name,
            Kind = rule.Kind,
            Enabled = rule.Enabled,
            Paused = rule.Paused,
            DeletedAt = rule.DeletedAt,
            Version = rule.Version,
            SubscriptionId = rule.SubscriptionId,
            SubscriptionPending = rule.SubscriptionId is null && rule.SubscriptionOutboxId is not null,
            SubscriptionError = rule.SubscriptionError,
        };

    public static string Serialize(TaskPilotRuleDetails details, JsonSerializerOptions jsonOptions) =>
        JsonSerializer.Serialize(details, jsonOptions);

    public static JsonElement? ParseOptionalJson(string? json)
    {
        if (string.IsNullOrWhiteSpace(json) || string.Equals(json, "null", StringComparison.Ordinal))
        {
            return null;
        }

        using JsonDocument document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }

    public static string SerializeOptionalJson(JsonElement? element) =>
        element is { } value ? value.GetRawText() : "null";
}
