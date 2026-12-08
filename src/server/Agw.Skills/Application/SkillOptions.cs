namespace Agw.Skills.Application;

public sealed class SkillOptions
{
    public const string SectionName = "Skill";

    public bool RollingUpdate { get; set; } = true;

    public bool RollingUpdateDistributedLock { get; set; }
}
