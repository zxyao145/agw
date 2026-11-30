using Agw.Files.Infrastructure.Git;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Coordination;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Files.Tests;

internal sealed class RepositoryGitTestServices
{
    public RepositoryGitTestServices()
    {
        var git = new GitCli();
        var refs = new GitRefs(git);
        var locks = new FilePathLocks(new InMemoryApplicationLock());
        History = new RepositoryHistory(git, refs);
        BranchOperations = new RepositoryBranchOperations(
            git,
            refs,
            History,
            locks,
            NullLogger<RepositoryBranchOperations>.Instance
        );
        Workspace = new RepositoryWorkspace(locks, git, refs);
    }

    public RepositoryHistory History { get; }
    public RepositoryBranchOperations BranchOperations { get; }
    public RepositoryWorkspace Workspace { get; }
}
