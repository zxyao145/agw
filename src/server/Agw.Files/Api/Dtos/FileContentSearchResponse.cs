namespace Agw.Files.Api.Dtos;

public sealed record FileContentSearchResult(string Path, int LineNumber, string Preview);

public sealed record FileContentSearchResponse(IReadOnlyList<FileContentSearchResult> Matches, bool HasMore);
