namespace Agw.Skills.Contracts;

public interface ILocalSkillContentResolver
{
    /// <summary>
    /// <para>返回 Local Skill 当前内容目录的路径。</para>
    /// <para>Returns the path of the local skill's current content directory.</para>
    /// </summary>
    Task<string?> ResolveDirectoryAsync(Guid skillId, CancellationToken cancellationToken = default);
}
