using System.Net.Http.Json;
using System.Text.Json;
using Agw.Shared.Exceptions;

namespace Agw.Files.Tests.Api;

[Collection(nameof(FilesApiFixture))]
public sealed class RepositoryEndpointsTests
{
    private const string Prefix = "/api/files/repositories";
    private readonly FilesApiFixture _fixture;

    public RepositoryEndpointsTests(FilesApiFixture fixture) => _fixture = fixture;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    [Fact]
    public async Task MergeAsync_MissingQueryOrInvalidBody_ReturnsApiResultError()
    {
        var projectId = Guid.NewGuid();
        foreach (
            var path in new[]
            {
                "branches",
                "log",
                "commit",
                "commit-diff",
                "compare",
                "tree",
                "blob",
                "references",
                "blame",
                "line-diff",
                "file-line-diff",
            }
        )
        {
            using var missingQuery = await _fixture.Client.GetAsync($"{Prefix}/{path}?projectId={projectId}", Token);
            await AssertErrorAsync(missingQuery, ErrorCodes.InvalidParam);
        }

        foreach (var fastForward in new object[] { "invalid", 0, "0" })
        {
            using var invalidMode = await _fixture.Client.PostAsJsonAsync(
                $"{Prefix}/merge",
                new
                {
                    projectId,
                    repository = "example",
                    target = "A",
                    source = "B",
                    fastForward,
                },
                Token
            );
            await AssertErrorAsync(invalidMode, ErrorCodes.InvalidParam);
        }

        using var missingMode = await _fixture.Client.PostAsJsonAsync(
            $"{Prefix}/merge",
            new
            {
                projectId,
                repository = "example",
                target = "A",
                source = "B",
            },
            Token
        );
        await AssertErrorAsync(missingMode, ErrorCodes.InvalidParam);
    }

    [Fact]
    public async Task BranchOperationsAsync_MissingRequiredFields_ReturnsApiResultError()
    {
        var projectId = Guid.NewGuid();
        (string Path, object Body)[] requests =
        [
            ("fetch", new { projectId }),
            ("push", new { projectId, repository = "example" }),
            ("edit-reference", new { projectId, repository = "example" }),
            ("edit-history", new { projectId, repository = "example" }),
            ("stage-lines", new { projectId, repository = "example" }),
            ("discard-change", new { projectId, repository = "example" }),
            (
                "commit-changes",
                new
                {
                    projectId,
                    repository = "example",
                    branch = "main",
                    message = " ",
                }
            ),
            (
                "create-branch",
                new
                {
                    projectId,
                    repository = "example",
                    name = "A",
                }
            ),
            (
                "rebase",
                new
                {
                    projectId,
                    repository = "example",
                    target = "A",
                }
            ),
            (
                "cherry-pick",
                new
                {
                    projectId,
                    repository = "example",
                    target = "A",
                }
            ),
        ];

        foreach (var (path, body) in requests)
        {
            using var response = await _fixture.Client.PostAsJsonAsync($"{Prefix}/{path}", body, Token);
            await AssertErrorAsync(response, ErrorCodes.InvalidParam);
        }
    }

    [Fact]
    public async Task ReadAsync_ForeignProject_ReturnsNotFoundAcrossRepositoryRoutes()
    {
        var path = Directory.CreateDirectory(Path.Combine(_fixture.Root, "restricted-repository")).FullName;
        using var repository = TempGitRepository.InitializeIn(path);
        repository.Git("symbolic-ref", "HEAD", "refs/heads/main");
        repository.Write("README.md", "contents");
        repository.CommitAll();
        const string branch = "main";
        var commit = repository.Git("rev-parse", "HEAD").Trim();
        var project = await _fixture.CreateProjectAsync(path, userId: "other-user");

        foreach (var projectId in new[] { project.Id, Guid.NewGuid() })
        {
            var query = $"projectId={projectId}&repository=restricted-repository";
            foreach (
                var (endpoint, parameters) in new[]
                {
                    ("snapshot", $"&branch={branch}"),
                    ("watch", ""),
                    ("branches", ""),
                    ("log", $"&ref={branch}"),
                    ("references", ""),
                    ("blame", $"&ref={branch}&path=README.md"),
                    ("line-diff", $"&branch={branch}&path=README.md"),
                    ("file-line-diff", "&path=README.md"),
                    ("commit", $"&commit={commit}"),
                    ("commit-diff", $"&commit={commit}&path=README.md"),
                    ("compare", $"&left={branch}&right={branch}"),
                    ("tree", $"&ref={commit}"),
                    ("blob", $"&ref={commit}&path=README.md"),
                }
            )
            {
                using var response = await _fixture.Client.GetAsync($"{Prefix}/{endpoint}?{query}{parameters}", Token);
                await AssertErrorAsync(response, ErrorCodes.ResourceNotFound);
            }

            foreach (
                var operation in new[]
                {
                    "fetch",
                    "push",
                    "edit-reference",
                    "edit-history",
                    "stage-lines",
                    "discard-change",
                    "create-branch",
                    "merge",
                    "rebase",
                    "cherry-pick",
                    "commit-changes",
                    "commit-changes-with-options",
                }
            )
            {
                using var response = await _fixture.Client.PostAsJsonAsync(
                    $"{Prefix}/{operation}",
                    new
                    {
                        projectId,
                        repository = "restricted-repository",
                        branch,
                        edit = new
                        {
                            action = "reset",
                            name = "example",
                            branch,
                            expectedHead = commit,
                            commit,
                            mode = "hard",
                        },
                        path = "README.md",
                        status = "modified",
                        version = "initial",
                        lines = new[] { 1 },
                        message = "Do not change this repository",
                        name = "new-branch",
                        startPoint = branch,
                        target = branch,
                        source = branch,
                        upstream = branch,
                        fastForward = "only",
                        commits = new[] { commit },
                    },
                    Token
                );
                await AssertErrorAsync(response, ErrorCodes.ResourceNotFound);
            }
        }
    }

    [Fact]
    public async Task FileLineDiffAsync_ProjectFile_ReturnsTheCheckoutAndRelativePathForStaging()
    {
        var root = Directory.CreateDirectory(Path.Combine(_fixture.Root, "file-line-diff")).FullName;
        var path = Directory.CreateDirectory(Path.Combine(root, "project")).FullName;
        using var repo = TempGitRepository.InitializeIn(path);
        repo.Git("symbolic-ref", "HEAD", "refs/heads/main");
        repo.Write("README.md", "original\n");
        repo.CommitAll();
        var project = await _fixture.CreateProjectAsync(root);
        const string checkout = ".worktrees/alpha/project";
        var linked = Path.Combine(root, checkout);
        repo.Git("worktree", "add", "-b", "feature/topic", linked);
        repo.Write("README.md", "main edit\n");
        await File.WriteAllTextAsync(Path.Combine(linked, "README.md"), "linked edit\n", Token);
        foreach (
            var (directory, branch, text) in new[]
            {
                ("project", "main", "main edit\n"),
                (checkout, "feature/topic", "linked edit\n"),
            }
        )
        {
            using var response = await _fixture.Client.GetAsync(
                $"{Prefix}/file-line-diff?projectId={project.Id}&path={directory}/README.md",
                Token
            );
            response.EnsureSuccessStatusCode();
            var data = (await response.Content.ReadFromJsonAsync<JsonElement>(Token)).GetProperty("data");
            Assert.Equal("project", data.GetProperty("repository").GetString());
            Assert.Equal(branch, data.GetProperty("branch").GetString());
            Assert.Equal("README.md", data.GetProperty("path").GetString());
            Assert.Equal(text, data.GetProperty("diff").GetProperty("lines")[1].GetProperty("text").GetString());
        }
        using var invalid = await _fixture.Client.GetAsync(
            $"{Prefix}/file-line-diff?projectId={project.Id}&path=project/../README.md",
            Token
        );
        await AssertErrorAsync(invalid, ErrorCodes.InvalidParam);
        repo.Git("worktree", "move", linked, Path.Combine(root, "alternate"));
        using var moved = await _fixture.Client.GetAsync(
            $"{Prefix}/file-line-diff?projectId={project.Id}&path=alternate/README.md",
            Token
        );
        moved.EnsureSuccessStatusCode();
        var result = (await moved.Content.ReadFromJsonAsync<JsonElement>(Token)).GetProperty("data");
        Assert.Equal("project", result.GetProperty("repository").GetString());
        Assert.Equal("feature/topic", result.GetProperty("branch").GetString());
    }

    [Fact]
    public async Task MergeAsync_OwnedRepository_ReadsHistoryAndAppliesBranchUpdate()
    {
        var path = Directory.CreateDirectory(Path.Combine(_fixture.Root, "owned-repository")).FullName;
        using var repository = TempGitRepository.InitializeIn(path);
        repository.Git("symbolic-ref", "HEAD", "refs/heads/main");
        repository.Write("README.md", "initial");
        repository.CommitAll();
        repository.Git("branch", "target");
        repository.Write("README.md", "changed");
        repository.CommitAll();
        var project = await _fixture.CreateProjectAsync(path);
        var head = repository.Git("rev-parse", "HEAD").Trim();

        using var historyResponse = await _fixture.Client.GetAsync(
            $"{Prefix}/log?projectId={project.Id}&repository=owned-repository&ref=main&limit=1",
            Token
        );
        historyResponse.EnsureSuccessStatusCode();
        var history = (await historyResponse.Content.ReadFromJsonAsync<JsonElement>(Token)).GetProperty("data");
        Assert.Equal(head, history.GetProperty("head").GetString());
        Assert.True(history.GetProperty("hasMore").GetBoolean());
        Assert.Single(history.GetProperty("commits").EnumerateArray());

        using var mergeResponse = await _fixture.Client.PostAsJsonAsync(
            $"{Prefix}/merge",
            new
            {
                projectId = project.Id,
                repository = "owned-repository",
                target = "target",
                source = "main",
                fastForward = "only",
            },
            Token
        );
        mergeResponse.EnsureSuccessStatusCode();
        var merge = (await mergeResponse.Content.ReadFromJsonAsync<JsonElement>(Token)).GetProperty("data");
        Assert.Equal(head, merge.GetProperty("after").GetString());
        Assert.Equal(head, repository.Git("rev-parse", "target").Trim());
        Assert.Equal("main", repository.Git("branch", "--show-current").Trim());
    }

    private static async Task AssertErrorAsync(HttpResponseMessage response, ErrorCode error)
    {
        Assert.Equal(error.StatusCode, response.StatusCode);
        Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);
        var payload = await response.Content.ReadFromJsonAsync<JsonElement>(Token);
        Assert.Equal(error.Code, payload.GetProperty("code").GetInt32());
    }
}
