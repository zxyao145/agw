namespace Agw.Projects.Infrastructure.ExecutionTraces;

public sealed class JaegerExecutionTraceReaderOptions
{
    public const string SectionName = "Traces:Jaeger";

    public string? Endpoint { get; set; }

    public int TimeoutSeconds { get; set; } = 15;

    public int MaxResponseBytes { get; set; } = 8 * 1024 * 1024;

    public static bool IsValid(JaegerExecutionTraceReaderOptions options) =>
        ExecutionTraceQueryValidation.IsValidOptionalEndpoint(options.Endpoint)
        && options.TimeoutSeconds is >= 1 and <= 120
        && options.MaxResponseBytes > 0;
}
