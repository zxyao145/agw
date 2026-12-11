using System.Text.Json;
using Agw.Integrations.Tools.Linear;
using Agw.Shared.Exceptions;

namespace Agw.Integrations.Tests;

public sealed class LinearIssuePropertiesTests
{
    [Fact]
    public void BuildCreateInput_WithProperties_SerializesLinearFields()
    {
        var teamId = Guid.CreateVersion7();
        var stateId = Guid.CreateVersion7();
        var assigneeId = Guid.CreateVersion7();
        var labelId = Guid.CreateVersion7();
        var properties = new LinearIssueProperties
        {
            StateId = stateId,
            Priority = 2,
            AssigneeId = assigneeId,
            ProjectId = "P-ENG-123",
            LabelIds = [labelId],
        };

        var input = JsonSerializer.SerializeToElement(properties.BuildCreateInput(teamId, "Test issue", "Description"));

        Assert.Equal(teamId, input.GetProperty("teamId").GetGuid());
        Assert.Equal("Test issue", input.GetProperty("title").GetString());
        Assert.Equal("Description", input.GetProperty("description").GetString());
        Assert.Equal(stateId, input.GetProperty("stateId").GetGuid());
        Assert.Equal(2, input.GetProperty("priority").GetInt32());
        Assert.Equal(assigneeId, input.GetProperty("assigneeId").GetGuid());
        Assert.Equal("P-ENG-123", input.GetProperty("projectId").GetString());
        Assert.Equal(labelId, Assert.Single(input.GetProperty("labelIds").EnumerateArray()).GetGuid());
    }

    [Fact]
    public void BuildUpdateInput_WithLabelChanges_SerializesOnlyLabelDeltas()
    {
        var added = Guid.CreateVersion7();
        var removed = Guid.CreateVersion7();
        var properties = new LinearIssueProperties { LabelIds = [added] };

        var input = JsonSerializer.SerializeToElement(properties.BuildUpdateInput([removed], false, false));

        Assert.Equal(2, input.EnumerateObject().Count());
        Assert.Equal(added, Assert.Single(input.GetProperty("addedLabelIds").EnumerateArray()).GetGuid());
        Assert.Equal(removed, Assert.Single(input.GetProperty("removedLabelIds").EnumerateArray()).GetGuid());
    }

    [Fact]
    public void BuildUpdateInput_ClearingAssigneeProjectAndPriority_SerializesNullAndZero()
    {
        var properties = new LinearIssueProperties { Priority = 0 };

        var input = JsonSerializer.SerializeToElement(
            properties.BuildUpdateInput(removeLabelIds: null, clearAssignee: true, clearProject: true)
        );

        Assert.Equal(0, input.GetProperty("priority").GetInt32());
        Assert.Equal(JsonValueKind.Null, input.GetProperty("assigneeId").ValueKind);
        Assert.Equal(JsonValueKind.Null, input.GetProperty("projectId").ValueKind);
    }

    [Fact]
    public void BuildUpdateInput_SameLabelAddedAndRemoved_ThrowsInvalidParam()
    {
        var labelId = Guid.CreateVersion7();
        var properties = new LinearIssueProperties { LabelIds = [labelId] };

        var error = Assert.Throws<AgwException>(() => properties.BuildUpdateInput([labelId], false, false));

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Fact]
    public void BuildUpdateInput_NoProperties_ThrowsInvalidParam()
    {
        var properties = new LinearIssueProperties();

        var error = Assert.Throws<AgwException>(() => properties.BuildUpdateInput(null, false, false));

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(5)]
    public void BuildCreateInput_PriorityOutOfRange_ThrowsInvalidParam(int priority)
    {
        var properties = new LinearIssueProperties { Priority = priority };

        var error = Assert.Throws<AgwException>(() =>
            properties.BuildCreateInput(Guid.CreateVersion7(), "Test issue", null)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }
}
