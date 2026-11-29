using System.Diagnostics;
using Agw.Shared.Diagnostics;
using OpenTelemetry;

namespace Agw.Agents.Execution.Diagnostics;

/// <summary>
/// 为执行中创建的 chat span 写入 gen_ai.conversation.id：MEAI 只从 ChatOptions.ConversationId 读取它，Agw 不设置 ChatOptions.ConversationId，因为设置后模型服务会认为历史由服务端保存。
/// Writes gen_ai.conversation.id on chat spans created during execution: MEAI reads it only from ChatOptions.ConversationId, which Agw leaves unset because setting it makes the model service treat history as stored server side.
/// </summary>
public sealed class GenAIConversationActivityProcessor : BaseProcessor<Activity>
{
    private readonly IAgentExecutionContextAccessor _executionContext;

    public GenAIConversationActivityProcessor(IAgentExecutionContextAccessor executionContext)
    {
        _executionContext = executionContext;
    }

    public override void OnStart(Activity data)
    {
        if (
            data.Source.Name == AgwTelemetry.GenAISourceName
            && data.GetTagItem(AgwTelemetry.Attributes.ConversationId) == null
            && _executionContext.Current is { } context
        )
            data.SetTag(AgwTelemetry.Attributes.ConversationId, context.ProjectConversationId.ToString());
    }
}
