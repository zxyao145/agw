using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Agw.Shared.Exceptions;

namespace Agw.Extensions.Linear;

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

    private readonly IHttpClientFactory _httpClientFactory;
    private readonly JsonSerializerOptions _serializerOptions;

    public LinearConnectionInvoker(IHttpClientFactory httpClientFactory, JsonSerializerOptions serializerOptions)
    {
        _httpClientFactory = httpClientFactory;
        _serializerOptions = serializerOptions;
    }

    internal Task<string?> ReadApiKeyAsync(
        Func<string, CancellationToken, Task<string?>> readCredentialAsync,
        CancellationToken cancellationToken
    ) => readCredentialAsync(WriteApiKeyFieldId, cancellationToken);

    public async Task<LinearIssue> CreateIssueAsync(
        Func<string, CancellationToken, Task<string?>> readCredentialAsync,
        Guid teamId,
        string title,
        string? description,
        LinearIssueProperties? properties,
        CancellationToken cancellationToken
    )
    {
        var input = (properties ?? new LinearIssueProperties()).BuildCreateInput(teamId, title, description);
        var data = await SendMutationAsync<LinearIssueCreateVariables, LinearIssueCreateData>(
            readCredentialAsync,
            IssueCreateMutation,
            new LinearIssueCreateVariables(input),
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
        Func<string, CancellationToken, Task<string?>> readCredentialAsync,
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
        var data = await SendMutationAsync<LinearIssueUpdateVariables, LinearIssueUpdateData>(
            readCredentialAsync,
            IssueUpdateMutation,
            new LinearIssueUpdateVariables(issueId.Trim(), input),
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
        Func<string, CancellationToken, Task<string?>> readCredentialAsync,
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

        var data = await SendMutationAsync<LinearCommentCreateVariables, LinearCommentCreateData>(
            readCredentialAsync,
            CommentCreateMutation,
            new LinearCommentCreateVariables(new LinearCommentCreateInput(issueId.Trim(), body)),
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

    private async Task<TData?> SendMutationAsync<TVariables, TData>(
        Func<string, CancellationToken, Task<string?>> readCredentialAsync,
        string mutation,
        TVariables variables,
        string operation,
        CancellationToken cancellationToken
    )
        where TData : class
    {
        var apiKey = await ReadApiKeyAsync(readCredentialAsync, cancellationToken);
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
        var graphQlRequest = new LinearGraphQlRequest<TVariables>(mutation, variables);
        var requestTypeInfo =
            (JsonTypeInfo<LinearGraphQlRequest<TVariables>>)
                _serializerOptions.GetTypeInfo(typeof(LinearGraphQlRequest<TVariables>));
        request.Content = JsonContent.Create(graphQlRequest, requestTypeInfo);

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

        var responseTypeInfo =
            (JsonTypeInfo<LinearGraphQlResponse<TData>>)
                _serializerOptions.GetTypeInfo(typeof(LinearGraphQlResponse<TData>));
        var result = await response.Content.ReadFromJsonAsync(responseTypeInfo, cancellationToken);
        return result?.Errors is { Length: > 0 } ? null : result?.Data;
    }
}

internal sealed record LinearGraphQlRequest<TVariables>(string Query, TVariables Variables);

internal sealed record LinearGraphQlResponse<TData>(TData? Data, JsonElement[]? Errors);

internal sealed record LinearIssueCreateVariables(Dictionary<string, object?> Input);

internal sealed record LinearIssueUpdateVariables(string Id, Dictionary<string, object?> Input);

internal sealed record LinearCommentCreateVariables(LinearCommentCreateInput Input);

internal sealed record LinearCommentCreateInput(string IssueId, string Body);

internal sealed record LinearIssueCreateData(LinearIssuePayload? IssueCreate);

internal sealed record LinearIssueUpdateData(LinearIssuePayload? IssueUpdate);

internal sealed record LinearIssuePayload(bool Success, LinearIssue? Issue);

internal sealed record LinearCommentCreateData(LinearCommentCreatePayload? CommentCreate);

internal sealed record LinearCommentCreatePayload(bool Success, LinearComment? Comment);

internal sealed record LinearIssue(Guid Id, string Identifier, string Title, string Url);

internal sealed record LinearComment(Guid Id, string Url);
