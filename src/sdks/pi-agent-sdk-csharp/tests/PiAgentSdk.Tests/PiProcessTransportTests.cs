using PiAgentSdk.Internal;
using Xunit;

namespace PiAgentSdk.Tests;

public sealed class PiProcessTransportTests : IDisposable
{
    private static readonly string PathKey = OperatingSystem.IsWindows() ? "Path" : "PATH";

    private readonly string _directory = Path.Combine(
        AppContext.BaseDirectory,
        "process start tests",
        Guid.CreateVersion7().ToString("N")
    );

    public PiProcessTransportTests() => Directory.CreateDirectory(_directory);

    [Fact]
    public async Task CreateStartInfoAsync_SessionPathProvided_UsesItForLookupAndStartup()
    {
        // Arrange
        var executable = Path.Combine(_directory, OperatingSystem.IsWindows() ? "pi.exe" : "pi");
        File.Copy(Environment.ProcessPath!, executable);
        var sessionEnvironment = new Dictionary<string, string> { [PathKey] = _directory };
        await using var transport = new PiProcessTransport(
            new PiAgentOptions(),
            new PiSessionOptions { EnvironmentVariables = sessionEnvironment },
            resumeSessionId: null,
            logger: null
        );

        // Act
        var start = await transport.CreateStartInfoAsync(TestContext.Current.CancellationToken);

        // Assert
        Assert.Equal(executable, start.FileName, ignoreCase: OperatingSystem.IsWindows());
        Assert.Equal(_directory, start.Environment[PathKey]);
        Assert.Equal(_directory, Assert.Single(sessionEnvironment).Value);
    }

    [Fact]
    public async Task CreateStartInfoAsync_MissingExplicitPath_ThrowsLookupError()
    {
        // Arrange
        var path = Path.Combine(_directory, "missing", "pi");
        await using var transport = CreateTransport(path);

        // Act
        var exception = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            transport.CreateStartInfoAsync(TestContext.Current.CancellationToken)
        );

        // Assert
        Assert.Contains(path, exception.Message);
        Assert.Contains("PiPathOverride", exception.Message);
    }

    [Fact]
    public async Task CreateStartInfoAsync_CommandMissing_ThrowsLookupError()
    {
        // Arrange
        await using var transport = new PiProcessTransport(
            new PiAgentOptions(),
            new PiSessionOptions
            {
                EnvironmentVariables = new Dictionary<string, string> { [PathKey] = _directory, ["SHELL"] = "" },
            },
            resumeSessionId: null,
            logger: null
        );

        // Act
        var exception = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            transport.CreateStartInfoAsync(TestContext.Current.CancellationToken)
        );

        // Assert
        Assert.Contains("'pi'", exception.Message);
        Assert.Contains("PiPathOverride", exception.Message);
    }

    [Fact]
    public async Task CreateStartInfoAsync_ConcurrentCalls_KeepEnvironmentSnapshotsIndependent()
    {
        // Arrange
        var sessionEnvironment = new Dictionary<string, string> { ["PI_TEST_VALUE"] = "original" };
        await using var transport = new PiProcessTransport(
            new PiAgentOptions { PiPathOverride = Environment.ProcessPath! },
            new PiSessionOptions { EnvironmentVariables = sessionEnvironment },
            resumeSessionId: null,
            logger: null
        );

        // Act
        var results = await Task.WhenAll(
            transport.CreateStartInfoAsync(TestContext.Current.CancellationToken),
            transport.CreateStartInfoAsync(TestContext.Current.CancellationToken)
        );
        results[0].Environment["PI_TEST_VALUE"] = "changed";

        // Assert
        Assert.Equal("original", results[1].Environment["PI_TEST_VALUE"]);
        Assert.Equal("original", sessionEnvironment["PI_TEST_VALUE"]);
    }

    [Fact]
    public async Task DisposeAsync_WithWriteInProgress_CancelsWriteBeforeReleasingResources()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        // Arrange
        var script = Path.Combine(AppContext.BaseDirectory, "fixtures", "sleep.sh");
        await using var transport = CreateTransport(script);
        await transport.StartAsync(TestContext.Current.CancellationToken);
        var writeTask = transport
            .WriteLineAsync(new string('x', 4 * 1024 * 1024), TestContext.Current.CancellationToken)
            .AsTask();
        var firstCompleted = await Task.WhenAny(
            writeTask,
            Task.Delay(TimeSpan.FromMilliseconds(50), TestContext.Current.CancellationToken)
        );
        Assert.NotSame(writeTask, firstCompleted);

        // Act
        await transport
            .DisposeAsync()
            .AsTask()
            .WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        var writeException = await Record.ExceptionAsync(async () => await writeTask);

        // Assert
        Assert.NotNull(writeException);
        Assert.IsNotType<ObjectDisposedException>(writeException);
    }

    [Fact]
    public async Task KillAsync_AfterProcessExit_IsIdempotent()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        // Arrange
        var script = Path.Combine(AppContext.BaseDirectory, "fixtures", "exit-success.sh");
        await using var transport = CreateTransport(script);
        await transport.StartAsync(TestContext.Current.CancellationToken);
        _ = await transport.WaitForExitAsync(TestContext.Current.CancellationToken);

        // Act
        var exception = await Record.ExceptionAsync(async () =>
            await transport.KillAsync(TestContext.Current.CancellationToken)
        );

        // Assert
        Assert.Null(exception);
    }

    private static PiProcessTransport CreateTransport(string executable) =>
        new(
            new PiAgentOptions { PiPathOverride = executable, AbortGracePeriod = TimeSpan.FromSeconds(2) },
            new PiSessionOptions(),
            resumeSessionId: null,
            logger: null
        );

    public void Dispose() => Directory.Delete(_directory, recursive: true);
}
