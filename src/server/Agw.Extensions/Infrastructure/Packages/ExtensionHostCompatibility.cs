using System.Reflection;
using Agw.Extensions.Contracts;
using Agw.Shared.Exceptions;
using Semver;

namespace Agw.Extensions.Infrastructure.Packages;

public static class ExtensionHostCompatibility
{
    public const int ServerApiVersion = 1;

    public static void Validate(ExtensionManifest manifest)
    {
        var server = manifest.Server;
        if (server is null || server.ApiVersion != ServerApiVersion)
            throw new AgwException(
                ErrorCodes.ExtensionVersionMismatch,
                "The extension Server API version is unsupported."
            );
        if (server.MinHostVersion is not { } minimum)
            return;

        var hostVersion =
            Assembly
                .GetEntryAssembly()
                ?.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
                ?.InformationalVersion
            ?? typeof(ExtensionHostCompatibility)
                .Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
                ?.InformationalVersion;
        if (
            !SemVersion.TryParse(minimum, SemVersionStyles.Strict, out var required)
            || !SemVersion.TryParse(hostVersion, SemVersionStyles.Strict, out var current)
            || current.ComparePrecedenceTo(required) < 0
        )
            throw new AgwException(
                ErrorCodes.ExtensionVersionMismatch,
                "The extension requires a newer Server version."
            );
    }
}
