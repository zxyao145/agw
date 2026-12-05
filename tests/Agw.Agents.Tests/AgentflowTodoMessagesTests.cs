using System.Text.Json;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agents.Tools;

namespace Agw.Agents.Tests;

public sealed class AgentflowTodoMessagesTests
{
    [Fact]
    public void WithoutTodoSidebarItems_ReturnsPersistableSnapshotAndKeepsLiveSnapshot()
    {
        var snapshot = ToolStateSnapshots.CreateTodoSnapshotMessage(
            "todos_get_remaining",
            "call-1",
            "message-1",
            [new TodoSnapshotItem("1", "Open item", null, false)]
        );
        snapshot.AdditionalProperties!["sidebarItems"] = new[]
        {
            new
            {
                id = 1,
                title = "Completed item",
                isComplete = true,
            },
        };

        var persisted = ToolStateSnapshots.WithoutTodoSidebarItems(snapshot);

        Assert.NotSame(snapshot, persisted);
        Assert.Contains("sidebarItems", snapshot.AdditionalProperties.Keys);
        Assert.DoesNotContain("sidebarItems", persisted.AdditionalProperties!.Keys);
    }

    [Fact]
    public void CreateUpdatedFromToolSnapshot_CamelCaseStringId_PreservesTodoFields()
    {
        var snapshot = ToolStateSnapshots.CreateTodoSnapshotMessage(
            "acp_plan",
            "call-1",
            "message-1",
            [new TodoSnapshotItem("acp:response-1:0", "Review changes", "Inspect the diff", false)]
        );

        var update = AgentflowTodoMessages.CreateUpdatedFromToolSnapshot(
            snapshot,
            "run-1",
            new AgentflowTodoSource("review", "review")
        );

        Assert.NotNull(update);
        var item = Assert.Single(
            JsonSerializer.Deserialize<List<AgentflowTodoItem>>(
                JsonSerializer.Serialize(update.AdditionalProperties![AgentflowTodoMessages.ItemsKey]),
                JsonSerializerOptions.Web
            )!
        );
        Assert.Equal(JsonValueKind.String, item.Id.ValueKind);
        Assert.Equal("acp:response-1:0", item.Id.GetString());
        Assert.Equal("Review changes", item.Title);
        Assert.Equal("Inspect the diff", item.Description);
        Assert.False(item.IsComplete);
    }
}
