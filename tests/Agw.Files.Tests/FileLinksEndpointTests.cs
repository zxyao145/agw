using System.Net;
using System.Net.Http.Json;
using System.Net.ServerSentEvents;
using System.Security.Claims;
using System.Text.Json;
using Agw.Auth.Contracts;
using Agw.ControlPlane.Host;
using Agw.DataPlane.Host;
using Agw.Files.Abstracts;
using Agw.Files.Api.Dtos;
using Agw.Host;
using Agw.Host.Hosting;
using Agw.Projects.Application;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Bens.Results;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.ApiExplorer;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Files.Tests;

[Collection(nameof(FilesApiFixture))]
public sealed class FileLinksEndpointTests
{
    private readonly FilesApiFixture _fixture;

    public FileLinksEndpointTests(FilesApiFixture fixture)
    {
        _fixture = fixture;
    }

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    public static bool SupportsLiteralPathCharacters => !OperatingSystem.IsWindows();

    public static bool SupportsSymbolicLinks => !OperatingSystem.IsWindows();

    [Fact]
    public async Task Download_AdditionalDirectory_DistinguishesEmptyChangedAndUnchangedContent()
    {
        var workspace = Directory.CreateDirectory(Path.Combine(_fixture.Root, "download-main")).FullName;
        var additional = Directory.CreateDirectory(Path.Combine(_fixture.Root, "download-additional")).FullName;
        var project = await _fixture.CreateProjectAsync(workspace, [additional]);
        var directoryId = Assert.Single(project.AdditionalDirectories).Id;
        var file = Path.Combine(additional, "empty.txt");
        await File.WriteAllBytesAsync(file, [], Token);
        var url = $"/api/files/download?projectId={project.Id}&directoryId={directoryId}&path=empty.txt";
        using var empty = await _fixture.Client.GetAsync(url, Token);
        Assert.Equal(HttpStatusCode.OK, empty.StatusCode);
        Assert.True(empty.Headers.CacheControl?.NoStore);
        Assert.Empty(await empty.Content.ReadAsByteArrayAsync(Token));
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Array.Empty<byte>()));
        using var same = await _fixture.Client.GetAsync($"{url}&knownSha256={hash}", Token);
        Assert.Equal(HttpStatusCode.NoContent, same.StatusCode);
        await File.WriteAllBytesAsync(file, [65], Token);
        using var changed = await _fixture.Client.GetAsync($"{url}&knownSha256={hash}", Token);
        Assert.Equal(HttpStatusCode.OK, changed.StatusCode);
        Assert.Equal("A", await changed.Content.ReadAsStringAsync(Token));
        using var invalid = await _fixture.Client.GetAsync($"{url}&knownSha256=abc", Token);
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
    }

    [Fact]
    public async Task Watch_AdditionalDirectory_StreamsAuthorizedChangesAfterReady()
    {
        var workspace = Directory.CreateDirectory(Path.Combine(_fixture.Root, "watch-main")).FullName;
        var additional = Directory.CreateDirectory(Path.Combine(_fixture.Root, "watch-additional")).FullName;
        var project = await _fixture.CreateProjectAsync(workspace, [additional]);
        var directoryId = Assert.Single(project.AdditionalDirectories).Id;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var ct = timeout.Token;
        using var response = await _fixture.Client.GetAsync(
            $"/api/files/watch?projectId={project.Id}&directoryId={directoryId}",
            HttpCompletionOption.ResponseHeadersRead,
            ct
        );
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.Headers.CacheControl?.NoStore);
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        await using var events = SseParser.Create(stream).EnumerateAsync(ct).GetAsyncEnumerator(ct);
        async Task<ProjectFileChange> NextAsync()
        {
            Assert.True(await events.MoveNextAsync());
            return JsonSerializer.Deserialize<ProjectFileChange>(events.Current.Data, JsonSerializerOptions.Web)!;
        }
        Assert.Equal(new ProjectFileChange("ready"), await NextAsync());
        await File.WriteAllTextAsync(Path.Combine(workspace, "unrelated.md"), "main", ct);
        await File.WriteAllTextAsync(Path.Combine(additional, "test.md"), "content", ct);
        Assert.Equal(new ProjectFileChange("changed", "test.md"), await NextAsync());
    }

    [Fact]
    public async Task Watch_OtherUserProject_DoesNotOpenEventStream()
    {
        var workspace = Directory.CreateDirectory(Path.Combine(_fixture.Root, "watch-denied")).FullName;
        var foreign = await _fixture.CreateProjectAsync(workspace, userId: "other-user");
        foreach (var id in new[] { foreign.Id, Guid.CreateVersion7() })
        {
            using var response = await _fixture.Client.GetAsync(
                $"/api/files/watch?projectId={id}",
                HttpCompletionOption.ResponseHeadersRead,
                Token
            );
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        }
    }

    [Fact]
    public async Task ResolveLink_RelativePath_ReturnsMainDirectoryLocation()
    {
        var workspace = Path.Combine(_fixture.Root, "relative-main");
        Directory.CreateDirectory(Path.Combine(workspace, "docs"));
        await File.WriteAllTextAsync(Path.Combine(workspace, "docs", "notes.md"), "notes", Token);
        var project = await _fixture.CreateProjectAsync(workspace);

        var location = await _fixture.ResolveLinkAsync(project.Id, "docs/notes.md");

        Assert.Null(location.DirectoryId);
        Assert.Equal("docs/notes.md", location.Path);
    }

    [Fact]
    public async Task ResolveLink_AbsolutePathInAdditionalDirectory_ReturnsDirectoryLocation()
    {
        var workspace = Path.Combine(_fixture.Root, "absolute-main");
        var additionalDirectory = Path.Combine(_fixture.Root, "absolute-additional");
        Directory.CreateDirectory(workspace);
        Directory.CreateDirectory(additionalDirectory);
        await File.WriteAllTextAsync(Path.Combine(additionalDirectory, "notes.md"), "notes", Token);
        var project = await _fixture.CreateProjectAsync(workspace, [additionalDirectory]);
        var directoryId = Assert.Single(project.AdditionalDirectories).Id;

        var location = await _fixture.ResolveLinkAsync(
            project.Id,
            Path.Combine(additionalDirectory, "notes.md"),
            absolute: true
        );

        Assert.Equal(directoryId, location.DirectoryId);
        Assert.Equal("notes.md", location.Path);
    }

    [Fact]
    public async Task ResolveLink_OverlappingDirectories_UsesLongestDeclaredDirectory()
    {
        var workspace = Path.Combine(_fixture.Root, "overlap");
        var nestedDirectory = Path.Combine(workspace, "docs");
        Directory.CreateDirectory(nestedDirectory);
        await File.WriteAllTextAsync(Path.Combine(nestedDirectory, "notes.md"), "notes", Token);
        var project = await _fixture.CreateProjectAsync(workspace, [nestedDirectory]);
        var directoryId = Assert.Single(project.AdditionalDirectories).Id;

        var location = await _fixture.ResolveLinkAsync(project.Id, "docs/notes.md");

        Assert.Equal(directoryId, location.DirectoryId);
        Assert.Equal("notes.md", location.Path);
    }

    [Fact]
    public async Task ResolveLink_TildeWorkspaceAndAbsolutePath_ResolveToScratchDirectory()
    {
        var workspace = Path.Combine(_fixture.Root, "tilde-workspace");
        var userHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var relativeWorkspace = Path.GetRelativePath(userHome, workspace);
        Assert.SkipWhen(
            Path.IsPathRooted(relativeWorkspace),
            "A home-relative path requires the scratch directory and user profile to share a drive."
        );

        Directory.CreateDirectory(workspace);
        await File.WriteAllTextAsync(Path.Combine(workspace, "notes.md"), "notes", Token);
        var tildeWorkspace = $"~/{relativeWorkspace.Replace(Path.DirectorySeparatorChar, '/')}";
        var project = await _fixture.CreateProjectAsync(tildeWorkspace);
        var linkPath = $"{tildeWorkspace}/notes.md";

        var location = await _fixture.ResolveLinkAsync(project.Id, linkPath, absolute: true);

        Assert.Null(location.DirectoryId);
        Assert.Equal("notes.md", location.Path);
    }

    [Fact]
    public async Task ResolveLink_MissingFile_ReturnsNotFound()
    {
        var workspace = Path.Combine(_fixture.Root, "missing");
        Directory.CreateDirectory(workspace);
        var project = await _fixture.CreateProjectAsync(workspace);

        await _fixture.AssertResolveErrorAsync(project.Id, "missing.md", ErrorCodes.FileNotFound);
    }

    [Fact]
    public async Task ResolveLink_DirectoryPath_ReturnsBadRequestWithReason()
    {
        var workspace = Path.Combine(_fixture.Root, "directory");
        Directory.CreateDirectory(Path.Combine(workspace, "docs"));
        var project = await _fixture.CreateProjectAsync(workspace);

        var message = await _fixture.AssertResolveErrorAsync(project.Id, "docs", ErrorCodes.InvalidParam);
        Assert.Equal("The file link points to a directory: docs", message);
    }

    [Theory]
    [InlineData("", false, "The file link path is required.")]
    [InlineData("bad\u0001path", false, "The file link path contains invalid characters.")]
    [InlineData("/root/file.txt", false, "A relative file link requires a relative path.")]
    [InlineData("file.txt", true, "An absolute file link requires a fully qualified path.")]
    public async Task ResolveLink_InvalidPath_ReturnsBadRequestWithReason(string path, bool absolute, string expected)
    {
        var workspace = Path.Combine(_fixture.Root, "invalid", Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(workspace);
        var project = await _fixture.CreateProjectAsync(workspace);

        var message = await _fixture.AssertResolveErrorAsync(project.Id, path, ErrorCodes.InvalidParam, absolute);

        Assert.Equal(expected, message);
    }

    [Theory]
    [InlineData("../outside.md", false)]
    [InlineData("~/outside.md", true)]
    public async Task ResolveLink_PathOutsideMainDirectory_ReturnsForbidden(string path, bool absolute)
    {
        var workspace = Path.Combine(_fixture.Root, "outside");
        Directory.CreateDirectory(workspace);
        var project = await _fixture.CreateProjectAsync(workspace);

        await _fixture.AssertResolveErrorAsync(project.Id, path, ErrorCodes.FilePathOutsideRoot, absolute);
    }

    [Fact(
        SkipUnless = nameof(SupportsSymbolicLinks),
        Skip = "Symbolic link creation requires additional Windows privileges."
    )]
    public async Task ResolveLink_SymbolicLinkTargetOutsideDeclaredDirectory_ReturnsForbidden()
    {
        var workspace = Path.Combine(_fixture.Root, "symlink-workspace");
        var externalDirectory = Path.Combine(_fixture.Root, "symlink-target");
        Directory.CreateDirectory(workspace);
        Directory.CreateDirectory(externalDirectory);
        await File.WriteAllTextAsync(Path.Combine(externalDirectory, "secret.md"), "secret", Token);
        File.CreateSymbolicLink(Path.Combine(workspace, "linked.md"), Path.Combine(externalDirectory, "secret.md"));
        var project = await _fixture.CreateProjectAsync(workspace);

        await _fixture.AssertResolveErrorAsync(project.Id, "linked.md", ErrorCodes.FilePathOutsideRoot);
    }

    [Fact]
    public async Task ResolveLink_ForeignProject_ReturnsSameNotFoundAsMissingProject()
    {
        var workspace = Path.Combine(_fixture.Root, "foreign");
        Directory.CreateDirectory(workspace);
        await File.WriteAllTextAsync(Path.Combine(workspace, "notes.md"), "notes", Token);
        var project = await _fixture.CreateProjectAsync(workspace, userId: "other-user");

        var foreign = await _fixture.AssertResolveErrorAsync(project.Id, "notes.md", ErrorCodes.ResourceNotFound);
        var missing = await _fixture.AssertResolveErrorAsync(
            Guid.CreateVersion7(),
            "notes.md",
            ErrorCodes.ResourceNotFound
        );
        Assert.Equal(missing, foreign);
    }

    [Fact(
        SkipUnless = nameof(SupportsLiteralPathCharacters),
        Skip = "These characters are invalid in Windows file names."
    )]
    public async Task ResolveLink_LiteralPathCharacters_ArePreserved()
    {
        var workspace = Path.Combine(_fixture.Root, "literal");
        Directory.CreateDirectory(workspace);
        await File.WriteAllTextAsync(Path.Combine(workspace, "notes #?:42.md"), "reserved", Token);
        await File.WriteAllTextAsync(Path.Combine(workspace, "notes%23.md"), "percent", Token);
        var project = await _fixture.CreateProjectAsync(workspace);

        var reservedLocation = await _fixture.ResolveLinkAsync(project.Id, "notes #?:42.md");
        var percentLocation = await _fixture.ResolveLinkAsync(project.Id, "notes%23.md");

        Assert.Equal("notes #?:42.md", reservedLocation.Path);
        Assert.Equal("notes%23.md", percentLocation.Path);
    }

    [Fact]
    public void ResolveLink_StandaloneHost_DeclaresQueryAndApiResultMetadata()
    {
        var description = _fixture.GetResolveLinkDescription();

        Assert.Equal("GET", description.HttpMethod);
        Assert.Equal("api/files/resolve-link", description.RelativePath);
        Assert.Contains(
            description.ParameterDescriptions,
            parameter => parameter.Name == "projectId" && parameter.IsRequired
        );
        Assert.Contains(
            description.ParameterDescriptions,
            parameter => parameter.Name == "path" && parameter.IsRequired
        );
        Assert.Contains(
            description.ParameterDescriptions,
            parameter => parameter.Name == "absolute" && !parameter.IsRequired
        );
        Assert.Contains(
            description.SupportedResponseTypes,
            response =>
                response.StatusCode == StatusCodes.Status200OK
                && response.Type == typeof(ApiResult<FileLinkLocationResponse>)
        );
        Assert.Contains(
            description.SupportedResponseTypes,
            response => response.StatusCode == StatusCodes.Status403Forbidden && response.Type == typeof(ApiResult)
        );
        Assert.Contains(
            description.SupportedResponseTypes,
            response => response.StatusCode == StatusCodes.Status400BadRequest && response.Type == typeof(ApiResult)
        );
        Assert.Contains(
            description.SupportedResponseTypes,
            response => response.StatusCode == StatusCodes.Status404NotFound && response.Type == typeof(ApiResult)
        );
    }
}

[CollectionDefinition(nameof(FilesApiFixture))]
public sealed class FilesApiCollection : ICollectionFixture<FilesApiFixture> { }

public sealed class FilesApiFixture : IAsyncLifetime
{
    private readonly string _root = TestDirectoryHelper.Create("file-links-api");
    private readonly HostStartup _startup = new();
    private Task? _hostRun;
    private HttpClient? _client;

    public string Root => _root;
    public HttpClient Client => _client!;

    public async ValueTask InitializeAsync()
    {
        string[] args =
        [
            "--urls=http://127.0.0.1:0",
            "--environment=Production",
            $"--AgwDataDir={Path.Combine(_root, "data")}",
            $"--AgwLogDir={Path.Combine(_root, "logs")}",
            "--Database:Provider=sqlite",
            $"--Database:ConnectionString=Data Source={Path.Combine(_root, "agw.db")};Pooling=False",
            "--Execution:Provider=InProcess",
            "--DistributedLock:Provider=inmemory",
            $"--Extensions:Directory={Path.Combine(_root, "extensions")}",
            "--Projects:Workspace:IsolationEnabled=true",
            $"--Setup:AdminPassword={Guid.CreateVersion7():N}",
        ];
        _hostRun = AgwHostApplication.RunAsync(
            args,
            AgwHostProfile.Standalone,
            new ControlPlaneHostModule(),
            new DataPlaneHostModule(),
            _startup
        );
        var startup = _startup.Started.Task;
        await Task.WhenAny(_hostRun, startup)
            .WaitAsync(TimeSpan.FromSeconds(60), TestContext.Current.CancellationToken);
        Assert.True(startup.IsCompletedSuccessfully, "Standalone Host failed to start.");
        var app = await startup;
        _client = app.Services.GetRequiredService<IHttpClientFactory>().CreateClient();
        _client.BaseAddress = new Uri(app.Urls.Single());
        var token = TestContext.Current.CancellationToken;
        using var antiforgery = await _client.GetAsync("/api/auth/antiforgery", token);
        antiforgery.EnsureSuccessStatusCode();
        var payload = await antiforgery.Content.ReadFromJsonAsync<JsonElement>(token);
        _client.DefaultRequestHeaders.Add(
            "X-CSRF-TOKEN",
            payload.GetProperty("data").GetProperty("requestToken").GetString()
        );
    }

    public async Task<Project> CreateProjectAsync(
        string? workspace,
        IReadOnlyList<string>? additionalDirectories = null,
        string userId = Agw.Shared.Constants.AdminUserId
    )
    {
        await using var scope = _startup.App!.Services.CreateAsyncScope();
        var projects = scope.ServiceProvider.GetRequiredService<IProjectAppService>();
        using var userContext = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], "FilesTest"))
        );
        var created = await projects.CreateAsync(
            new Project
            {
                Name = $"file-links-{Guid.CreateVersion7():N}",
                Type = ProjectType.UserDefined,
                Workspace = workspace,
                AdditionalDirectories = (additionalDirectories ?? [])
                    .Select(path => new ProjectDirectory { Path = path })
                    .ToList(),
            },
            null,
            null,
            null
        );
        return created!;
    }

    public async Task<FileLinkLocationResponse> ResolveLinkAsync(Guid projectId, string path, bool absolute = false)
    {
        var payload = await GetResolveLinkAsync(projectId, path, absolute, HttpStatusCode.OK);
        var data = payload.GetProperty("data");
        return new FileLinkLocationResponse
        {
            DirectoryId =
                data.GetProperty("directoryId").ValueKind == JsonValueKind.Null
                    ? null
                    : data.GetProperty("directoryId").GetGuid(),
            Path = data.GetProperty("path").GetString()!,
        };
    }

    public async Task<string?> AssertResolveErrorAsync(
        Guid projectId,
        string path,
        ErrorCode error,
        bool absolute = false
    )
    {
        var payload = await GetResolveLinkAsync(projectId, path, absolute, error.StatusCode);
        Assert.Equal(error.Code, payload.GetProperty("code").GetInt32());
        return payload.GetProperty("title").GetString();
    }

    private async Task<JsonElement> GetResolveLinkAsync(
        Guid projectId,
        string path,
        bool absolute,
        HttpStatusCode status
    )
    {
        var url = QueryHelpers.AddQueryString(
            "/api/files/resolve-link",
            new Dictionary<string, string?>
            {
                ["projectId"] = projectId.ToString(),
                ["path"] = path,
                ["absolute"] = absolute ? "true" : "false",
            }
        );
        var token = TestContext.Current.CancellationToken;
        using var response = await _client!.GetAsync(url, token);
        Assert.Equal(status, response.StatusCode);
        await using var stream = await response.Content.ReadAsStreamAsync(token);
        using var document = await JsonDocument.ParseAsync(stream, cancellationToken: token);
        return document.RootElement.Clone();
    }

    public ApiDescription GetResolveLinkDescription() =>
        _startup
            .App!.Services.GetRequiredService<IApiDescriptionGroupCollectionProvider>()
            .ApiDescriptionGroups.Items.SelectMany(group => group.Items)
            .Single(description =>
                description.HttpMethod == "GET" && description.RelativePath == "api/files/resolve-link"
            );

    public async ValueTask DisposeAsync()
    {
        _client?.Dispose();
        if (_startup.App is { } app)
        {
            app.Lifetime.StopApplication();
            await _hostRun!;
            await app.DisposeAsync();
        }

        TestDirectoryHelper.Delete(_root);
    }

    private sealed class HostStartup : IAgwHostModule
    {
        public TaskCompletionSource<WebApplication> Started { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public WebApplication? App { get; private set; }

        public void AddApplicationParts(ApplicationPartManager applicationParts) { }

        public void MapEndpoints(WebApplication app)
        {
            App = app;
            app.Lifetime.ApplicationStarted.Register(() => Started.SetResult(app));
        }
    }
}
