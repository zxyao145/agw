using System.Text.Json.Nodes;

namespace Agw.Shared.Contracts.ConfigurationTransfer;

public sealed record TransferEntry(string Kind, Guid Id, JsonObject Data);

public sealed record TransferWrite(string Kind, Guid Id, JsonObject Data, bool Overwrite)
{
    public bool ConfirmRemote { get; init; }
    public string? SourceKey { get; init; }
    public string? ContentVersion { get; set; }
    public bool PendingAuthorization { get; set; }
}

public interface ITransferModule
{
    Task<IReadOnlyList<TransferEntry>> ReadAsync(bool includeFiles, CancellationToken cancellationToken);
    Task ValidateAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken);
    Task ApplyAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken);
}

public interface ITransferLockScope : IAsyncDisposable
{
    CancellationToken Token { get; }
}

// 仅在模块与导出服务之间传递，禁止写入文件。Internal marker removed before producing the file.
public static class TransferSecret
{
    public static JsonObject? Wrap(string? value) =>
        string.IsNullOrEmpty(value) ? null : new JsonObject { ["$secret"] = value };
}
