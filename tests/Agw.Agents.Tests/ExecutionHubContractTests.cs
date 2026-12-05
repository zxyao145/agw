using System.Reflection;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.SignalR;
using Agw.Agents.Execution.Outbound.SignalR;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.SignalR;

namespace Agw.Agents.Tests;

public class ExecutionHubContractTests
{
    [Fact]
    public void Hub_ExposesOnlyCommandDispatchForExecutionControl()
    {
        var publicMethods = typeof(ExecutionHub)
            .GetMethods()
            .Where(method => method.DeclaringType == typeof(ExecutionHub))
            .Select(method => method.Name)
            .ToArray();

        Assert.Contains(nameof(ExecutionHub.DispatchCommand), publicMethods);
        Assert.Contains(nameof(ExecutionHub.SubscribeConversation), publicMethods);
        Assert.DoesNotContain("GetExecutionProvider", publicMethods);
        Assert.DoesNotContain("FindInProcessExecution", publicMethods);
        Assert.DoesNotContain("RecoverInProcessExecution", publicMethods);
        Assert.DoesNotContain("StartExecution", publicMethods);
        Assert.DoesNotContain("AttachExecution", publicMethods);
        Assert.DoesNotContain("InterruptExecution", publicMethods);
    }

    [Fact]
    public void SubscribeConversation_AcceptsResumeAndReturnsSubscription()
    {
        var method = typeof(ExecutionHub).GetMethod(nameof(ExecutionHub.SubscribeConversation));

        Assert.NotNull(method);
        Assert.Equal(typeof(Task<ConversationSubscription>), method.ReturnType);
        Assert.Equal(typeof(ConversationSubscriptionRequest), Assert.Single(method.GetParameters()).ParameterType);
    }

    [Fact]
    public void DispatchCommand_AcceptsPolymorphicAgentRunCommand()
    {
        var parameter = typeof(ExecutionHub).GetMethod(nameof(ExecutionHub.DispatchCommand))!.GetParameters().Single();

        Assert.Equal(typeof(AgentRunCommand), parameter.ParameterType);
    }

    [Fact]
    public void GetAgentflowNodeStatuses_ExposedOnHub_AcceptsProjectConversationAndTurnIds()
    {
        var method = typeof(ExecutionHub).GetMethod(nameof(ExecutionHub.GetAgentflowNodeStatuses));

        Assert.NotNull(method);
        Assert.Equal(typeof(Task<AgentflowNodeStatusSnapshot>), method.ReturnType);
        Assert.Equal(
            [("projectId", typeof(Guid)), ("conversationId", typeof(Guid)), ("turnId", typeof(Guid?))],
            method.GetParameters().Select(parameter => (parameter.Name, parameter.ParameterType))
        );
    }

    [Fact]
    public void ClientContract_ReceivesRawAgwMessage()
    {
        var parameter = typeof(IExecutionHubClient)
            .GetMethod(nameof(IExecutionHubClient.ReceiveMessage))!
            .GetParameters()
            .Single();

        Assert.Equal(typeof(AgwMessage), parameter.ParameterType);
    }

    [Fact]
    public async Task DispatchBoundary_FilePathOutsideRoot_UsesStableHubError()
    {
        var invokeAsync = typeof(ExecutionHub).GetMethod("InvokeAsync", BindingFlags.NonPublic | BindingFlags.Static);
        Assert.NotNull(invokeAsync);
        var action = new Func<Task>(() =>
            Task.FromException(
                new AgwException(ErrorCodes.FilePathOutsideRoot, "Path is outside the project workspace.")
            )
        );
        var invocation = Assert.IsAssignableFrom<Task>(invokeAsync.Invoke(null, [action]));

        var exception = await Assert.ThrowsAsync<HubException>(() => invocation);

        Assert.Equal(
            $"{ErrorCodes.FilePathOutsideRoot.Code}: Path is outside the project workspace.",
            exception.Message
        );
    }
}
