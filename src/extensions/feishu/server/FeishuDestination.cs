using Microsoft.EntityFrameworkCore;

namespace Agw.Extensions.Feishu;

internal sealed record FeishuDestination
{
    public const int MaxUserTargets = 1;

    public required Guid Id { get; init; }
    public required Guid AppId { get; init; }
    public required bool IsUser { get; init; }
    public required string ReceiveId { get; init; }
    public required string Name { get; init; }
    public required Guid QuestionTargetId { get; init; }

    public static IQueryable<FeishuDestination> ForNotification(FeishuDbContext db, Guid targetId) =>
        Query(db).Where(target => target.Id == targetId || target.QuestionTargetId == targetId);

    public static IQueryable<FeishuDestination> Query(FeishuDbContext db)
    {
        var targets = db.Targets.AsNoTracking();
        var bindings = db.IdentityBindings.AsNoTracking().Where(binding => binding.UserId == db.CurrentUserId);

        // 保留已有问答开关和卡片使用的绑定 ID。Keep binding IDs used by saved switches and pending cards.
        var destinations =
            from target in targets
            join binding in bindings
                on new
                {
                    target.RootId,
                    OpenId = target.ReceiveId,
                    target.Kind,
                } equals new
                {
                    binding.RootId,
                    binding.OpenId,
                    Kind = FeishuTargetKind.User,
                }
                into matches
            from binding in matches.DefaultIfEmpty()
            select new FeishuDestination
            {
                Id = target.Id,
                AppId = target.RootId,
                IsUser = target.Kind == FeishuTargetKind.User,
                ReceiveId = target.ReceiveId,
                Name = target.Name,
                QuestionTargetId = binding == null ? target.Id : binding.Id,
            };

        var linkedOnly = bindings
            .Where(binding =>
                !targets.Any(target =>
                    target.RootId == binding.RootId
                    && target.Kind == FeishuTargetKind.User
                    && target.ReceiveId == binding.OpenId
                )
            )
            .Select(binding => new FeishuDestination
            {
                Id = binding.Id,
                AppId = binding.RootId,
                IsUser = true,
                ReceiveId = binding.OpenId,
                Name = "Feishu user",
                QuestionTargetId = binding.Id,
            });
        return destinations.Concat(linkedOnly);
    }
}
