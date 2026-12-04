namespace Agw.Projects.Application.ExecutionTraces;

public sealed class ExecutionTraceProjectionOptions
{
    public const string SectionName = "Traces";

    public int MaxTreeNodes { get; set; } = 500;

    public int MaxContentBytes { get; set; } = 256 * 1024;
}
