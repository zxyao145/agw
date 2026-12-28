using System.Security.Cryptography;
using System.Text;

namespace Agw.Shared.Coordination;

public static class FilePathLock
{
    private const string ResourcePrefix = "files:path:";

    private static readonly bool CaseInsensitivePaths = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS();

    public static string GetResourceName(string physicalPath)
    {
        var identity = CaseInsensitivePaths ? physicalPath.ToLowerInvariant() : physicalPath;
        return ResourcePrefix + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(identity)));
    }

    public static bool IsResourceName(string resourceName) =>
        resourceName.StartsWith(ResourcePrefix, StringComparison.Ordinal);
}
