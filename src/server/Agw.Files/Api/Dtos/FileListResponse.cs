namespace Agw.Files.Api.Dtos;

public class FileListResponse
{
    public string? RootPath { get; set; }
    public List<FileItem> Items { get; set; } = new();
}
