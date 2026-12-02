using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Commands.Setting;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes;

namespace Agw.Agents.Tests;

public class ExecutionSettingsTests
{
    [Fact]
    public void DurableSettings_RoundTrip_PreservesUnattendedPermissions()
    {
        var settings = ExecutionSettings
            .CreateDefault()
            .WithPermissionMode(AgwPermissionMode.FullAccess)
            .WithHumanInteractionPolicy(HumanInteractionPolicy.Reject);
        var snapshot = DurableExecutionMapper.FromSettings(settings);

        var restored = JsonSerializer.Deserialize<DurableExecutionSettings>(JsonSerializer.Serialize(snapshot))!;

        var conversationId = Guid.CreateVersion7();
        Assert.Equal(
            AgwPermissionMode.FullAccess,
            restored.ToRuntimeSettings(Guid.CreateVersion7(), conversationId).PermissionMode
        );
        var runtimeSettings = restored.ToRuntimeSettings(Guid.CreateVersion7(), conversationId);
        Assert.Equal(conversationId, runtimeSettings.ConversationId);
        Assert.Equal(HumanInteractionPolicy.Reject, runtimeSettings.HumanInteractionPolicy);
        Assert.Equal(settings.PermissionVersion, runtimeSettings.PermissionVersion);
        Assert.Equal(settings.Resume, runtimeSettings.Resume);
        Assert.Equal(
            HumanInteractionPolicy.Reject,
            settings.WithPermissionMode(AgwPermissionMode.AlwaysAsk).HumanInteractionPolicy
        );
        Assert.NotEqual(settings, settings.WithHumanInteractionPolicy(HumanInteractionPolicy.Allow));
    }

    [Fact]
    public void DurableSettings_LegacyPayload_PreservesDefaults()
    {
        var restored = JsonSerializer.Deserialize<DurableExecutionSettings>(
            """{"EnvironmentVariables":{},"Resume":false}"""
        )!;

        Assert.Null(restored.PermissionMode);
        Assert.Equal(HumanInteractionPolicy.Allow, restored.HumanInteractionPolicy);
        Assert.Equal(BackgroundToolPolicy.Default, restored.ToolPolicy);
    }

    [Fact]
    public void ToolPolicy_SurvivesDerivedAndDurableSettings()
    {
        var settings = ExecutionSettings.CreateDefault().WithToolPolicy(BackgroundToolPolicy.None);

        Assert.Equal(BackgroundToolPolicy.None, settings.WithPermissionMode(AgwPermissionMode.FullAccess).ToolPolicy);
        Assert.Equal(
            BackgroundToolPolicy.None,
            settings.WithHumanInteractionPolicy(HumanInteractionPolicy.Reject).ToolPolicy
        );

        var snapshot = DurableExecutionMapper.FromSettings(settings);
        var restored = JsonSerializer.Deserialize<DurableExecutionSettings>(JsonSerializer.Serialize(snapshot))!;

        Assert.Equal(
            BackgroundToolPolicy.None,
            restored.ToRuntimeSettings(Guid.CreateVersion7(), Guid.CreateVersion7()).ToolPolicy
        );
        Assert.NotEqual(settings, settings.WithToolPolicy(BackgroundToolPolicy.Default));
    }

    [Fact]
    public void FromCommand_CopiesMutableEnvironmentVariables()
    {
        var command = new SettingCommand(
            Guid.CreateVersion7(),
            Guid.CreateVersion7(),
            new Dictionary<string, string> { ["TOKEN"] = "original" }
        );

        var settings = SettingCommandMapper.FromCommand(command);
        command.EnvironmentVariables["TOKEN"] = "changed";

        Assert.Equal("original", settings.EnvironmentVariables["TOKEN"]);
    }

    [Fact]
    public void Equals_WhenResumeDiffers_ReturnsFalse()
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var left = SettingCommandMapper.FromCommand(new SettingCommand(projectId, conversationId) { Resume = false });
        var right = SettingCommandMapper.FromCommand(new SettingCommand(projectId, conversationId) { Resume = true });

        Assert.NotEqual(left, right);
    }

    [Fact]
    public void Equals_WhenConversationDiffers_ReturnsFalse()
    {
        var projectId = Guid.CreateVersion7();

        var left = SettingCommandMapper.FromCommand(new SettingCommand(projectId, Guid.CreateVersion7()));
        var right = SettingCommandMapper.FromCommand(new SettingCommand(projectId, Guid.CreateVersion7()));

        Assert.NotEqual(left, right);
    }

    [Fact]
    public void PermissionMode_IsPreservedAndParticipatesInEquality()
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var command = new SettingCommand(projectId, conversationId, permissionMode: AgwPermissionMode.FullAccess);

        var settings = SettingCommandMapper.FromCommand(command);

        Assert.Equal(AgwPermissionMode.FullAccess, settings.PermissionMode);
        Assert.NotEqual(
            settings,
            SettingCommandMapper.FromCommand(
                new SettingCommand(projectId, conversationId, permissionMode: AgwPermissionMode.AlwaysAsk)
            )
        );
        Assert.Equal("\"fullAccess\"", JsonSerializer.Serialize(AgwPermissionMode.FullAccess));
    }

    [Fact]
    public void ResultOnly_IsPreservedAndExcludedFromEquality()
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();

        var settings = SettingCommandMapper.FromCommand(
            new SettingCommand(projectId, conversationId, resultOnly: true)
        );

        Assert.True(settings.ResultOnly);
        Assert.Equal(settings, SettingCommandMapper.FromCommand(new SettingCommand(projectId, conversationId)));
        Assert.False(settings.WithResultOnly(false).ResultOnly);
    }

    [Fact]
    public void ExtensionId_IsPreservedAndParticipatesInEquality()
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();

        var settings = SettingCommandMapper.FromCommand(
            new SettingCommand(projectId, conversationId, extensionId: TestExtensionIds.Sample)
        );

        Assert.Equal(TestExtensionIds.Sample, settings.ExtensionId);
        Assert.NotEqual(settings, SettingCommandMapper.FromCommand(new SettingCommand(projectId, conversationId)));
        Assert.Equal(
            settings,
            SettingCommandMapper.FromCommand(
                new SettingCommand(projectId, conversationId, extensionId: TestExtensionIds.Sample)
            )
        );
        Assert.Equal(
            settings.GetHashCode(),
            SettingCommandMapper
                .FromCommand(new SettingCommand(projectId, conversationId, extensionId: TestExtensionIds.Sample))
                .GetHashCode()
        );
    }

    [Fact]
    public void ExtensionId_SurvivesDerivedSettings()
    {
        var settings = new ExecutionSettings(Guid.CreateVersion7(), extensionId: TestExtensionIds.Sample);

        Assert.Equal(TestExtensionIds.Sample, settings.WithPermissionMode(AgwPermissionMode.FullAccess).ExtensionId);
        Assert.Equal(
            TestExtensionIds.Sample,
            settings.WithPermissionSnapshot(AgwPermissionMode.AlwaysAsk, 3).ExtensionId
        );
        Assert.Equal(
            TestExtensionIds.Sample,
            settings.WithHumanInteractionPolicy(HumanInteractionPolicy.Reject).ExtensionId
        );
        Assert.Equal(TestExtensionIds.Sample, settings.WithResultOnly(true).ExtensionId);
        Assert.Equal(TestExtensionIds.Sample, settings.WithConversationId(Guid.CreateVersion7()).ExtensionId);
    }

    [Fact]
    public void DurableSettings_RoundTrip_LeavesExtensionIdOut()
    {
        var settings = new ExecutionSettings(
            Guid.CreateVersion7(),
            Guid.CreateVersion7(),
            extensionId: TestExtensionIds.Sample
        );

        var snapshot = DurableExecutionMapper.FromSettings(settings);
        var json = JsonSerializer.Serialize(snapshot);
        var restored = JsonSerializer.Deserialize<DurableExecutionSettings>(json)!;

        Assert.DoesNotContain(TestExtensionIds.Sample, json, StringComparison.Ordinal);
        Assert.Null(restored.ToRuntimeSettings(Guid.CreateVersion7(), Guid.CreateVersion7()).ExtensionId);
    }

    [Fact]
    public void ResultOnly_SurvivesDerivedSettingsAndDurableRoundTrip()
    {
        var settings = ExecutionSettings.CreateDefault().WithResultOnly(true);

        Assert.True(settings.WithPermissionMode(AgwPermissionMode.FullAccess).ResultOnly);
        Assert.True(settings.WithHumanInteractionPolicy(HumanInteractionPolicy.Reject).ResultOnly);

        var snapshot = DurableExecutionMapper.FromSettings(settings);
        var restored = JsonSerializer.Deserialize<DurableExecutionSettings>(JsonSerializer.Serialize(snapshot))!;

        Assert.True(restored.ToRuntimeSettings(Guid.CreateVersion7(), Guid.CreateVersion7()).ResultOnly);
    }

    [Fact]
    public void NodePermissionVersion_OtherNodeChanged_Unchanged()
    {
        var agentflowId = Guid.CreateVersion7();
        var nodeAAgentId = Guid.CreateVersion7();
        var nodeBAgentId = Guid.CreateVersion7();
        var settings = ExecutionSettings
            .CreateDefault()
            .WithNodePermissionModes([
                new AgentflowNodePermissionMode(agentflowId, "a", nodeAAgentId, AgwPermissionMode.AllowSameArguments),
                new AgentflowNodePermissionMode(agentflowId, "b", nodeBAgentId, AgwPermissionMode.AllowSameArguments),
            ]);
        var nodeBVersion = settings.ResolveNodePermission(agentflowId, "b", nodeBAgentId).Version;

        var changedNodeA = settings.WithNodePermissionMode(
            new AgentflowNodePermissionMode(agentflowId, "a", nodeAAgentId, AgwPermissionMode.AlwaysAsk)
        );
        var changedTurnMode = changedNodeA.WithPermissionMode(AgwPermissionMode.FullAccess);

        Assert.Equal(nodeBVersion, changedNodeA.ResolveNodePermission(agentflowId, "b", nodeBAgentId).Version);
        Assert.Equal(nodeBVersion, changedTurnMode.ResolveNodePermission(agentflowId, "b", nodeBAgentId).Version);
    }

    [Fact]
    public void NodePermissionVersion_SwitchedAndReturned_Changes()
    {
        var agentflowId = Guid.CreateVersion7();
        var agentId = Guid.CreateVersion7();
        var selection = new AgentflowNodePermissionMode(
            agentflowId,
            "node",
            agentId,
            AgwPermissionMode.AllowSameArguments
        );
        var settings = ExecutionSettings
            .CreateDefault()
            .WithPermissionMode(AgwPermissionMode.FullAccess)
            .WithNodePermissionModes([selection]);
        var originalVersion = settings.ResolveNodePermission(agentflowId, "node", agentId).Version;

        var changed = settings.WithNodePermissionMode(selection with { PermissionMode = AgwPermissionMode.AlwaysAsk });
        var returned = changed.WithNodePermissionMode(selection);
        var cleared = returned.WithNodePermissionMode(selection with { PermissionMode = null });

        Assert.True(changed.ResolveNodePermission(agentflowId, "node", agentId).Version > originalVersion);
        Assert.True(returned.ResolveNodePermission(agentflowId, "node", agentId).Version > originalVersion);
        Assert.True(cleared.ResolveNodePermission(agentflowId, "node", agentId).Version > originalVersion);
        Assert.Equal(AgwPermissionMode.FullAccess, cleared.ResolveNodePermission(agentflowId, "node", agentId).Mode);
    }

    [Fact]
    public void ResolveNodePermission_OtherAgentflowOrAgent_UsesTurnMode()
    {
        var agentflowId = Guid.CreateVersion7();
        var agentId = Guid.CreateVersion7();
        var settings = ExecutionSettings
            .CreateDefault()
            .WithPermissionMode(AgwPermissionMode.FullAccess)
            .WithNodePermissionModes([
                new AgentflowNodePermissionMode(agentflowId, "node", agentId, AgwPermissionMode.AllowSameArguments),
            ]);

        var otherAgentflow = settings.ResolveNodePermission(Guid.CreateVersion7(), "node", agentId);
        var otherAgent = settings.ResolveNodePermission(agentflowId, "node", Guid.CreateVersion7());

        Assert.Equal(AgwPermissionMode.FullAccess, otherAgentflow.Mode);
        Assert.Equal(settings.PermissionModeVersion, otherAgentflow.Version);
        Assert.Equal(AgwPermissionMode.FullAccess, otherAgent.Mode);
        Assert.Equal(settings.PermissionModeVersion, otherAgent.Version);
    }

    [Fact]
    public void DurableManifest_NodePermissionModes_RoundTrip()
    {
        var agentflowId = Guid.CreateVersion7();
        var firstAgentId = Guid.CreateVersion7();
        var secondAgentId = Guid.CreateVersion7();
        var settings = ExecutionSettings
            .CreateDefault()
            .WithPermissionMode(AgwPermissionMode.FullAccess)
            .WithNodePermissionModes([
                new AgentflowNodePermissionMode(agentflowId, "review", firstAgentId, AgwPermissionMode.AlwaysAsk),
                new AgentflowNodePermissionMode(
                    agentflowId,
                    "coding",
                    secondAgentId,
                    AgwPermissionMode.AllowSameArguments
                ),
            ]);
        var snapshot = DurableExecutionMapper.FromSettings(settings);

        var restored = JsonSerializer.Deserialize<DurableExecutionSettings>(JsonSerializer.Serialize(snapshot))!;
        var runtimeSettings = restored.ToRuntimeSettings(Guid.CreateVersion7(), Guid.CreateVersion7());

        Assert.Equal(settings.NodePermissionModes, runtimeSettings.NodePermissionModes);
        Assert.Equal(settings.PermissionModeVersion, runtimeSettings.PermissionModeVersion);
    }
}
