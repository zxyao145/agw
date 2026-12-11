using System.ComponentModel;
using Agw.Shared.Exceptions;

namespace Agw.Extensions.Linear;

internal sealed class LinearIssueProperties
{
    [Description("Workflow status UUID from the issue team's status lookup.")]
    public Guid? StateId { get; init; }

    [Description("Priority from 0 to 4. 0 is none, 1 is urgent, 2 is high, 3 is medium, and 4 is low.")]
    public int? Priority { get; init; }

    [Description("Linear user UUID for the assignee.")]
    public Guid? AssigneeId { get; init; }

    [Description("Linear project UUID or identifier. The project must include the issue's team.")]
    public string? ProjectId { get; init; }

    [Description("Linear label UUIDs to add. Updating an issue keeps its other labels.")]
    public Guid[]? LabelIds { get; init; }

    internal Dictionary<string, object?> BuildCreateInput(Guid teamId, string title, string? description)
    {
        if (teamId == Guid.Empty || string.IsNullOrWhiteSpace(title))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "A Linear team UUID and issue title are required.");
        }

        var input = BuildPropertyInput();
        input["teamId"] = teamId;
        input["title"] = title;
        input["description"] = description;
        if (LabelIds is { Length: > 0 })
        {
            input["labelIds"] = LabelIds;
        }

        return input;
    }

    internal Dictionary<string, object?> BuildUpdateInput(Guid[]? removeLabelIds, bool clearAssignee, bool clearProject)
    {
        if ((clearAssignee && AssigneeId.HasValue) || (clearProject && ProjectId != null))
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "An assignee or project cannot be set and cleared in the same update."
            );
        }

        if (removeLabelIds?.Contains(Guid.Empty) == true)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Label UUIDs cannot be empty.");
        }

        if (LabelIds != null && removeLabelIds != null && LabelIds.Intersect(removeLabelIds).Any())
        {
            throw new AgwException(ErrorCodes.InvalidParam, "A label cannot be added and removed in the same update.");
        }

        var input = BuildPropertyInput();
        if (LabelIds is { Length: > 0 })
        {
            input["addedLabelIds"] = LabelIds;
        }

        if (removeLabelIds is { Length: > 0 })
        {
            input["removedLabelIds"] = removeLabelIds;
        }

        if (clearAssignee)
        {
            input["assigneeId"] = null;
        }

        if (clearProject)
        {
            input["projectId"] = null;
        }

        if (input.Count == 0)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Provide at least one Linear issue property to update.");
        }

        return input;
    }

    private Dictionary<string, object?> BuildPropertyInput()
    {
        if (Priority is < 0 or > 4)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Linear issue priority must be between 0 and 4.");
        }

        if (StateId == Guid.Empty || AssigneeId == Guid.Empty || LabelIds?.Contains(Guid.Empty) == true)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Status, assignee, and label UUIDs cannot be empty.");
        }

        if (ProjectId != null && string.IsNullOrWhiteSpace(ProjectId))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "A Linear project UUID or identifier cannot be blank.");
        }

        var input = new Dictionary<string, object?>();
        if (StateId.HasValue)
        {
            input["stateId"] = StateId.Value;
        }

        if (Priority.HasValue)
        {
            input["priority"] = Priority.Value;
        }

        if (AssigneeId.HasValue)
        {
            input["assigneeId"] = AssigneeId.Value;
        }

        if (ProjectId != null)
        {
            input["projectId"] = ProjectId.Trim();
        }

        return input;
    }
}
