using System.Text.Json.Serialization;

namespace Agw.Files.Api.Dtos;

public sealed class FileLinkLocationResponse
{
    [JsonRequired]
    public Guid? DirectoryId { get; init; }

    public string Path { get; init; } = string.Empty;
}
