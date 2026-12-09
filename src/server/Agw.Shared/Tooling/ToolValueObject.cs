using System.Text;
using System.Text.Json.Serialization;

namespace Agw.Shared.Tooling;

public static class ToolValueObjectKinds
{
    public const string Tool = "tool";
    public const string ToolBlock = "toolBlock";
}

/// <summary>
/// Defines the stable names used as JSON type discriminators for persisted Tool definitions.
/// </summary>
/// <remarks>
/// These values are part of the storage and API contract. Adding a selectable Tool requires a
/// matching <see cref="JsonDerivedTypeAttribute"/> on <see cref="ToolDefinition"/>.
/// </remarks>
public static class ToolDefinitionNames
{
    public const string AskUserQuestion = "ask_user_question";
    public const string Diff = "diff";
    public const string GitClone = "git_clone";
    public const string PublishEvents = "publish_events";
    public const string RunShell = "run_shell";
    public const string Extension = "extension";
    public const string WebFetch = "web_fetch";
    public const string WebSearch = "web_search";

    public static IReadOnlyList<string> All { get; } =
    [AskUserQuestion, Diff, GitClone, PublishEvents, RunShell, WebFetch, WebSearch, Extension];
}

/// <summary>
/// Defines the stable names used as JSON type discriminators for persisted Tool Block definitions.
/// </summary>
public static class ToolBlockDefinitionNames
{
    public const string Todo = "todo";
    public const string Mode = "mode";
    public const string ProjectMemory = "project-memory";
    public const string UserMemory = "user-memory";
    public const string FileReadonlyAccess = "file-readonly-access";
    public const string FileAccess = "file-access";
    public const string BackgroundAgents = "background-agents";
    public const string Notification = "notification";

    public static IReadOnlyList<string> All { get; } =
    [Todo, Mode, UserMemory, ProjectMemory, FileReadonlyAccess, FileAccess, BackgroundAgents, Notification];
}

[JsonPolymorphic(TypeDiscriminatorPropertyName = "kind")]
[JsonDerivedType(typeof(ToolValue), ToolValueObjectKinds.Tool)]
[JsonDerivedType(typeof(ToolBlockValue), ToolValueObjectKinds.ToolBlock)]
public abstract record ToolValueObject
{
    public abstract string GetDefinitionName();
}

public sealed record ToolValue : ToolValueObject
{
    [JsonRequired]
    public ToolDefinition Definition { get; init; } = null!;

    public override string GetDefinitionName() => Definition?.GetDefinitionName() ?? string.Empty;
}

public sealed record ToolBlockValue : ToolValueObject
{
    [JsonRequired]
    public ToolBlockDefinition Definition { get; init; } = null!;

    public override string GetDefinitionName() => Definition?.GetDefinitionName() ?? string.Empty;
}

[JsonPolymorphic(TypeDiscriminatorPropertyName = "name")]
[JsonDerivedType(typeof(AskUserQuestionToolDefinition), ToolDefinitionNames.AskUserQuestion)]
[JsonDerivedType(typeof(DiffToolDefinition), ToolDefinitionNames.Diff)]
[JsonDerivedType(typeof(GitCloneToolDefinition), ToolDefinitionNames.GitClone)]
[JsonDerivedType(typeof(PublishEventsToolDefinition), ToolDefinitionNames.PublishEvents)]
[JsonDerivedType(typeof(RunShellToolDefinition), ToolDefinitionNames.RunShell)]
[JsonDerivedType(typeof(WebFetchToolDefinition), ToolDefinitionNames.WebFetch)]
[JsonDerivedType(typeof(WebSearchToolDefinition), ToolDefinitionNames.WebSearch)]
[JsonDerivedType(typeof(ExtensionToolDefinition), ToolDefinitionNames.Extension)]
public abstract record ToolDefinition
{
    public abstract string GetDefinitionName();

    internal abstract object? GetOptions();
}

public abstract record ToolDefinition<TOptions> : ToolDefinition
    where TOptions : class, new()
{
    [JsonRequired]
    public TOptions Options { get; init; } = new();

    internal override object? GetOptions() => Options;
}

public sealed record EmptyToolOptions;

public sealed record AskUserQuestionToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.AskUserQuestion;
}

public sealed record DiffToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.Diff;
}

public sealed record GitCloneToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.GitClone;
}

public sealed record PublishEventsToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.PublishEvents;
}

public sealed record RunShellToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.RunShell;
}

public sealed record WebFetchToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.WebFetch;
}

public sealed record WebSearchToolDefinition : ToolDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolDefinitionNames.WebSearch;
}

public sealed record ExtensionToolDefinition : ToolDefinition
{
    public Guid ExtensionId { get; init; }

    public string ToolId { get; init; } = string.Empty;

    public override string GetDefinitionName() =>
        ExtensionId == Guid.Empty && string.IsNullOrEmpty(ToolId)
            ? ToolDefinitionNames.Extension
            : $"extension:{ExtensionId:D}:{Convert.ToHexString(Encoding.UTF8.GetBytes(ToolId))}";

    internal override object? GetOptions() => new EmptyToolOptions();
}

[JsonPolymorphic(TypeDiscriminatorPropertyName = "name")]
[JsonDerivedType(typeof(TodoToolBlockDefinition), ToolBlockDefinitionNames.Todo)]
[JsonDerivedType(typeof(ModeToolBlockDefinition), ToolBlockDefinitionNames.Mode)]
[JsonDerivedType(typeof(ProjectMemoryToolBlockDefinition), ToolBlockDefinitionNames.ProjectMemory)]
[JsonDerivedType(typeof(UserMemoryToolBlockDefinition), ToolBlockDefinitionNames.UserMemory)]
[JsonDerivedType(typeof(FileReadonlyAccessToolBlockDefinition), ToolBlockDefinitionNames.FileReadonlyAccess)]
[JsonDerivedType(typeof(FileAccessToolBlockDefinition), ToolBlockDefinitionNames.FileAccess)]
[JsonDerivedType(typeof(BackgroundAgentsToolBlockDefinition), ToolBlockDefinitionNames.BackgroundAgents)]
[JsonDerivedType(typeof(NotificationToolBlockDefinition), ToolBlockDefinitionNames.Notification)]
public abstract record ToolBlockDefinition
{
    public abstract string GetDefinitionName();

    internal abstract object? GetOptions();
}

public abstract record ToolBlockDefinition<TOptions> : ToolBlockDefinition
    where TOptions : class, new()
{
    [JsonRequired]
    public TOptions Options { get; init; } = new();

    internal override object? GetOptions() => Options;
}

public sealed record TodoToolBlockDefinition : ToolBlockDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.Todo;
}

public sealed record ModeToolBlockDefinition : ToolBlockDefinition<EmptyToolOptions>
{
    public const string PlanModeName = "plan";
    public const string ExecuteModeName = "execute";

    public override string GetDefinitionName() => ToolBlockDefinitionNames.Mode;
}

public sealed record ProjectMemoryToolBlockDefinition : ToolBlockDefinition<ProjectMemoryToolBlockOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.ProjectMemory;
}

public sealed record UserMemoryToolBlockDefinition : ToolBlockDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.UserMemory;
}

public sealed record ProjectMemoryToolBlockOptions
{
    public ProjectMemoryStorage Storage { get; init; } = ProjectMemoryStorage.FileSystem;
}

[JsonConverter(typeof(JsonStringEnumConverter<ProjectMemoryStorage>))]
public enum ProjectMemoryStorage
{
    [JsonStringEnumMemberName("database")]
    Database,

    [JsonStringEnumMemberName("filesystem")]
    FileSystem,
}

public sealed record FileReadonlyAccessToolBlockDefinition : ToolBlockDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.FileReadonlyAccess;
}

public sealed record FileAccessToolBlockDefinition : ToolBlockDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.FileAccess;
}

public sealed record BackgroundAgentsToolBlockDefinition : ToolBlockDefinition<BackgroundAgentsToolBlockOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.BackgroundAgents;
}

public sealed record NotificationToolBlockDefinition : ToolBlockDefinition<EmptyToolOptions>
{
    public override string GetDefinitionName() => ToolBlockDefinitionNames.Notification;
}

public sealed record BackgroundAgentsToolBlockOptions
{
    public IReadOnlyList<Guid> AllowedAgentIds { get; init; } = [];
}

public static class ToolValueObjectValidation
{
    public static string? GetError(IReadOnlyList<ToolValueObject>? values)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var value in values ?? [])
        {
            var hasDefinition = value switch
            {
                ToolValue { Definition: ExtensionToolDefinition extensionDefinition } => extensionDefinition.ExtensionId
                    != Guid.Empty
                    && !string.IsNullOrWhiteSpace(extensionDefinition.ToolId),
                ToolValue { Definition: not null } => true,
                ToolBlockValue { Definition: not null } => true,
                _ => false,
            };
            if (!hasDefinition)
            {
                return "Every Tool value must contain a definition.";
            }

            var options = value switch
            {
                ToolValue tool => tool.Definition.GetOptions(),
                ToolBlockValue toolBlock => toolBlock.Definition.GetOptions(),
                _ => null,
            };
            if (options == null)
            {
                return $"Tool definition '{value.GetDefinitionName()}' must contain an options object.";
            }

            var name = value.GetDefinitionName();
            if (string.IsNullOrWhiteSpace(name) || !names.Add(name))
            {
                return $"Tool definition name '{name}' is empty or duplicated.";
            }
        }

        return null;
    }
}
