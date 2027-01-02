using System.Text.Json.Serialization;
using Agw.Projects.Contracts.History;
using Agw.Shared;

namespace Agw.Agents.Contracts.Messages;

public class AgwUserInput
{
    public string MessageId { get; init; } = Guid.CreateVersion7().ToString();
    public DateTimeOffset? CreatedAt
    {
        get;
        init => field = value?.ToUniversalTime();
    }
    public string? Author { get; init; } = Constants.DefaultInputAuthor;
    public required List<AgwContent> Contents { get; init; }

    // 仅服务端校验卡片后设置。Only the server can associate an input with a validated card.
    [JsonIgnore]
    public AsyncQuestionCard? AsyncQuestion { get; init; }
}
