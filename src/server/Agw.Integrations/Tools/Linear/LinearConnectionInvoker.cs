using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Agw.Integrations.Application.Credentials;
using Agw.Integrations.Domain.Plugins;
using Agw.Shared.Exceptions;

namespace Agw.Integrations.Tools.Linear;

internal sealed class LinearConnectionInvoker
{
    internal const string WriteApiKeyFieldId = "issue-api-key";
    internal const string HttpClientName = nameof(LinearConnectionInvoker);

    private const string IssueCreateMutation = """
        mutation IssueCreate($input: IssueCreateInput!) {
          issueCreate(input: $input) {
            success
            issue { id identifier title url }
          }
        }
        """;

    private const string IssueUpdateMutation = """
        mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
          issueUpdate(id: $id, input: $input) {
            success
            issue { id identifier title url }
          }
        }
        """;

    private const string CommentCreateMutation = """
        mutation CommentCreate($input: CommentCreateInput!) {
          commentCreate(input: $input) {
            success
            comment { id url }
          }
        }
        """;

    private readonly ConnectionCredentialReader _credentials;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly TimeProvider _timeProvider;

    public LinearConnectionInvoker(
        ConnectionCredentialReader credentials,
        IHttpClientFactory httpClientFactory,
        TimeProvider timeProvider
    )
    {
        _credentials = credentials;
        _httpClientFactory = httpClientFactory;
        _timeProvider = timeProvider;
    }

    internal async Task<string?> ReadApiKeyAsync(Guid connectionId, CancellationToken cancellationToken)
    {
        var credential = await _credentials.ReadReadyConnectionAsync(
            connectionId,
            IntegrationCredentialSlots.ConnectionField(WriteApiKeyFieldId),
            cancellationToken
        );
        return credential == null || credential.ExpiresAtUtc <= _timeProvider.GetUtcNow() ? null : credential.Value;
    }

    public async Task<LinearIssue> CreateIssueAsync(
        Guid connectionId,
        Guid teamId,
        string title,
        string? description,
        LinearIssueProperties? properties,
        CancellationToken cancellationToken
    )
    {
        var input = (properties ?? new LinearIssueProperties()).BuildCreateInput(teamId, title, description);
        var data = await SendMutationAsync<IssueCreateData>(
            connectionId,
            IssueCreateMutation,
            new { input },
            "issue creation",
            cancellationToken
        );
        if (data?.IssueCreate is not { Success: true, Issue: { } issue })
        {
            throw new AgwException(
                ErrorCodes.ToolExecutionFailed,
                "Linear did not confirm issue creation. Check the team UUID and the API key's permissions."
            );
        }

        return issue;
    }

    public async Task<LinearIssue> UpdateIssueAsync(
        Guid connectionId,
        string issueId,
        LinearIssueProperties? properties,
        Guid[]? removeLabelIds,
        bool clearAssignee,
        bool clearProject,
        CancellationToken cancellationToken
    )
    {
        if (string.IsNullOrWhiteSpace(issueId))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "A Linear issue UUID or identifier is required.");
        }

        var input = (properties ?? new LinearIssueProperties()).BuildUpdateInput(
            removeLabelIds,
            clearAssignee,
            clearProject
        );
        var data = await SendMutationAsync<IssueUpdateData>(
            connectionId,
            IssueUpdateMutation,
            new { id = issueId.Trim(), input },
            "issue update",
            cancellationToken
        );
        if (data?.IssueUpdate is not { Success: true, Issue: { } issue })
        {
            throw new AgwException(
                ErrorCodes.ToolExecutionFailed,
                "Linear did not confirm the issue update. Check the issue identifier, property values, and API key permissions."
            );
        }

        return issue;
    }

    public async Task<LinearComment> CreateCommentAsync(
        Guid connectionId,
        string issueId,
        string body,
        CancellationToken cancellationToken
    )
    {
        if (string.IsNullOrWhiteSpace(issueId) || string.IsNullOrWhiteSpace(body))
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "A Linear issue UUID or identifier and comment body are required."
            );
        }

        var data = await SendMutationAsync<CommentCreateData>(
            connectionId,
            CommentCreateMutation,
            new { input = new { issueId = issueId.Trim(), body } },
            "comment creation",
            cancellationToken
        );
        if (data?.CommentCreate is not { Success: true, Comment: { } comment })
        {
            throw new AgwException(
                ErrorCodes.ToolExecutionFailed,
                "Linear did not confirm comment creation. Check the issue identifier and the API key's permissions."
            );
        }

        return comment;
    }

    private async Task<TData?> SendMutationAsync<TData>(
        Guid connectionId,
        string mutation,
        object variables,
        string operation,
        CancellationToken cancellationToken
    )
        where TData : class
    {
        var apiKey = await ReadApiKeyAsync(connectionId, cancellationToken);
        if (!AuthenticationHeaderValue.TryParse(apiKey, out var authorization) || authorization.Parameter != null)
        {
            throw new AgwException(
                ErrorCodes.IntegrationCredentialUnavailable,
                "Set a valid write API key on an enabled, validated Linear connection."
            );
        }

        using var client = _httpClientFactory.CreateClient(HttpClientName);
        using var request = new HttpRequestMessage(HttpMethod.Post, "https://api.linear.app/graphql");
        request.Headers.Authorization = authorization;
        request.Content = JsonContent.Create(new { query = mutation, variables });

        using var response = await client.SendAsync(request, cancellationToken);
        if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            throw new AgwException(
                ErrorCodes.IntegrationCredentialUnavailable,
                "Linear rejected the write API key. Check its permissions and access to the target team."
            );
        }

        if (!response.IsSuccessStatusCode)
        {
            throw new AgwException(
                ErrorCodes.ToolExecutionFailed,
                $"Linear did not confirm {operation} (HTTP {(int)response.StatusCode})."
            );
        }

        var result = await response.Content.ReadFromJsonAsync<GraphQlResponse<TData>>(cancellationToken);
        return result?.Errors is { Length: > 0 } ? null : result?.Data;
    }

    private sealed record GraphQlResponse<TData>(TData? Data, JsonElement[]? Errors);

    private sealed record IssueCreateData(IssuePayload? IssueCreate);

    private sealed record IssueUpdateData(IssuePayload? IssueUpdate);

    private sealed record IssuePayload(bool Success, LinearIssue? Issue);

    private sealed record CommentCreateData(CommentCreatePayload? CommentCreate);

    private sealed record CommentCreatePayload(bool Success, LinearComment? Comment);
}

internal sealed record LinearIssue(Guid Id, string Identifier, string Title, string Url);

internal sealed record LinearComment(Guid Id, string Url);
