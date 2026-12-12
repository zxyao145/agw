using System.Reflection;
using System.Text.Json;
using Agw.Shared.Exceptions;
using Agw.Tools.Contracts.WebSearch;
using Agw.Tools.Impl.ContextualTools.Shell;
using Agw.Tools.Impl.ToolBlocks.FileAccess;
using Agw.Tools.Impl.ToolBlocks.ProjectMemory;
using Agw.Tools.Impl.ToolBlocks.Storage;
using Agw.Tools.Impl.ToolBlocks.Todo;
using Agw.Tools.Impl.ToolBlocks.UserMemory;
using Agw.Tools.ToolBlocks;
using Microsoft.Extensions.AI;

namespace Agw.Tools.Application;

internal static class ToolCatalogMetadata
{
    public static ToolCatalogEntry DescribeContextual(ToolCatalogEntry entry) =>
        entry.Name switch
        {
            ToolDefinitionNames.WebSearch => entry with
            {
                InputSchema = AIJsonUtilities.CreateJsonSchema(typeof(WebSearchToolParams)),
                OutputSchema = AIJsonUtilities.CreateJsonSchema(typeof(WebSearchResult)),
            },
            ToolDefinitionNames.RunShell => WithSignature(
                entry,
                typeof(ShellSignature).GetMethod("Invoke")!,
                ShellContextualTool.ShellFunctionDescription
            ),
            _ => throw new AgwException(ErrorCodes.InvalidParam, $"No tool metadata for {entry.Name}."),
        };

    public static ToolCatalogEntry WithFunction(ToolCatalogEntry entry, AIFunction function) =>
        entry with
        {
            Description = string.IsNullOrWhiteSpace(function.Description) ? entry.Description : function.Description,
            InputSchema = function.JsonSchema,
            OutputSchema = function.ReturnJsonSchema,
        };

    public static ToolCatalogEntry DescribeMember(ToolCatalogEntry entry)
    {
        if (entry.ToolBlocks.Contains(ToolBlockNames.Todo))
        {
            using var provider = new AgwTodoProvider();
            return WithFunction(
                entry,
                provider.CreateTools(null).OfType<AIFunction>().Single(t => t.Name == entry.Name)
            );
        }
        var (owner, method) = entry.Name switch
        {
            AgwFileAccessProvider.ReadFileToolName => (typeof(AgwFileAccessProvider), "ReadAsync"),
            AgwFileAccessProvider.ReadLinesToolName => (typeof(AgwFileAccessProvider), "ReadLinesAsync"),
            AgwFileAccessProvider.LsToolName => (typeof(AgwFileAccessProvider), "LsAsync"),
            AgwFileAccessProvider.GrepToolName => (typeof(AgwFileAccessProvider), "GrepAsync"),
            AgwFileAccessProvider.WriteToolName => (typeof(AgwFileAccessProvider), "WriteAsync"),
            AgwFileAccessProvider.DeleteFileToolName => (typeof(AgwFileAccessProvider), "DeleteAsync"),
            AgwFileAccessProvider.ReplaceToolName => (typeof(AgwFileAccessProvider), "ReplaceAsync"),
            AgwFileAccessProvider.ReplaceLinesToolName => (typeof(AgwFileAccessProvider), "ReplaceLinesAsync"),
            ProjectMemoryProvider.ReadFileToolName => (typeof(ProjectMemoryProvider), "ReadAsync"),
            ProjectMemoryProvider.LsToolName => (typeof(ProjectMemoryProvider), "LsAsync"),
            ProjectMemoryProvider.GrepToolName => (typeof(ProjectMemoryProvider), "GrepAsync"),
            ProjectMemoryProvider.WriteToolName => (typeof(ProjectMemoryProvider), "WriteAsync"),
            ProjectMemoryProvider.DeleteFileToolName => (typeof(ProjectMemoryProvider), "DeleteAsync"),
            ProjectMemoryProvider.ReplaceToolName => (typeof(ProjectMemoryProvider), "ReplaceAsync"),
            ProjectMemoryProvider.ReplaceLinesToolName => (typeof(ProjectMemoryProvider), "ReplaceLinesAsync"),
            UserMemoryProvider.ListToolName => (typeof(UserMemoryProvider), "ListAsync"),
            UserMemoryProvider.ReadToolName => (typeof(UserMemoryProvider), "ReadAsync"),
            UserMemoryProvider.WriteToolName => (typeof(UserMemoryProvider), "WriteAsync"),
            UserMemoryProvider.DeleteToolName => (typeof(UserMemoryProvider), "DeleteAsync"),
            _ => (null, null),
        };
        if (owner != null)
            return WithSignature(entry, owner.GetMethod(method!, BindingFlags.NonPublic | BindingFlags.Instance)!);

        var (signature, description) = entry.Name switch
        {
            "mode_set" => (typeof(SetMode), "Switch between plan and execute modes."),
            "mode_get" => (typeof(NoInput), "Get the current operating mode."),
            "background_agents_start_task" => (
                typeof(StartTask),
                "Start a task on a background agent and return its ID."
            ),
            "background_agents_wait_for_first_completion" => (
                typeof(WaitForTask),
                "Wait for one of the specified tasks to complete."
            ),
            "background_agents_get_task_results" => (
                typeof(SingleTask),
                "Get the result or status of a background task."
            ),
            "background_agents_get_all_tasks" => (typeof(NoInput), "List all background tasks and their status."),
            "background_agents_continue_task" => (
                typeof(ContinueTask),
                "Send follow-up input to a completed or failed task."
            ),
            "background_agents_clear_completed_task" => (typeof(SingleTask), "Remove a completed background task."),
            _ => throw new AgwException(ErrorCodes.InvalidParam, $"No tool metadata for {entry.Name}."),
        };
        return WithSignature(entry, signature.GetMethod("Invoke")!, description);
    }

    // SDK 动态生成的函数只声明签名，读取目录无需创建执行环境。
    // Describe SDK-generated functions without starting an execution environment.
    private delegate string ShellSignature([Description("The shell command to execute.")] string command);
    private delegate string SetMode(string mode);
    private delegate string NoInput();
    private delegate string StartTask(string agentName, string input, string description);
    private delegate string WaitForTask(List<int> taskIds);
    private delegate string SingleTask(int taskId);
    private delegate string ContinueTask(int taskId, string text);

    private static ToolCatalogEntry WithSignature(ToolCatalogEntry entry, MethodInfo method, string? description = null)
    {
        var result = method.ReturnType;
        if (result.IsGenericType && result.GetGenericTypeDefinition() == typeof(Task<>))
            result = result.GetGenericArguments()[0];
        return entry with
        {
            Description =
                description ?? method.GetCustomAttribute<DescriptionAttribute>()?.Description ?? entry.Description,
            InputSchema = AIJsonUtilities.CreateFunctionJsonSchema(
                method,
                inferenceOptions: new AIJsonSchemaCreateOptions
                {
                    IncludeParameter = p => p.ParameterType != typeof(CancellationToken),
                }
            ),
            OutputSchema =
                result == typeof(object) && method.DeclaringType == typeof(AgwFileAccessProvider)
                    ? JsonSerializer.SerializeToElement(
                        new
                        {
                            oneOf = new[]
                            {
                                AIJsonUtilities.CreateJsonSchema(typeof(string)),
                                AIJsonUtilities.CreateJsonSchema(typeof(ProjectAgentFileReadPage)),
                            },
                        }
                    )
                    : AIJsonUtilities.CreateJsonSchema(result),
        };
    }
}
