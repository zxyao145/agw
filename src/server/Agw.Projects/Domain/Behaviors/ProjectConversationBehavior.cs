using Agw.Projects.Domain.ValueObjects;
using Agw.Shared.Contracts.Conversations;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;

namespace Agw.Projects.Domain.Behaviors;

public sealed class ProjectConversationBehavior
{
    public const string DefaultTitle = "New Chat";

    private const string PlaceholderTitle = "Untitled";
    private const int MaxTitleLength = 40;

    private readonly ProjectConversation _conversation;

    public ProjectConversationBehavior(ProjectConversation conversation)
    {
        _conversation = conversation;
    }

    /// <summary>
    /// <para>从消息文本派生会话标题，文本为空时回退到占位标题。</para>
    /// <para>Derives a conversation title from message text, falling back to the placeholder title when the text is blank.</para>
    /// </summary>
    public static string DeriveTitle(string? text, string fallback = DefaultTitle)
    {
        var trimmed = text?.Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            return fallback;
        }

        var firstLine = trimmed.Split(['\r', '\n'], 2)[0];
        return firstLine[..Math.Min(firstLine.Length, MaxTitleLength)];
    }

    public void SetInitialTitle(string? requestedTitle, string? input)
    {
        _conversation.Title = ResolveTitle(requestedTitle, input);
    }

    /// <summary>
    /// <para>当会话仍显示创建时的默认标题（"New Chat"）时，采纳由消息文本派生的标题。</para>
    /// <para>Adopts a title derived from message text while the conversation still shows the created-chat default title.</para>
    /// </summary>
    public void TryAdoptDerivedTitle(string? input)
    {
        var title = DeriveTitle(input);
        if (
            string.Equals(_conversation.Title, DefaultTitle, StringComparison.Ordinal)
            && !string.Equals(title, DefaultTitle, StringComparison.Ordinal)
        )
        {
            _conversation.Title = title;
        }
    }

    /// <summary>
    /// <para>当会话仍是实体默认标题（"Untitled"）时，采纳请求标题或由输入派生的标题。</para>
    /// <para>Adopts the requested or derived title while the conversation still carries the entity default title.</para>
    /// </summary>
    public void TryAdoptRequestedTitle(string? requestedTitle, string? input)
    {
        if (!string.Equals(_conversation.Title, PlaceholderTitle, StringComparison.Ordinal))
        {
            return;
        }

        _conversation.Title = ResolveTitle(requestedTitle, input);
    }

    public bool TryRename(string? title)
    {
        if (string.IsNullOrWhiteSpace(title))
        {
            return false;
        }

        _conversation.Title = title.Trim();
        return true;
    }

    public void SetOrigin(string kind, Guid? relateId)
    {
        var isNative = kind == ConversationKinds.Native;
        var isEvent = ConversationKinds.IsEvent(kind);
        if ((!isNative && !isEvent) || (isNative && relateId.HasValue) || (isEvent && !relateId.HasValue))
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        _conversation.Kind = kind;
        _conversation.RelateId = relateId;
    }

    public void StampUpdate(string user, DateTimeOffset now)
    {
        _conversation.UpdateBy = user;
        _conversation.UpdateTime = now;
    }

    public void EnsureIdentity(Guid conversationId)
    {
        if (_conversation.Id != conversationId)
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "The supplied conversation identity does not match the execution context."
            );
        }
    }

    /// <summary>
    /// 校验对话属于该项目；调用方提供 context ID 时还要与保存值一致。
    /// Ensures the conversation belongs to the project; a context ID supplied by the caller must also match the saved one.
    /// </summary>
    public void EnsureExecutionContext(Guid projectId, string? contextId)
    {
        var existingContextId = ContextIdUtil.NormalizeContextId(_conversation.ContextId);
        if (
            _conversation.ProjectId != projectId
            || (contextId != null && !string.Equals(existingContextId, contextId, StringComparison.Ordinal))
        )
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "The supplied conversation identity does not match the execution context."
            );
        }

        _conversation.ContextId = existingContextId;
    }

    /// <summary>
    /// 请求方可以写入这个对话：宿主可以写入任何对话，extension 只能写入自己创建的对话与开放对话。
    /// The requester may write the conversation: the host may write any conversation, an extension only its own and open ones.
    /// </summary>
    /// <param name="requesterExtensionId">请求方 extension 的 id，宿主为 null。The requesting extension id, null for the host.</param>
    /// <param name="hasAcceptedTurns">对话是否有已受理的 Turn。Whether the conversation has accepted turns.</param>
    public void EnsureWritableBy(string? requesterExtensionId, bool hasAcceptedTurns)
    {
        if (requesterExtensionId == null || IsCreatedBy(requesterExtensionId) || IsOpen(hasAcceptedTurns))
        {
            return;
        }

        throw new AgwException(ErrorCodes.ConversationReadOnly);
    }

    /// <summary>
    /// 对话由这个 extension 创建。The conversation was created by this extension.
    /// </summary>
    public bool IsCreatedBy(string requesterExtensionId) =>
        string.Equals(_conversation.ExtensionId, requesterExtensionId, StringComparison.Ordinal);

    /// <summary>
    /// extension 写入开放对话时成为它的创建方。
    /// An extension that writes an open conversation becomes its creator.
    /// </summary>
    public void RecordCreatorIfOpen(string? requesterExtensionId, bool hasAcceptedTurns)
    {
        if (requesterExtensionId != null && IsOpen(hasAcceptedTurns))
        {
            _conversation.ExtensionId = requesterExtensionId;
        }
    }

    /// <summary>
    /// <para>开始在绑定组中启用 provider session：当前生效记录已经使用该 ID 时返回该记录；ID 属于已归档记录时拒绝；否则停用当前生效记录并返回 null，调用方保存后再调用 <see cref="ActivateProviderSession"/>。</para>
    /// <para>Starts enabling a provider session in a binding group: returns the active record when it already uses the ID; rejects an ID of an archived record; otherwise archives the active record and returns null, after which the caller saves and calls <see cref="ActivateProviderSession"/>.</para>
    /// </summary>
    public ProjectConversationBinding? PrepareProviderSessionActivation(
        Guid agentId,
        string externalAgentName,
        string providerSessionId,
        string user,
        DateTimeOffset now,
        string agentflowNodeId = ""
    )
    {
        var group = GetBindingGroup(agentId, externalAgentName, agentflowNodeId);
        var active = group.SingleOrDefault(binding => binding.IsActive);
        if (active != null && string.Equals(active.ProviderSessionId, providerSessionId, StringComparison.Ordinal))
        {
            return active;
        }

        EnsureProviderSessionUnused(group, providerSessionId);
        if (active != null)
        {
            Archive(active, user, now);
        }

        return null;
    }

    /// <summary>
    /// <para>在没有生效记录的绑定组中创建并启用新的 provider session 记录。</para>
    /// <para>Creates and enables a new provider session record in a binding group that has no active record.</para>
    /// </summary>
    public ProjectConversationBinding ActivateProviderSession(
        Guid agentId,
        string externalAgentName,
        string providerSessionId,
        string user,
        DateTimeOffset now,
        string agentflowNodeId = ""
    )
    {
        var group = GetBindingGroup(agentId, externalAgentName, agentflowNodeId);
        if (group.Any(binding => binding.IsActive))
        {
            throw new AgwException(
                ErrorCodes.ConversationSessionConflict,
                "The binding group already has an active provider session."
            );
        }

        EnsureProviderSessionUnused(group, providerSessionId);
        // 记录 ID 留空，由持久化在保存时生成；通过导航加入的新记录因此按新增处理。
        // The record ID stays empty for persistence to generate on save, so a record added through the navigation is treated as new.
        var binding = new ProjectConversationBinding
        {
            ProjectConversationId = _conversation.Id,
            AgentId = agentId,
            ExternalAgentName = externalAgentName,
            ProviderSessionId = providerSessionId,
            AgentflowNodeId = agentflowNodeId,
            IsActive = true,
            CreateBy = _conversation.CreateBy ?? user,
            CreateTime = now,
        };
        _conversation.Bindings.Add(binding);
        return binding;
    }

    /// <summary>
    /// <para>停用指定记录；记录已经归档时保持不变并返回 false。</para>
    /// <para>Archives the specified record; an already archived record stays unchanged and false is returned.</para>
    /// </summary>
    public bool ArchiveProviderSession(Guid bindingId, string user, DateTimeOffset now)
    {
        var binding =
            _conversation.Bindings.SingleOrDefault(binding => binding.Id == bindingId)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Provider session binding not found.");
        if (!binding.IsActive)
        {
            return false;
        }

        Archive(binding, user, now);
        return true;
    }

    internal IReadOnlyList<ProviderSessionTurnState> AppendProviderTurn(
        Guid agentId,
        string externalAgentName,
        string agentflowNodeId,
        IReadOnlyList<ProviderSessionTurnState> turns,
        string providerTurnId,
        Guid executionId,
        string user,
        DateTimeOffset now
    )
    {
        if (string.IsNullOrWhiteSpace(providerTurnId) || executionId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam, "Provider turn identity is required.");

        var binding = GetActiveBinding(agentId, externalAgentName, agentflowNodeId);
        if (binding == null)
            throw new AgwException(ErrorCodes.ResourceNotFound, "Active provider session binding not found.");

        var existing = turns.SingleOrDefault(turn =>
            string.Equals(turn.ProviderTurnId, providerTurnId, StringComparison.Ordinal)
        );
        if (existing != null)
        {
            if (existing.ExecutionId != executionId)
                throw new AgwException(
                    ErrorCodes.ConversationSessionConflict,
                    "The provider turn belongs to another execution."
                );
            return turns;
        }

        binding.UpdateBy = user;
        binding.UpdateTime = now;
        return turns.Append(new ProviderSessionTurnState(providerTurnId, executionId)).ToArray();
    }

    internal IReadOnlyList<ProviderSessionTurnState> RebindProviderSession(
        Guid agentId,
        string externalAgentName,
        string agentflowNodeId,
        string providerSessionId,
        IReadOnlyList<ProviderSessionTurnState> turns,
        int keepTurnCount,
        string user,
        DateTimeOffset now
    )
    {
        if (string.IsNullOrWhiteSpace(providerSessionId) || keepTurnCount < 0)
            throw new AgwException(ErrorCodes.InvalidParam, "Provider session and turn count are required.");

        var group = GetBindingGroup(agentId, externalAgentName, agentflowNodeId);
        var active =
            group.SingleOrDefault(binding => binding.IsActive)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Active provider session binding not found.");
        if (keepTurnCount > turns.Count)
            throw new AgwException(ErrorCodes.InvalidParam, "The provider session does not contain that many turns.");

        var retainedTurns = turns.Take(keepTurnCount).ToArray();
        if (string.Equals(active.ProviderSessionId, providerSessionId, StringComparison.Ordinal))
        {
            if (retainedTurns.Length != turns.Count)
            {
                active.UpdateBy = user;
                active.UpdateTime = now;
            }
            return retainedTurns;
        }

        EnsureProviderSessionUnused(group, providerSessionId);
        Archive(active, user, now);
        _conversation.Bindings.Add(
            new ProjectConversationBinding
            {
                ProjectConversationId = _conversation.Id,
                AgentId = agentId,
                ExternalAgentName = externalAgentName,
                ProviderSessionId = providerSessionId,
                AgentflowNodeId = agentflowNodeId,
                IsActive = true,
                CreateBy = _conversation.CreateBy ?? user,
                CreateTime = now,
            }
        );
        return retainedTurns;
    }

    internal IReadOnlyList<ProviderSessionTurnState> RebindProviderSessionForCheckpoint(
        Guid agentId,
        string agentflowNodeId,
        string expectedProviderSessionId,
        string providerSessionId,
        IReadOnlyList<ProviderSessionTurnState> turns,
        int keepTurnCount,
        string user,
        DateTimeOffset now
    )
    {
        if (
            agentId == Guid.Empty
            || string.IsNullOrWhiteSpace(agentflowNodeId)
            || string.IsNullOrWhiteSpace(expectedProviderSessionId)
            || string.IsNullOrWhiteSpace(providerSessionId)
            || keepTurnCount < 0
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Provider session rebind data is invalid.");

        var active = GetActiveProviderSessionBinding(agentId, agentflowNodeId);
        if (!string.Equals(active.ProviderSessionId, expectedProviderSessionId, StringComparison.Ordinal))
            throw new AgwException(
                ErrorCodes.ConversationSessionConflict,
                "The active provider session changed before the checkpoint branch was committed."
            );

        if (keepTurnCount > turns.Count)
            throw new AgwException(
                ErrorCodes.ConversationSessionConflict,
                "The provider session no longer contains the requested checkpoint prefix."
            );

        return RebindProviderSession(
            agentId,
            active.ExternalAgentName,
            agentflowNodeId,
            providerSessionId,
            turns,
            keepTurnCount,
            user,
            now
        );
    }

    internal ProjectConversationBinding GetActiveProviderSessionBinding(Guid agentId, string agentflowNodeId)
    {
        var activeBindings = _conversation
            .Bindings.Where(binding =>
                binding.AgentId == agentId
                && string.Equals(binding.AgentflowNodeId, agentflowNodeId, StringComparison.Ordinal)
                && binding.IsActive
            )
            .ToArray();
        if (activeBindings.Length != 1)
            throw new AgwException(
                ErrorCodes.ConversationSessionConflict,
                "The active provider session changed before the checkpoint branch was committed."
            );

        return activeBindings[0];
    }

    internal ProjectConversationBinding? GetActiveProviderSessionBinding(
        Guid agentId,
        string externalAgentName,
        string agentflowNodeId
    ) => GetActiveBinding(agentId, externalAgentName, agentflowNodeId);

    private ProjectConversationBinding? GetActiveBinding(
        Guid agentId,
        string externalAgentName,
        string agentflowNodeId
    ) => GetBindingGroup(agentId, externalAgentName, agentflowNodeId).SingleOrDefault(binding => binding.IsActive);

    private List<ProjectConversationBinding> GetBindingGroup(
        Guid agentId,
        string externalAgentName,
        string agentflowNodeId
    ) =>
        _conversation
            .Bindings.Where(binding =>
                binding.AgentId == agentId
                && string.Equals(binding.AgentflowNodeId, agentflowNodeId, StringComparison.Ordinal)
                && string.Equals(binding.ExternalAgentName, externalAgentName, StringComparison.Ordinal)
            )
            .ToList();

    private static void EnsureProviderSessionUnused(
        IEnumerable<ProjectConversationBinding> group,
        string providerSessionId
    )
    {
        if (group.Any(binding => string.Equals(binding.ProviderSessionId, providerSessionId, StringComparison.Ordinal)))
        {
            throw new AgwException(
                ErrorCodes.ConversationSessionConflict,
                "The provider session has been archived and cannot be activated again."
            );
        }
    }

    private static void Archive(ProjectConversationBinding binding, string user, DateTimeOffset now)
    {
        binding.IsActive = false;
        binding.UpdateBy = user;
        binding.UpdateTime = now;
    }

    /// <summary>
    /// 开放对话：宿主创建、从未清空记录、没有已受理的 Turn；所有 extension 都可以写入。
    /// An open conversation: created by the host, never cleared and without accepted turns; every extension may write it.
    /// </summary>
    public static bool IsOpenToExtensions(string extensionId, int generation, bool hasAcceptedTurns) =>
        string.Equals(extensionId, ConversationCreators.Host, StringComparison.Ordinal)
        && generation == 0
        && !hasAcceptedTurns;

    private bool IsOpen(bool hasAcceptedTurns) =>
        IsOpenToExtensions(_conversation.ExtensionId, _conversation.Generation, hasAcceptedTurns);

    private static string ResolveTitle(string? requestedTitle, string? input) =>
        string.IsNullOrWhiteSpace(requestedTitle) ? DeriveTitle(input) : requestedTitle.Trim();
}
