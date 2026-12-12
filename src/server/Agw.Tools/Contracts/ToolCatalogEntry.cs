using System.Text.Json;

namespace Agw.Tools.Contracts;

public sealed record ToolCatalogEntry(
    string Name,
    string DisplayName,
    string Source,
    string Category,
    string Description,
    IReadOnlyList<string> ToolBlocks,
    AgwToolPermission? RequiredPermission,
    bool AllowInPlanMode,
    bool RequiresWorkspace,
    JsonElement? InputSchema = null,
    JsonElement? OutputSchema = null
);
