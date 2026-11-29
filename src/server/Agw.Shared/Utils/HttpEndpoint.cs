using System.Diagnostics.CodeAnalysis;

namespace Agw.Shared.Utils;

public static class HttpEndpoint
{
    public static bool TryCreate(string? address, [NotNullWhen(true)] out Uri? uri) =>
        Uri.TryCreate(address, UriKind.Absolute, out uri)
        && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps)
        && uri.Host.Length > 0;
}
