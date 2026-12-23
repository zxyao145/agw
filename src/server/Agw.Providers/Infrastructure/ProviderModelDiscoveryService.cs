using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Agw.Providers.Application;
using Agw.Providers.Contracts;
using Agw.Providers.Contracts.Manager;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Logging;
using OllamaSharp;
using OllamaSharp.Models.Exceptions;

namespace Agw.Providers.Infrastructure;

public class ProviderModelDiscoveryService : IProviderModelDiscoveryService
{
    internal const string AnthropicClientName = "AnthropicModelDiscovery";
    private const string AnthropicVersion = "2023-06-01";
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ILogger<ProviderModelDiscoveryService> _logger;

    public ProviderModelDiscoveryService(
        IHttpClientFactory httpClientFactory,
        ILogger<ProviderModelDiscoveryService> logger
    )
    {
        _httpClientFactory = httpClientFactory;
        _logger = logger;
    }

    public async Task<ProviderModelDiscoveryResponse> DiscoverAsync(
        ProviderModelDiscoveryRequest request,
        CancellationToken cancellationToken = default
    )
    {
        return request.ProviderType switch
        {
            ProviderType.OpenAIChatCompletions or ProviderType.OpenAIResponses or ProviderType.Anthropic =>
                await DiscoverApiModelsAsync(request, cancellationToken).ConfigureAwait(false),
            ProviderType.OllamaNative => await DiscoverOllamaModelsAsync(request, cancellationToken)
                .ConfigureAwait(false),
            _ => throw new AgwException(
                ErrorCodes.UnsupportedProviderType,
                $"Provider type '{request.ProviderType}' does not support model discovery."
            ),
        };
    }

    private async Task<ProviderModelDiscoveryResponse> DiscoverApiModelsAsync(
        ProviderModelDiscoveryRequest request,
        CancellationToken cancellationToken
    )
    {
        if (string.IsNullOrWhiteSpace(request.ApiKey))
        {
            throw new AgwException(ErrorCodes.ProviderModelDiscoveryApiKeyRequired);
        }

        var isAnthropic = request.ProviderType == ProviderType.Anthropic;
        var modelsUri = GetModelsUri(request.Endpoint, isAnthropic);
        using var client = isAnthropic
            ? _httpClientFactory.CreateClient(AnthropicClientName)
            : _httpClientFactory.CreateClient();
        if (isAnthropic)
        {
            client.DefaultRequestHeaders.Add("x-api-key", request.ApiKey.Trim());
            client.DefaultRequestHeaders.Add("anthropic-version", AnthropicVersion);
        }
        else
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", request.ApiKey.Trim());
        }

        var names = new List<string?>();
        var cursors = new HashSet<string>(StringComparer.Ordinal);
        var pageUri = modelsUri;
        while (true)
        {
            using var page = await GetModelPageAsync(client, pageUri, cancellationToken).ConfigureAwait(false);
            names.AddRange(ReadModelIds(page.RootElement));
            var cursor = isAnthropic ? GetAnthropicCursor(page.RootElement) : null;
            if (cursor is null)
            {
                return CreateResponse(names);
            }
            if (!cursors.Add(cursor))
            {
                throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
            }
            pageUri = QueryHelpers.AddQueryString(modelsUri, "after_id", cursor);
        }
    }

    private static string GetModelsUri(string endpoint, bool isAnthropic)
    {
        if (
            !Uri.TryCreate(endpoint, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
        )
        {
            throw new AgwException(ErrorCodes.InvalidUrl, "Provider endpoint must be an absolute HTTP(S) URL.");
        }

        var path = uri.AbsolutePath.TrimEnd('/');
        if (isAnthropic && !path.EndsWith("/v1", StringComparison.Ordinal))
        {
            path = $"{path}/v1";
        }
        var modelsUri = new UriBuilder(uri) { Path = $"{path}/models" };
        return modelsUri.Uri.AbsoluteUri;
    }

    private static async Task<JsonDocument> GetModelPageAsync(
        HttpClient client,
        string pageUri,
        CancellationToken cancellationToken
    )
    {
        try
        {
            using var response = await client
                .GetAsync(pageUri, HttpCompletionOption.ResponseHeadersRead, cancellationToken)
                .ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                throw new AgwException(
                    ErrorCodes.ProviderModelDiscoveryFailed,
                    $"Provider model discovery returned HTTP {(int)response.StatusCode}."
                );
            }

            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
            return await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException)
        {
            throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
        }
    }

    private static IEnumerable<string?> ReadModelIds(JsonElement page)
    {
        if (
            page.ValueKind != JsonValueKind.Object
            || !page.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Array
        )
        {
            throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
        }

        foreach (var item in data.EnumerateArray())
        {
            if (
                item.ValueKind == JsonValueKind.Object
                && item.TryGetProperty("id", out var id)
                && id.ValueKind == JsonValueKind.String
            )
            {
                yield return id.GetString();
            }
        }
    }

    private static string? GetAnthropicCursor(JsonElement page)
    {
        if (!page.TryGetProperty("has_more", out var hasMore) || hasMore.ValueKind == JsonValueKind.False)
        {
            return null;
        }
        if (
            hasMore.ValueKind != JsonValueKind.True
            || !page.TryGetProperty("last_id", out var lastId)
            || lastId.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(lastId.GetString())
        )
        {
            throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
        }
        return lastId.GetString();
    }

    private async Task<ProviderModelDiscoveryResponse> DiscoverOllamaModelsAsync(
        ProviderModelDiscoveryRequest request,
        CancellationToken cancellationToken
    )
    {
        // SDK 使用 api/tags 等相对路径，BaseAddress 以 / 结尾才能保留 Endpoint 的路径前缀。
        // The SDK sends relative paths such as api/tags; a trailing slash keeps the endpoint path prefix.
        if (
            !Uri.TryCreate($"{request.Endpoint.Trim().TrimEnd('/')}/", UriKind.Absolute, out var baseAddress)
            || (baseAddress.Scheme != Uri.UriSchemeHttp && baseAddress.Scheme != Uri.UriSchemeHttps)
        )
        {
            throw new AgwException(ErrorCodes.InvalidUrl, "Provider endpoint must be an absolute HTTP(S) URL.");
        }

        using var httpClient = _httpClientFactory.CreateClient();
        httpClient.BaseAddress = baseAddress;
        if (!string.IsNullOrWhiteSpace(request.ApiKey))
        {
            httpClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue(
                "Bearer",
                request.ApiKey.Trim()
            );
        }

        using var client = new OllamaApiClient(httpClient);
        try
        {
            var models = await client.ListLocalModelsAsync(cancellationToken).ConfigureAwait(false);
            if (models == null)
            {
                throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
            }

            var catalog = CreateResponse(models.Select(model => model.Name));
            if (catalog.ModelNames.Count == 0)
            {
                return catalog;
            }

            try
            {
                var running =
                    await client.ListRunningModelsAsync(cancellationToken).ConfigureAwait(false)
                    ?? throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
                var windows = running
                    .Where(model =>
                        model.ContextLength > 1 && catalog.ModelNames.Contains(model.Name, StringComparer.Ordinal)
                    )
                    .GroupBy(model => model.Name, StringComparer.Ordinal)
                    .ToDictionary(group => group.Key, group => group.Min(model => model.ContextLength));
                return catalog with { OllamaContextWindows = windows };
            }
            catch (HttpRequestException exception)
                when (exception.StatusCode
                        is HttpStatusCode.NotFound
                            or HttpStatusCode.Unauthorized
                            or HttpStatusCode.MethodNotAllowed
                            or HttpStatusCode.NotImplemented
                            or HttpStatusCode.Forbidden
                )
            {
                // 部分 Ollama 网关仅开放模型目录，已加载窗口是可选信息。
                // Some Ollama gateways expose only the catalog. Loaded context windows are optional.
                _logger.LogWarning(exception, "Ollama model discovery could not access the running model list");
                return catalog;
            }
        }
        catch (AgwException)
        {
            throw;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException or OllamaException)
        {
            throw new AgwException(ErrorCodes.ProviderModelDiscoveryFailed);
        }
    }

    private static ProviderModelDiscoveryResponse CreateResponse(IEnumerable<string?> modelNames)
    {
        var names = new List<string>();
        var seenNames = new HashSet<string>(StringComparer.Ordinal);
        foreach (var modelName in modelNames.Select(name => name?.Trim()))
        {
            if (!string.IsNullOrEmpty(modelName) && seenNames.Add(modelName))
            {
                names.Add(modelName);
            }
        }

        return new ProviderModelDiscoveryResponse(names);
    }
}
