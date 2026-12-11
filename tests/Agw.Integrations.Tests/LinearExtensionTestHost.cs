using System.Security.Cryptography;
using System.Text.Json;
using Agw.Auth.Application;
using Agw.Extensions;
using Agw.Extensions.Application.Persistence;
using Agw.Extensions.Contracts;
using Agw.Extensions.Infrastructure.Packages;
using Agw.Extensions.Infrastructure.Runtime;
using Agw.Host.Runtime;
using Agw.Infrastructure;
using Agw.Infrastructure.Configuration;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Settings;
using Agw.Integrations.Application.Persistence;
using Agw.Integrations.Extensions;
using Agw.Settings;
using Agw.Settings.Application.Persistence;
using Agw.Settings.Contracts;
using Agw.Shared.Configuration;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Runtime;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Agw.Integrations.Tests;

internal sealed class LinearExtensionTestHost : IAsyncDisposable
{
    private const string EntryAssembly = "server/Agw.Extensions.Linear.dll";
    private const string EntryType = "Agw.Extensions.Linear.LinearExtension";
    private readonly string _root;
    private readonly SqliteConnection _connection;
    private readonly ServiceProvider _services;

    private LinearExtensionTestHost(
        string root,
        SqliteConnection connection,
        ServiceProvider services,
        ExtensionGenerationSnapshot generation
    )
    {
        _root = root;
        _connection = connection;
        _services = services;
        Generation = generation;
    }

    public static Guid ExtensionId { get; } = Guid.Parse("019a4c17-5f00-7a80-8b3d-2b732f48a113");

    public ServiceProvider Services => _services;

    public ExtensionRuntime Runtime => _services.GetRequiredService<ExtensionRuntime>();

    public ExtensionGenerationSnapshot Generation { get; }

    public static async Task<LinearExtensionTestHost> CreateAsync(CancellationToken cancellationToken = default)
    {
        var root = Path.Combine(AppContext.BaseDirectory, $"linear-extension-test-{Guid.CreateVersion7():N}");
        Directory.CreateDirectory(root);
        var sourceDirectory = Path.Combine(root, "source");
        var packageDirectory = Path.Combine(sourceDirectory, "linear");
        var serverDirectory = Path.Combine(packageDirectory, "server");
        Directory.CreateDirectory(serverDirectory);

        var sourceFiles = Directory.GetFiles(
            Path.Combine(AppContext.BaseDirectory, "LinearExtension"),
            "*",
            SearchOption.TopDirectoryOnly
        );
        var files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        foreach (var sourceFile in sourceFiles)
        {
            var contents = await File.ReadAllBytesAsync(sourceFile, cancellationToken);
            var relativePath = $"server/{Path.GetFileName(sourceFile)}";
            files.Add(relativePath, contents);
            await File.WriteAllBytesAsync(
                Path.Combine(serverDirectory, Path.GetFileName(sourceFile)),
                contents,
                cancellationToken
            );
        }

        var manifest = JsonSerializer.Serialize(
            new
            {
                manifestVersion = 2,
                id = ExtensionId.ToString("D"),
                name = "linear",
                displayName = "Linear",
                version = "1.0.0",
                targets = 1,
                server = new
                {
                    apiVersion = 1,
                    entryAssembly = EntryAssembly,
                    entryType = EntryType,
                },
                files = files.ToDictionary(
                    pair => pair.Key,
                    pair => Convert.ToHexStringLower(SHA256.HashData(pair.Value)),
                    StringComparer.Ordinal
                ),
            }
        );
        await File.WriteAllTextAsync(Path.Combine(packageDirectory, "manifest.json"), manifest, cancellationToken);

        var paths = AgwDataPaths.Resolve(Path.Combine(root, "data"), AppContext.BaseDirectory);
        Directory.CreateDirectory(paths.Root);
        var connection = new SqliteConnection($"Data Source={Path.Combine(root, "settings.db")}");
        await connection.OpenAsync(cancellationToken);
        var extensionConfiguration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Extensions:Directory"] = sourceDirectory })
            .Build();
        var services = new ServiceCollection();
        services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo(Path.Combine(root, "keys")));
        services.AddSingleton<IApplicationLock, InMemoryApplicationLock>();
        services
            .AddLogging(builder => builder.SetMinimumLevel(LogLevel.Error))
            .AddHttpClient()
            .AddSingleton(paths)
            .AddSingleton<TimeProvider>(TimeProvider.System)
            .AddSingleton<IHostEnvironment>(new TestHostEnvironment(AppContext.BaseDirectory))
            .Configure<DatabaseSettings>(settings =>
            {
                settings.Provider = DatabaseProvider.Sqlite;
                settings.ConnectionString = connection.ConnectionString;
            })
            .AddDbContext<AgwDbContext>(options => options.UseSqlite(connection).UseSnakeCaseNamingConvention())
            .AddScoped<IIntegrationsDbContext>(provider => provider.GetRequiredService<AgwDbContext>())
            .AddScoped<ISettingsDbContext>(provider => provider.GetRequiredService<AgwDbContext>())
            .AddScoped<ISettingsPersistence, EfSettingsPersistence>()
            .AddScoped<ICurrentUser, UserInfoService>()
            .AddScoped<IUserInfoService, UserInfoService>()
            .AddSettings()
            .AddSingleton<IExtensionDeploymentIdentity, ExtensionDeploymentIdentity>()
            .AddExtensionInfrastructure()
            .AddExtensions(extensionConfiguration, "Standalone")
            .AddIntegrations(new ConfigurationBuilder().Build());

        var serviceProvider = services.BuildServiceProvider();
        try
        {
            await serviceProvider.GetRequiredService<ExtensionPackageCatalog>().InitializeAsync(cancellationToken);

            await using (var scope = serviceProvider.CreateAsyncScope())
            {
                var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
                await db.Database.EnsureCreatedAsync(cancellationToken);
                await scope
                    .ServiceProvider.GetRequiredService<ISettingsStore>()
                    .TryCreateGlobalAsync(
                        ExtensionDeploymentSettings.Key,
                        new ExtensionDeploymentSettings { ServerId = Guid.CreateVersion7().ToString() },
                        cancellationToken
                    );
            }

            var package = serviceProvider.GetRequiredService<ExtensionPackageCatalog>().GetValidPackage(ExtensionId);
            var enablementState = await serviceProvider
                .GetRequiredService<IExtensionEnablementStore>()
                .SetAsync(ExtensionId, true, cancellationToken);
            var runtime = serviceProvider.GetRequiredService<ExtensionRuntime>();
            var generation = await runtime.LoadAsync(
                new ExtensionRuntimeLoadRequest
                {
                    ExtensionId = package.ExtensionId,
                    Name = package.Manifest.Name,
                    DisplayName = package.Manifest.DisplayName,
                    Version = package.Manifest.Version,
                    ReleaseHash = package.ReleaseHash,
                    Epoch = enablementState.Version,
                    DataDirectory = Path.Combine(paths.Root, "extensions", "data", ExtensionId.ToString("N")),
                    PackageDirectory = package.SnapshotDirectory,
                    EntryAssemblyPath = package.Manifest.Server!.EntryAssembly,
                    EntryType = package.Manifest.Server.EntryType,
                },
                cancellationToken
            );
            await runtime.PrepareDatabaseAsync(generation.GenerationId, cancellationToken);
            await runtime.ActivateAsync(generation.GenerationId, cancellationToken);
            await runtime.ResumeAsync(generation.GenerationId, cancellationToken);
            return new LinearExtensionTestHost(root, connection, serviceProvider, generation);
        }
        catch
        {
            await serviceProvider.DisposeAsync();
            await connection.DisposeAsync();
            Directory.Delete(root, recursive: true);
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        await Runtime.DisposeAsync();
        await _services.DisposeAsync();
        await _connection.DisposeAsync();
        if (Directory.Exists(_root))
        {
            Directory.Delete(_root, recursive: true);
        }
    }

    private sealed class TestHostEnvironment : IHostEnvironment
    {
        public TestHostEnvironment(string contentRoot)
        {
            ApplicationName = "Agw.Integrations.Tests";
            ContentRootPath = contentRoot;
            ContentRootFileProvider = new PhysicalFileProvider(contentRoot);
        }

        public string EnvironmentName { get; set; } = Environments.Development;

        public string ApplicationName { get; set; }

        public string ContentRootPath { get; set; }

        public IFileProvider ContentRootFileProvider { get; set; }
    }
}
