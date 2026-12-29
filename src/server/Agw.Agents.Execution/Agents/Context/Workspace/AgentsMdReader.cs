using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Shared.Utils;
using Agw.Tools.Impl.ToolBlocks.Storage;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.Context.Workspace;

internal sealed class AgentsMdReader
{
    private readonly IAgwFileSystemResolver _resolver;
    private readonly Guid _projectId;
    private readonly ProjectWorkspaceSnapshot _workspace;
    private readonly ILogger _logger;
    private readonly ProjectWorkspaceDirectory[] _roots;

    public AgentsMdReader(
        IAgwFileSystemResolver resolver,
        Guid projectId,
        ProjectWorkspaceSnapshot workspace,
        ILogger logger
    )
    {
        _resolver = resolver;
        _projectId = projectId;
        _workspace = workspace;
        _logger = logger;
        _roots = [new(Guid.Empty, workspace.Workspace), .. workspace.AdditionalDirectories];
    }

    internal async Task AuthorizeAsync(CancellationToken cancellationToken)
    {
        if (await _resolver.ResolveSnapshotAsync(_projectId, _workspace, null, cancellationToken) == null)
            throw new AgwException(ErrorCodes.ResourceNotFound, "Project was not found.");
    }

    internal IEnumerable<string> ResolveDirectories(
        string path,
        string? directoryId,
        bool directory,
        bool mention = false
    )
    {
        var id = Guid.Empty;
        if (directoryId != null && (!Guid.TryParse(directoryId, out id) || id == Guid.Empty))
            yield break;
        var selected = _roots.FirstOrDefault(root => root.Id == id);
        if (selected == null || path.Contains('\0') || (!mention && Path.IsPathRooted(path)))
            yield break;

        var full = Path.GetFullPath(path, selected.Path);
        if (!Path.IsPathFullyQualified(path) && !ProjectWorkspacePaths.IsSameOrBelow(full, selected.Path))
            yield break;
        var root = FindRoot(full);
        if (root == null)
            yield break;

        // 嵌套的工作目录独立生效，只检查最深匹配目录以内的路径。
        // A nested workspace starts its own instruction chain, regardless of the selected alias.
        var current =
            directory || Path.EndsInDirectorySeparator(path)
                ? Path.TrimEndingDirectorySeparator(full)
                : Path.GetDirectoryName(full);
        var chain = new Stack<string>();
        while (current != null && ProjectWorkspacePaths.IsSameOrBelow(current, root.Path))
        {
            chain.Push(current);
            if (ProjectWorkspacePaths.Comparer.Equals(current, root.Path))
                break;
            current = Path.GetDirectoryName(current);
        }
        foreach (var item in chain)
            yield return item;
    }

    private ProjectWorkspaceDirectory? FindRoot(string path) =>
        _roots.Where(root => ProjectWorkspacePaths.IsSameOrBelow(path, root.Path)).MaxBy(root => root.Path.Length);

    internal string Describe(string directory)
    {
        var root = FindRoot(directory)!;
        var relative = Path.GetRelativePath(root.Path, Path.Combine(directory, "AGENTS.md"));
        return root.Id == Guid.Empty ? $"{relative} (primary workspace)" : $"{relative} (directoryId={root.Id:D})";
    }

    internal async Task<string?> ReadAsync(
        string directory,
        AgentsMdTurnState state,
        CancellationToken cancellationToken
    )
    {
        var root = FindRoot(directory)!;
        var store = new ProjectAgentFileStore(
            _resolver,
            _projectId,
            null,
            _workspace,
            root.Id == Guid.Empty ? null : root.Id
        );
        var file = Path.Combine(directory, "AGENTS.md");
        try
        {
            var text = await store.ReadAsync(Path.GetRelativePath(root.Path, file), cancellationToken);
            return string.IsNullOrWhiteSpace(text) ? null : text;
        }
        catch (Exception ex) when (IsDocumentFailure(ex))
        {
            cancellationToken.ThrowIfCancellationRequested();
            _logger.LogWarning(ex, "Could not load project instructions from {File}", file);
            state.Warn($"Could not load '{file}': {ex.Message} Continuing with the available instructions.");
            return null;
        }
    }

    private static bool IsDocumentFailure(Exception exception) =>
        exception is IOException or UnauthorizedAccessException
        || exception is AgwException error
            && (
                error.Code == ErrorCodes.InvalidParam.Code
                || error.Code == ErrorCodes.FilePathOutsideRoot.Code
                || error.Code == ErrorCodes.FileNotFound.Code
                || error.Code == ErrorCodes.FileOperationFailed.Code
            );
}
