namespace Agw.Agents.Definitions.ConfigurationTransfer;

public sealed record TransferSelection(string Kind, Guid Id);

public sealed record ExportConfigurationRequest
{
    public TransferSelection[] Selected { get; init; } = [];
    public TransferSelection[] Excluded { get; init; } = [];
    public string? PreviewVersion { get; init; }
    public string CredentialMode { get; init; } = "omit";
    public string? Password { get; init; }
}

public sealed record ImportConfigurationOptions
{
    public string[]? Selected { get; init; }
    public string[] Excluded { get; init; } = [];
    public ImportDecision[] Decisions { get; init; } = [];
    public bool ConfirmRemote { get; init; }
    public string? PreviewVersion { get; init; }
}

public sealed record ImportDecision(string Kind, string Key, string Action, Guid? TargetId, string? NewName);

public sealed record TransferCandidate(Guid Id, string Name);

public sealed record TransferPreviewItem(string Kind, string Key, string Name)
{
    public Guid? Id { get; init; }
    public bool Selected { get; init; }
    public bool Root { get; init; }
    public bool External { get; init; }
    public string[] RequiredBy { get; init; } = [];
    public string Action { get; init; } = "create";
    public string[] AllowedActions { get; init; } = [];
    public Guid? TargetId { get; init; }
    public TransferCandidate[] Candidates { get; init; } = [];
    public string[] Differences { get; init; } = [];
    public string[] Files { get; init; } = [];
    public string[] Secrets { get; init; } = [];
    public string? RemoteUrl { get; init; }
}

public sealed record TransferIssue(string Kind, string Key, string Reason, string Message, bool Blocking = true);

public sealed record ConfigurationTransferPreview(
    string PreviewVersion,
    bool CanApply,
    bool Encrypted,
    IReadOnlyList<TransferPreviewItem> Items,
    IReadOnlyList<TransferIssue> Issues
);

public sealed record ImportedConfiguration(string Kind, string Key, string Name, string Action, Guid Id);

public sealed record ConfigurationImportResult(
    IReadOnlyList<ImportedConfiguration> Items,
    Guid[] PendingAuthorizations
);
