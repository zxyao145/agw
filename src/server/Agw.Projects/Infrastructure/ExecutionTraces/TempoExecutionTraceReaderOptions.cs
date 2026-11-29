namespace Agw.Projects.Infrastructure.ExecutionTraces;

public sealed class TempoExecutionTraceReaderOptions
{
    public const string SectionName = "ExecutionTraces:Tempo";

    public string? Endpoint { get; set; }

    public string? Username { get; set; }

    public string? Password { get; set; }

    public string? TenantId { get; set; }

    public int TimeoutSeconds { get; set; } = 15;

    public int MaxResponseBytes { get; set; } = 8 * 1024 * 1024;

    public static bool IsValid(TempoExecutionTraceReaderOptions options)
    {
        var endpointValid =
            string.IsNullOrWhiteSpace(options.Endpoint)
            || Uri.TryCreate(options.Endpoint.Trim(), UriKind.Absolute, out var endpoint)
                && (endpoint.Scheme == Uri.UriSchemeHttp || endpoint.Scheme == Uri.UriSchemeHttps)
                && string.IsNullOrEmpty(endpoint.Query)
                && string.IsNullOrEmpty(endpoint.Fragment)
                && string.IsNullOrEmpty(endpoint.UserInfo);
        var hasUsername = !string.IsNullOrEmpty(options.Username);
        var hasPassword = !string.IsNullOrEmpty(options.Password);
        var credentialsValid =
            hasUsername == hasPassword
            && (!hasUsername || options.Username!.IndexOf(':') < 0)
            && !ContainsLineBreak(options.Username)
            && !ContainsLineBreak(options.Password);

        return endpointValid
            && credentialsValid
            && !ContainsLineBreak(options.TenantId)
            && options.TimeoutSeconds is >= 1 and <= 120
            && options.MaxResponseBytes > 0;
    }

    private static bool ContainsLineBreak(string? value) => value?.IndexOfAny(['\r', '\n']) >= 0;
}
