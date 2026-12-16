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
        foreach (var path in new[] { "branches", "log", "commit", "commit-diff", "compare", "tree", "blob" })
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
