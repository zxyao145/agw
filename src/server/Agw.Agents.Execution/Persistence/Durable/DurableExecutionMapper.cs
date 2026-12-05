using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Runtimes;

namespace Agw.Agents.Execution.Persistence.Durable;

internal static class DurableExecutionMapper
{
    public static DurableProjectTaskSnapshot FromProjection(AgentExecutionTask task) =>
        new()
        {
            TaskId = task.TaskId,
            Generation = task.Generation,
            ProjectConversationId = task.ProjectConversationId,
            ProjectId = task.ProjectId,
            ContextId = task.ContextId,
        };

    public static AgentExecutionTask ToProjection(this DurableProjectTaskSnapshot task) =>
        new()
        {
            TaskId = task.TaskId,
            Generation = task.Generation,
            ProjectConversationId = task.ProjectConversationId,
            ProjectId = task.ProjectId,
            ContextId = task.ContextId,
        };

    public static DurableExecutionSettings FromSettings(ExecutionSettings settings) =>
        new()
        {
            EnvironmentVariables = settings
                .EnvironmentVariables.OrderBy(pair => pair.Key, StringComparer.Ordinal)
                .ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal),
            PermissionMode = settings.PermissionMode,
            PermissionVersion = settings.PermissionVersion,
            NodePermissionModes = settings
                .NodePermissionModes.Select(entry => new DurableNodePermissionModeEntry(
                    entry.AgentflowId,
                    entry.NodePath,
                    entry.AgentId,
                    entry.PermissionMode,
                    entry.PermissionVersion
                ))
                .ToArray(),
            PermissionModeVersion = settings.PermissionModeVersion,
            HumanInteractionPolicy = settings.HumanInteractionPolicy,
            ResultOnly = settings.ResultOnly,
            ToolPolicy = settings.ToolPolicy,
            Resume = settings.Resume,
        };

    public static ExecutionSettings ToRuntimeSettings(
        this DurableExecutionSettings settings,
        Guid projectId,
        Guid conversationId
    ) =>
        new(
            projectId,
            conversationId,
            settings.EnvironmentVariables,
            settings.PermissionMode,
            settings.Resume,
            settings.HumanInteractionPolicy,
            settings.PermissionVersion,
            settings.ResultOnly,
            toolPolicy: settings.ToolPolicy,
            nodePermissionModes: settings
                .NodePermissionModes.Select(entry => new NodePermissionModeEntry(
                    entry.AgentflowId,
                    entry.NodePath,
                    entry.AgentId,
                    entry.PermissionMode,
                    entry.PermissionVersion
                ))
                .ToArray(),
            permissionModeVersion: settings.PermissionModeVersion
        );

    public static ExecutionSettings ToNextRuntimeSettings(
        this DurableExecutionSettings settings,
        Guid projectId,
        Guid conversationId
    ) =>
        (
            settings with
            {
                PermissionMode = settings.NextPermissionMode ?? settings.PermissionMode,
                PermissionVersion = Math.Max(settings.NextPermissionVersion, settings.PermissionVersion),
                NodePermissionModes = settings.NextNodePermissionModes ?? settings.NodePermissionModes,
                PermissionModeVersion = settings.NextPermissionModeVersion ?? settings.PermissionModeVersion,
            }
        ).ToRuntimeSettings(projectId, conversationId);
}
