using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class RepositoryBranchOperations
{
    public async Task<RepositoryBranchUpdate> EditHistoryAsync(
        string root,
        string repository,
        RepositoryHistoryEdit edit,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var token = lease.Token;
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, token);
        var branch = await _refs.ResolveLocalBranchAsync(main, edit.Branch, token);
        if (branch.Commit != edit.ExpectedHead)
            throw Moved(branch.Name);
        if (!GitRefs.IsCommitId(edit.Commit))
            throw new AgwException(ErrorCodes.InvalidParam, "Select a commit by its full ID.");
        var selected = await _refs.ReadCommitRecordAsync(
            main,
            (await _refs.ResolveAsync(main, edit.Commit, token)).Commit,
            token
        );
        if (edit.Action == "reset")
        {
            if (edit.Mode is not ("soft" or "mixed" or "hard"))
                throw new AgwException(ErrorCodes.InvalidParam, "Select a reset mode.");
            var checkout = await _refs.ReadCheckoutAsync(root, main, branch.Name, token);
            if (checkout?.RelativePath is not { } relative)
                throw new AgwException(
                    ErrorCodes.RepositoryStateConflict,
                    "Reset requires a checkout in this Project."
                );
            var path = RepositoryLayout.RequireCheckoutPath(root, relative);
            await RepositoryLayout.RequireSameRepositoryAsync(_git, main, path, token);
            await RepositoryLayout.RequireNoOperationInProgressAsync(_git, path, token);
            await RequireHeadAsync(path, branch.Name, branch.Commit, token);
            lease.ThrowIfLost();
            await _git.RunCheckedAsync(
                path,
                ["reset", $"--{edit.Mode}", "--no-recurse-submodules", selected.Id, "--"],
                CancellationToken.None
            );
            return Update(branch.Name, branch.Commit, selected.Id, []);
        }

        await _git.RequireVersionAsync(MinimumGitVersion, token);
        RepositoryBranchUpdate update;
        if (edit.Action == "revert")
        {
            var parent = selected.Parents.FirstOrDefault() ?? await CreateEmptyBaseCommitAsync(main, token);
            var tree = await ComputeReplayTreeAsync(
                main,
                selected.Id,
                branch.Commit,
                selected,
                branch.Name,
                null,
                token,
                parent
            );
            if (await TreesEqualAsync(main, tree, branch.Commit, token))
                throw new AgwException(ErrorCodes.RepositoryStateConflict, "This revert would have no effect.");
            var message = $"Revert \"{selected.Subject}\"\n\nThis reverts commit {selected.Id}.\n";
            var commit = await CommitTreeAsync(main, tree, [branch.Commit], message, null, token);
            update = Update(branch.Name, branch.Commit, commit, [commit]);
        }
        else if (edit.Action is "rebase" or "drop")
            update = await RewriteAsync(main, branch, selected, edit, token);
        else
            throw new AgwException(ErrorCodes.InvalidParam, "Unknown history operation.");
        return await ApplyBranchAsync(root, main, repository, update, edit.Action, lease);
    }

    private async Task<RepositoryBranchUpdate> RewriteAsync(
        string main,
        GitReference branch,
        RepositoryCommit selected,
        RepositoryHistoryEdit edit,
        CancellationToken ct
    )
    {
        var commits = await _refs.ReadCommitsAsync(
            main,
            ["--first-parent", $"--max-count={MaxCherryPickCommits}", branch.Commit],
            ct
        );
        var last = Array.FindIndex(commits, item => item.Id == selected.Id);
        if (last < 0 || commits.Take(last + 1).Any(item => item.Parents.Length > 1))
            throw new AgwException(
                ErrorCodes.InvalidParam,
                $"Select a linear range within the last {MaxCherryPickCommits} commits."
            );
        var range = commits.Take(last + 1).Reverse().ToDictionary(item => item.Id);
        var steps =
            edit.Action == "drop"
                ? range.Keys.Select(id => new RepositoryRebaseStep(id, id == selected.Id ? "drop" : "pick")).ToArray()
                : edit.Steps;
        if (
            steps is null
            || steps.Length != range.Count
            || steps.Any(step => step is null)
            || !range.Keys.ToHashSet().SetEquals(steps.Select(step => step.Commit))
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Include each commit in the range exactly once.");

        // 生成全部提交后再移动分支。Move the branch only when every step succeeds.
        var tip = selected.Parents.FirstOrDefault();
        var created = new List<string>();
        string? empty = null;
        string? groupParent = null;
        CommitAuthor? author = null;
        var message = "";
        foreach (var step in steps)
        {
            if (step.Action == "drop")
                continue;
            var source = range[step.Commit];
            if (step.Action is "pick" or "reword")
            {
                groupParent = tip;
                author = await ReadCommitAuthorAsync(main, source.Id, ct);
                message =
                    step.Action == "pick"
                        ? await _refs.ReadCommitMessageAsync(main, source.Id, ct)
                        : step.Message?.Trim() ?? "";
                if (string.IsNullOrWhiteSpace(message) && step.Action == "reword")
                    throw new AgwException(ErrorCodes.InvalidParam, "Enter a commit message.");
            }
            else if (step.Action is "squash" or "fixup" && created.Count > 0)
            {
                created.RemoveAt(created.Count - 1);
                if (step.Action == "squash")
                    message = $"{message.TrimEnd()}\n\n{await _refs.ReadCommitMessageAsync(main, source.Id, ct)}";
            }
            else
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Start with pick or reword and use valid rebase actions."
                );
            var parent = source.Parents.FirstOrDefault() ?? (empty ??= await CreateEmptyBaseCommitAsync(main, ct));
            var current = tip ?? (empty ??= await CreateEmptyBaseCommitAsync(main, ct));
            var tree = await ComputeReplayTreeAsync(main, parent, current, source, branch.Name, selected.Id, ct);
            tip = await CommitTreeAsync(main, tree, groupParent is null ? [] : [groupParent], message, author, ct);
            created.Add(tip);
        }
        if (tip is null)
            throw new AgwException(ErrorCodes.InvalidParam, "Keep at least one commit on the branch.");
        return Update(branch.Name, branch.Commit, tip, created.ToArray());
    }
}
