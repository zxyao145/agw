using Agw.Integrations.Application.Capabilities;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Integrations.Tools.Linear;

internal sealed class LinearConnectionNativeCapabilityProvider : IConnectionNativeCapabilityProvider
{
    private readonly IServiceScopeFactory _serviceScopeFactory;

    public LinearConnectionNativeCapabilityProvider(IServiceScopeFactory serviceScopeFactory)
    {
        _serviceScopeFactory = serviceScopeFactory;
    }

    public string Provider => "linear";

    public async ValueTask<IReadOnlyList<AITool>> CreateToolsAsync(
        ConnectionNativeCapabilityContext context,
        CancellationToken cancellationToken
    )
    {
        var connectionId = context.ConnectionId;
        await using var resolutionScope = _serviceScopeFactory.CreateAsyncScope();
        var invoker = resolutionScope.ServiceProvider.GetRequiredService<LinearConnectionInvoker>();
        if (await invoker.ReadApiKeyAsync(connectionId, cancellationToken) == null)
        {
            return [];
        }

        var createIssue = AIFunctionFactory.Create(
            (Func<Guid, string, string?, LinearIssueProperties?, CancellationToken, Task<LinearIssue>>)CreateIssueAsync,
            new AIFunctionFactoryOptions
            {
                Name = $"{context.Alias}__create_issue",
                Description =
                    "Create a Linear issue with optional status, priority, assignee, labels, and project. Use this connection's lookup tools to find the IDs.",
            }
        );
        var updateIssue = AIFunctionFactory.Create(
            (Func<string, LinearIssueProperties?, Guid[]?, bool, bool, CancellationToken, Task<LinearIssue>>)
                UpdateIssueAsync,
            new AIFunctionFactoryOptions
            {
                Name = $"{context.Alias}__update_issue",
                Description =
                    "Update the status, priority, assignee, labels, or project of a Linear issue. Use this connection's lookup tools to find property IDs.",
            }
        );
        var createComment = AIFunctionFactory.Create(
            (Func<string, string, CancellationToken, Task<LinearComment>>)CreateCommentAsync,
            new AIFunctionFactoryOptions
            {
                Name = $"{context.Alias}__create_comment",
                Description = "Post a new comment on an existing Linear issue.",
            }
        );
        return
        [
            new ApprovalRequiredAIFunction(createIssue),
            new ApprovalRequiredAIFunction(updateIssue),
            new ApprovalRequiredAIFunction(createComment),
        ];

        async Task<LinearIssue> CreateIssueAsync(
            [Description("The UUID of the Linear team that will own the issue.")] Guid teamId,
            [Description("Title of the new issue.")] string title,
            [Description("Optional Markdown description for the new issue.")] string? description = null,
            [Description("Optional issue properties to set during creation.")] LinearIssueProperties? properties = null,
            CancellationToken invocationCancellationToken = default
        )
        {
            await using var scope = _serviceScopeFactory.CreateAsyncScope();
            var scopedInvoker = scope.ServiceProvider.GetRequiredService<LinearConnectionInvoker>();
            return await scopedInvoker.CreateIssueAsync(
                connectionId,
                teamId,
                title,
                description,
                properties,
                invocationCancellationToken
            );
        }

        async Task<LinearIssue> UpdateIssueAsync(
            [Description("Linear issue UUID or identifier, such as ENG-123.")] string issueId,
            [Description("Issue properties to change. Omitted properties keep their current values.")]
                LinearIssueProperties? properties = null,
            [Description("Linear label UUIDs to remove from the issue.")] Guid[]? removeLabelIds = null,
            [Description("Unassign the issue.")] bool clearAssignee = false,
            [Description("Remove the issue from its project and milestone.")] bool clearProject = false,
            CancellationToken invocationCancellationToken = default
        )
        {
            await using var scope = _serviceScopeFactory.CreateAsyncScope();
            var scopedInvoker = scope.ServiceProvider.GetRequiredService<LinearConnectionInvoker>();
            return await scopedInvoker.UpdateIssueAsync(
                connectionId,
                issueId,
                properties,
                removeLabelIds,
                clearAssignee,
                clearProject,
                invocationCancellationToken
            );
        }

        async Task<LinearComment> CreateCommentAsync(
            [Description("Linear issue UUID or identifier, such as ENG-123.")] string issueId,
            [Description("Comment body in Markdown.")] string body,
            CancellationToken invocationCancellationToken
        )
        {
            await using var scope = _serviceScopeFactory.CreateAsyncScope();
            var scopedInvoker = scope.ServiceProvider.GetRequiredService<LinearConnectionInvoker>();
            return await scopedInvoker.CreateCommentAsync(connectionId, issueId, body, invocationCancellationToken);
        }
    }
}
