namespace Agw.Shared.Coordination;

public static class ProjectLifecycleLock
{
    private const string ResourcePrefix = "project-lifecycle:";

    public static string GetResourceName(Guid projectId) => $"{ResourcePrefix}{projectId:D}";

    public static bool IsResourceName(string resourceName) =>
        resourceName.StartsWith(ResourcePrefix, StringComparison.Ordinal);
}
