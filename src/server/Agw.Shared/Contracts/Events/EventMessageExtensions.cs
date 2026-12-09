using System.Globalization;

namespace Agw.Shared.Contracts.Events;

public static class EventMessageExtensions
{
    public const string ChainId = "chainid";
    public const string Hops = "hops";
    public const string TraceParent = "traceparent";

    public static void SetEventMetadata(
        Dictionary<string, CloudEventAttributeValue> extensions,
        Guid chainId,
        int hops,
        string? traceParent
    )
    {
        extensions[ChainId] = new(CloudEventAttributeKind.String, chainId.ToString("D"));
        extensions[Hops] = new(CloudEventAttributeKind.Integer, hops.ToString(CultureInfo.InvariantCulture));
        if (traceParent is not null)
            extensions[TraceParent] = new(CloudEventAttributeKind.String, traceParent);
        else
            extensions.Remove(TraceParent);
    }
}
