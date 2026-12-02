using System.Text.Json;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Tests;

public class InteractionRequestRegistryTests
{
    [Fact]
    public void InteractionRequestRegistry_SameRequestIdDifferentExecutions_RegistersBoth()
    {
        var firstExecutionId = Guid.CreateVersion7();
        var secondExecutionId = Guid.CreateVersion7();
        var registry = new InteractionRequestRegistry();
        var first = registry.Register("request", CreateRequest(firstExecutionId, "first"));
        var second = registry.Register("request", CreateRequest(secondExecutionId, "second"));

        Assert.NotEqual(first.InteractionId, second.InteractionId);
        Assert.Equal(first, registry.Find(firstExecutionId, "scope", "request"));
        Assert.Equal(second, registry.Find(secondExecutionId, "scope", "request"));
    }

    [Fact]
    public void InteractionRequestRegistry_SameExecutionDifferentInput_ThrowsConflict()
    {
        var executionId = Guid.CreateVersion7();
        var registry = new InteractionRequestRegistry();
        registry.Register("request", CreateRequest(executionId, "first"));

        var exception = Assert.Throws<AgwException>(() =>
            registry.Register("request", CreateRequest(executionId, "second"))
        );

        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, exception.Code);
    }

    private static UserInputRequest CreateRequest(Guid executionId, string value) =>
        new("sample", "Input", JsonSerializer.SerializeToElement(new { value }))
        {
            Source = new InteractionSource
            {
                NodeId = "node",
                ProviderScopeId = "scope",
                CallId = "call",
                ToolName = "sample",
                ExecutionId = executionId,
            },
        };
}
