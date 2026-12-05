using System.Collections.ObjectModel;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Extensions.Contracts;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Runtimes;

public sealed record NodePermissionModeEntry
{
    public NodePermissionModeEntry(
        Guid agentflowId,
        string nodePath,
        Guid agentId,
        AgwPermissionMode? permissionMode,
        long permissionVersion
    )
    {
        AgentflowId = agentflowId;
        NodePath = nodePath;
        AgentId = agentId;
        PermissionMode = permissionMode;
        PermissionVersion = permissionVersion;
    }

    public Guid AgentflowId { get; init; }
    public string NodePath { get; init; }
    public Guid AgentId { get; init; }
    public AgwPermissionMode? PermissionMode { get; init; }
    public long PermissionVersion { get; init; }
}

public readonly record struct NodePermission(AgwPermissionMode? Mode, long Version);

public sealed class ExecutionSettings : IEquatable<ExecutionSettings>
{
    private readonly IReadOnlyDictionary<string, string> _environmentVariables;
    private ExtensionCapabilitySnapshot? _extensionCapabilityLease;

    public ExecutionSettings(
        Guid projectId,
        Guid? conversationId = null,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        AgwPermissionMode? permissionMode = null,
        bool resume = false,
        HumanInteractionPolicy humanInteractionPolicy = HumanInteractionPolicy.Allow,
        long permissionVersion = 0,
        bool resultOnly = false,
        string? extensionId = null,
        BackgroundToolPolicy toolPolicy = BackgroundToolPolicy.Default,
        IReadOnlyList<NodePermissionModeEntry>? nodePermissionModes = null,
        long permissionModeVersion = 0
    )
    {
        ProjectId = projectId;
        ConversationId = conversationId;
        _environmentVariables = new ReadOnlyDictionary<string, string>(
            new Dictionary<string, string>(environmentVariables ?? new Dictionary<string, string>())
        );
        PermissionMode = permissionMode;
        PermissionVersion = permissionVersion;
        PermissionModeVersion = permissionModeVersion;
        NodePermissionModes = Array.AsReadOnly(
            (nodePermissionModes ?? [])
                .OrderBy(entry => entry.AgentflowId)
                .ThenBy(entry => entry.NodePath, StringComparer.Ordinal)
                .ToArray()
        );
        Resume = resume;
        HumanInteractionPolicy = humanInteractionPolicy;
        ResultOnly = resultOnly;
        ExtensionId = extensionId;
        ToolPolicy = toolPolicy;
    }

    public Guid ProjectId { get; }

    /// <summary>
    /// 设置所属的 Project Conversation；为空时由第一次受理的 Turn 确定。
    /// The Project Conversation the settings belong to; when empty, the first accepted turn decides it.
    /// </summary>
    public Guid? ConversationId { get; }

    public IReadOnlyDictionary<string, string> EnvironmentVariables => _environmentVariables;

    public AgwPermissionMode? PermissionMode { get; }

    public long PermissionVersion { get; }

    public long PermissionModeVersion { get; }

    public IReadOnlyList<NodePermissionModeEntry> NodePermissionModes { get; }

    public bool Resume { get; }

    public HumanInteractionPolicy HumanInteractionPolicy { get; }

    /// <summary>
    /// 只向客户端推送 result 消息，并拒绝本轮的人机交互请求。
    /// Streams only result messages to the client and declines human interaction for the turn.
    /// </summary>
    /// <remarks>
    /// 这是展示与交互开关，不参与相等判定，切换它不会重建 runtime。
    /// This is a presentation and interaction switch, excluded from equality so toggling it keeps the runtime.
    /// </remarks>
    public bool ResultOnly { get; }

    /// <summary>
    /// 请求方 Desktop extension 的 id，宿主为 null；参与相等判定，不写入 Durable manifest。
    /// The requesting Desktop extension id, null for the host; part of equality and never written to the Durable manifest.
    /// </summary>
    public string? ExtensionId { get; }

    public BackgroundToolPolicy ToolPolicy { get; }

    internal IReadOnlyList<ExtensionExecutionPin>? ExtensionPins { get; init; }

    internal IReadOnlyList<Guid>? ExtensionIds { get; init; }

    internal ExtensionCapabilitySnapshot? ExtensionCapabilityLease
    {
        get => Volatile.Read(ref _extensionCapabilityLease);
        init => _extensionCapabilityLease = value;
    }

    public static ExecutionSettings CreateDefault() => new(ProjectDefaults.DefaultBuiltInId);

    public ExecutionSettings WithPermissionMode(AgwPermissionMode permissionMode) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            permissionMode,
            Resume,
            HumanInteractionPolicy,
            PermissionMode == permissionMode ? PermissionVersion : checked(PermissionVersion + 1),
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            NodePermissionModes,
            PermissionMode == permissionMode ? PermissionModeVersion : checked(PermissionVersion + 1)
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };

    internal ExecutionSettings WithPermissionSnapshot(
        AgwPermissionMode? mode,
        long version,
        IReadOnlyList<NodePermissionModeEntry>? nodePermissionModes = null,
        long? permissionModeVersion = null
    ) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            mode,
            Resume,
            HumanInteractionPolicy,
            version,
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            nodePermissionModes ?? NodePermissionModes,
            permissionModeVersion ?? PermissionModeVersion
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };

    public ExecutionSettings WithHumanInteractionPolicy(HumanInteractionPolicy policy) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            policy,
            PermissionVersion,
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            NodePermissionModes,
            PermissionModeVersion
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };

    public ExecutionSettings WithResultOnly(bool resultOnly) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            HumanInteractionPolicy,
            PermissionVersion,
            resultOnly,
            ExtensionId,
            ToolPolicy,
            NodePermissionModes,
            PermissionModeVersion
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };

    internal ExecutionSettings WithConversationId(Guid conversationId) =>
        new(
            ProjectId,
            conversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            HumanInteractionPolicy,
            PermissionVersion,
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            NodePermissionModes,
            PermissionModeVersion
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };

    internal ExecutionSettings WithExtensionCapabilities(
        IReadOnlyList<ExtensionExecutionPin> extensionPins,
        ExtensionCapabilitySnapshot? extensionCapabilityLease
    ) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            HumanInteractionPolicy,
            PermissionVersion,
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            NodePermissionModes,
            PermissionModeVersion
        )
        {
            ExtensionPins = extensionPins.ToArray(),
            ExtensionIds = null,
            ExtensionCapabilityLease = extensionCapabilityLease,
        };

    internal ExecutionSettings WithExtensionIds(IReadOnlyList<Guid> extensionIds) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            HumanInteractionPolicy,
            PermissionVersion,
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            NodePermissionModes,
            PermissionModeVersion
        )
        {
            ExtensionPins = null,
            ExtensionIds = extensionIds.ToArray(),
            ExtensionCapabilityLease = null,
        };

    public ExecutionSettings WithToolPolicy(BackgroundToolPolicy toolPolicy) =>
        new(
            ProjectId,
            ConversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            HumanInteractionPolicy,
            PermissionVersion,
            ResultOnly,
            ExtensionId,
            toolPolicy,
            NodePermissionModes,
            PermissionModeVersion
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };

    public ExecutionSettings WithNodePermissionModes(IReadOnlyList<AgentflowNodePermissionMode> selections)
    {
        if (
            selections.Select(selection => (selection.AgentflowId, selection.NodePath)).Distinct().Count()
            != selections.Count
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Node permission selections must have unique node paths.");
        }

        var entries = NodePermissionModes.ToDictionary(entry => (entry.AgentflowId, entry.NodePath));
        var requested = selections.ToDictionary(selection => (selection.AgentflowId, selection.NodePath));
        var permissionVersion = PermissionVersion;

        foreach (var (key, current) in entries.ToArray())
        {
            requested.TryGetValue(key, out var selection);
            if (
                (selection?.AgentId ?? current.AgentId) == current.AgentId
                && selection?.PermissionMode == current.PermissionMode
            )
            {
                requested.Remove(key);
                continue;
            }

            permissionVersion = checked(permissionVersion + 1);
            entries[key] = new NodePermissionModeEntry(
                key.AgentflowId,
                key.NodePath,
                selection?.AgentId ?? current.AgentId,
                selection?.PermissionMode,
                permissionVersion
            );
            requested.Remove(key);
        }

        foreach (var (key, selection) in requested)
        {
            if (selection.PermissionMode is null)
            {
                continue;
            }

            permissionVersion = checked(permissionVersion + 1);
            entries[key] = new NodePermissionModeEntry(
                selection.AgentflowId,
                selection.NodePath,
                selection.AgentId,
                selection.PermissionMode,
                permissionVersion
            );
        }

        if (permissionVersion == PermissionVersion)
        {
            return this;
        }

        return new ExecutionSettings(
            ProjectId,
            ConversationId,
            _environmentVariables,
            PermissionMode,
            Resume,
            HumanInteractionPolicy,
            permissionVersion,
            ResultOnly,
            ExtensionId,
            ToolPolicy,
            entries.Values.ToArray(),
            PermissionModeVersion
        )
        {
            ExtensionPins = ExtensionPins,
            ExtensionIds = ExtensionIds,
            ExtensionCapabilityLease = ExtensionCapabilityLease,
        };
    }

    public ExecutionSettings WithNodePermissionMode(AgentflowNodePermissionMode selection)
    {
        var selections = NodePermissionModes
            .Where(entry => entry.PermissionMode.HasValue)
            .Where(entry =>
                entry.AgentflowId != selection.AgentflowId
                || !string.Equals(entry.NodePath, selection.NodePath, StringComparison.Ordinal)
            )
            .Select(entry => new AgentflowNodePermissionMode(
                entry.AgentflowId,
                entry.NodePath,
                entry.AgentId,
                entry.PermissionMode
            ))
            .Append(selection)
            .ToArray();
        return WithNodePermissionModes(selections);
    }

    public NodePermission ResolveNodePermission(Guid agentflowId, string nodePath, Guid agentId)
    {
        var entry = NodePermissionModes.FirstOrDefault(candidate =>
            candidate.AgentflowId == agentflowId
            && string.Equals(candidate.NodePath, nodePath, StringComparison.Ordinal)
        );
        var mode = AgentflowNodePermissionMode.Resolve(
            NodePermissionModes
                .Where(candidate => candidate.PermissionMode.HasValue)
                .Select(candidate => new AgentflowNodePermissionMode(
                    candidate.AgentflowId,
                    candidate.NodePath,
                    candidate.AgentId,
                    candidate.PermissionMode
                ))
                .ToArray(),
            agentflowId,
            nodePath,
            agentId,
            PermissionMode
        );
        var version =
            entry?.AgentId == agentId && entry.PermissionMode.HasValue ? entry.PermissionVersion
            : entry?.AgentId == agentId ? Math.Max(entry.PermissionVersion, PermissionModeVersion)
            : PermissionModeVersion;
        return new NodePermission(mode, version);
    }

    internal ExecutionSettings WithSettingsFrom(ExecutionSettings requested)
    {
        var permissionVersion = PermissionVersion;
        var permissionModeVersion = PermissionModeVersion;
        if (PermissionMode != requested.PermissionMode)
        {
            permissionVersion = checked(permissionVersion + 1);
            permissionModeVersion = permissionVersion;
        }

        var settings = new ExecutionSettings(
            requested.ProjectId,
            requested.ConversationId,
            requested._environmentVariables,
            requested.PermissionMode,
            requested.Resume,
            requested.HumanInteractionPolicy,
            permissionVersion,
            requested.ResultOnly,
            requested.ExtensionId,
            requested.ToolPolicy,
            NodePermissionModes,
            permissionModeVersion
        )
        {
            ExtensionPins = requested.ExtensionPins,
            ExtensionIds = requested.ExtensionIds,
            ExtensionCapabilityLease = requested.ExtensionCapabilityLease,
        };
        return settings.WithNodePermissionModes(
            requested
                .NodePermissionModes.Select(entry => new AgentflowNodePermissionMode(
                    entry.AgentflowId,
                    entry.NodePath,
                    entry.AgentId,
                    entry.PermissionMode
                ))
                .ToArray()
        );
    }

    internal async ValueTask DisposeExtensionCapabilityLeaseAsync()
    {
        var extensionCapabilityLease = DetachExtensionCapabilityLease();
        if (extensionCapabilityLease != null)
        {
            await extensionCapabilityLease.DisposeAsync().ConfigureAwait(false);
        }
    }

    internal ExtensionCapabilitySnapshot? DetachExtensionCapabilityLease() =>
        Interlocked.Exchange(ref _extensionCapabilityLease, null);

    public bool Equals(ExecutionSettings? other)
    {
        if (ReferenceEquals(this, other))
        {
            return true;
        }

        return other != null
            && ProjectId == other.ProjectId
            && ConversationId == other.ConversationId
            && PermissionMode == other.PermissionMode
            && Resume == other.Resume
            && HumanInteractionPolicy == other.HumanInteractionPolicy
            && ToolPolicy == other.ToolPolicy
            && NodePermissionModesEqual(NodePermissionModes, other.NodePermissionModes)
            && string.Equals(ExtensionId, other.ExtensionId, StringComparison.Ordinal)
            && ExtensionPinsEqual(ExtensionPins, other.ExtensionPins)
            && ExtensionIdsEqual(ExtensionIds, other.ExtensionIds)
            && EnvironmentVariablesEqual(_environmentVariables, other._environmentVariables);
    }

    public override bool Equals(object? obj) => obj is ExecutionSettings other && Equals(other);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        hash.Add(ProjectId);
        hash.Add(ConversationId);
        hash.Add(PermissionMode);
        hash.Add(Resume);
        hash.Add(HumanInteractionPolicy);
        hash.Add(ToolPolicy);
        foreach (var entry in NodePermissionModes.Where(entry => entry.PermissionMode.HasValue))
        {
            hash.Add(entry.AgentflowId);
            hash.Add(entry.NodePath, StringComparer.Ordinal);
            hash.Add(entry.AgentId);
            hash.Add(entry.PermissionMode);
        }
        hash.Add(ExtensionId, StringComparer.Ordinal);
        if (ExtensionPins != null)
        {
            foreach (var pin in ExtensionPins)
            {
                hash.Add(pin);
            }
        }
        if (ExtensionIds != null)
        {
            foreach (var extensionId in ExtensionIds)
            {
                hash.Add(extensionId);
            }
        }
        foreach (var (key, value) in _environmentVariables.OrderBy(pair => pair.Key, StringComparer.Ordinal))
        {
            hash.Add(key, StringComparer.Ordinal);
            hash.Add(value, StringComparer.Ordinal);
        }

        return hash.ToHashCode();
    }

    private static bool EnvironmentVariablesEqual(
        IReadOnlyDictionary<string, string> left,
        IReadOnlyDictionary<string, string> right
    )
    {
        if (left.Count != right.Count)
        {
            return false;
        }

        foreach (var (key, value) in left)
        {
            if (
                !right.TryGetValue(key, out var rightValue)
                || !string.Equals(value, rightValue, StringComparison.Ordinal)
            )
            {
                return false;
            }
        }

        return true;
    }

    private static bool NodePermissionModesEqual(
        IReadOnlyList<NodePermissionModeEntry> left,
        IReadOnlyList<NodePermissionModeEntry> right
    )
    {
        var leftSelections = left.Where(entry => entry.PermissionMode.HasValue).ToArray();
        var rightSelections = right.Where(entry => entry.PermissionMode.HasValue).ToArray();
        return leftSelections.Length == rightSelections.Length
            && leftSelections
                .Zip(rightSelections)
                .All(pair =>
                    pair.First.AgentflowId == pair.Second.AgentflowId
                    && string.Equals(pair.First.NodePath, pair.Second.NodePath, StringComparison.Ordinal)
                    && pair.First.AgentId == pair.Second.AgentId
                    && pair.First.PermissionMode == pair.Second.PermissionMode
                );
    }

    private static bool ExtensionPinsEqual(
        IReadOnlyList<ExtensionExecutionPin>? left,
        IReadOnlyList<ExtensionExecutionPin>? right
    ) => ReferenceEquals(left, right) || left != null && right != null && left.SequenceEqual(right);

    private static bool ExtensionIdsEqual(IReadOnlyList<Guid>? left, IReadOnlyList<Guid>? right) =>
        ReferenceEquals(left, right) || left != null && right != null && left.SequenceEqual(right);
}
