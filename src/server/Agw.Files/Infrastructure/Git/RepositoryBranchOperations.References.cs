using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class RepositoryBranchOperations
{
    private static GitRunOptions RemoteOptions(string remote, string? proxyUrl) =>
        new()
        {
            Remote = remote,
            ProxyUrl = proxyUrl,
            FailureErrorCode = ErrorCodes.GitRemoteOperationFailed,
        };

    private static string RequireRemote(string[] remotes, string? remote)
    {
        remote ??= remotes.FirstOrDefault();
        if (string.IsNullOrEmpty(remote) || remote.StartsWith('-') || !remotes.Contains(remote))
            throw new AgwException(ErrorCodes.InvalidParam, "Select a configured remote.");
        return remote;
    }

    private static string RemoteForBranch(string[] remotes, string branch) =>
        remotes.Where(name => branch.StartsWith(name + "/", StringComparison.Ordinal)).MaxBy(name => name.Length)
        ?? throw new AgwException(ErrorCodes.InvalidParam, "A configured remote branch is required.");

    public async Task EditReferenceAsync(string root, string repository, RepositoryRefEdit edit, CancellationToken ct)
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var token = lease.Token;
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, token);
        var name = edit.Name;
        var value = edit.Value ?? "";
        if (
            string.IsNullOrWhiteSpace(name)
            || name.StartsWith('-')
            || name.Any(char.IsControl)
            || value.Any(char.IsControl)
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid reference name or value.");
        var remotes = await _refs.RemotesAsync(main, token);
        string[] args;
        var options = new GitRunOptions();
        switch (edit.Action)
        {
            case "add-remote":
                await _refs.ValidateBranchNameAsync(main, name, token);
                RepositoryWorkspace.ValidateUrl(value);
                args = ["remote", "add", "--", name, value.Trim()];
                break;
            case "rename-remote":
                await _refs.ValidateBranchNameAsync(main, value, token);
                args = ["remote", "rename", "--", RequireRemote(remotes, name), value];
                break;
            case "remove-remote":
                args = ["remote", "remove", "--", RequireRemote(remotes, name)];
                break;
            case "rename-branch":
            case "set-upstream":
                await _refs.ValidateBranchNameAsync(main, name, token);
                await _refs.ResolveLocalBranchAsync(main, name, token);
                if (edit.Action == "rename-branch")
                {
                    await _refs.ValidateBranchNameAsync(main, value, token);
                    if ((await _refs.ReadCheckoutAsync(root, main, name, token))?.CheckedOutOutsideProject == true)
                        throw new AgwException(
                            ErrorCodes.RepositoryStateConflict,
                            "Branch is checked out outside the Project."
                        );
                    args = ["branch", "-m", "--", name, value];
                }
                else if (edit.Value is null)
                    args = ["branch", "--unset-upstream", "--", name];
                else
                {
                    RemoteForBranch(remotes, value);
                    var upstream = GitRefs.RemoteReferencePrefix + value;
                    if (!await _refs.ExistsAsync(main, upstream, token))
                        throw new AgwException(ErrorCodes.InvalidParam, "Select an existing remote branch.");
                    args = ["branch", $"--set-upstream-to={upstream}", "--", name];
                }
                break;
            case "delete-remote-branch":
                var remote = RemoteForBranch(remotes, name);
                var branch = name[(remote.Length + 1)..];
                await _refs.ValidateBranchNameAsync(main, branch, token);
                if (!GitRefs.IsCommitId(value) || branch == "HEAD")
                    throw new AgwException(ErrorCodes.InvalidParam, "Confirm the remote branch commit.");
                var target = GitRefs.LocalReferencePrefix + branch;
                args =
                [
                    "push",
                    "--no-follow-tags",
                    "--recurse-submodules=no",
                    $"--force-with-lease={target}:{value}",
                    "--",
                    remote,
                    $":{target}",
                ];
                options = RemoteOptions(remote, edit.ProxyUrl);
                break;
            case "create-tag":
            case "delete-tag":
            case "push-tag":
                var tag = $"refs/tags/{name}";
                if (!(await _git.RunAsync(main, ["check-ref-format", tag], token)).IsSuccess)
                    throw new AgwException(ErrorCodes.InvalidParam, "Invalid tag name.");
                if (edit.Action == "create-tag")
                {
                    var start = await _refs.ResolveAsync(main, value, token);
                    args = ["tag", "--no-sign", "--", name, start.Commit];
                }
                else if (edit.Action == "delete-tag")
                    args = ["tag", "-d", "--", name];
                else
                {
                    var destination = RequireRemote(remotes, edit.Remote);
                    args = ["push", "--no-follow-tags", "--recurse-submodules=no", "--", destination, $"{tag}:{tag}"];
                    options = RemoteOptions(destination, edit.ProxyUrl);
                }
                break;
            default:
                throw new AgwException(ErrorCodes.InvalidParam, "Unknown reference operation.");
        }
        lease.ThrowIfLost();
        await _git.RunCheckedAsync(main, args, options, token);
    }
}
