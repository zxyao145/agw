using Agw.Shared.Utils;

namespace Agw.Projects.Infrastructure.ExecutionTraces;

internal static class ExecutionTraceQueryValidation
{
    public static string? NormalizeTraceId(string traceId) =>
        string.IsNullOrEmpty(traceId)
        || traceId.Length != 32
        || !traceId.All(Uri.IsHexDigit)
        || traceId.All(character => character == '0')
            ? null
            : traceId.ToLowerInvariant();

    public static bool IsValidOptionalEndpoint(string? address) =>
        string.IsNullOrWhiteSpace(address)
        || HttpEndpoint.TryCreate(address.Trim(), out var endpoint)
            && string.IsNullOrEmpty(endpoint.Query)
            && string.IsNullOrEmpty(endpoint.Fragment)
            && string.IsNullOrEmpty(endpoint.UserInfo);
}
