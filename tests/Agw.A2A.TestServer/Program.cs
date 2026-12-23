using System.Globalization;
using System.Net;
using global::A2A;
using global::A2A.AspNetCore;
using Microsoft.Extensions.Logging;

if (args.Length != 1 || !int.TryParse(args[0], CultureInfo.InvariantCulture, out var port))
{
    throw new ArgumentException("A single TCP port is required.");
}

var builder = WebApplication.CreateSlimBuilder();
builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, port));
builder.Logging.ClearProviders();
builder.Services.AddSingleton<ITaskStore, InMemoryTaskStore>();
var handler = new ScriptedAgentHandler();
builder.Services.AddSingleton<IA2ARequestHandler>(services => new A2AServer(
    handler,
    services.GetRequiredService<ITaskStore>(),
    new ChannelEventNotifier(),
    services.GetRequiredService<ILogger<A2AServer>>()
));
var app = builder.Build();
var card = new AgentCard
{
    Name = "agw-browser-reply-agent",
    Description = "A scripted A2A endpoint for browser reply coverage.",
    Version = "1.0.0",
    Capabilities = new AgentCapabilities { Streaming = true },
};
card.SupportedInterfaces.Add(
    new AgentInterface
    {
        Url = $"http://127.0.0.1:{port}/agent",
        ProtocolBinding = ProtocolBindingNames.HttpJson,
        ProtocolVersion = "1.0",
    }
);
var requestHandler = app.Services.GetRequiredService<IA2ARequestHandler>();
app.MapHttpA2A(requestHandler, card, "/agent");
app.MapWellKnownAgentCard(card, "/agent");
await app.RunAsync();

internal sealed class ScriptedAgentHandler : IAgentHandler
{
    public async Task ExecuteAsync(
        RequestContext context,
        AgentEventQueue eventQueue,
        CancellationToken cancellationToken
    )
    {
        var updater = new TaskUpdater(eventQueue, context.TaskId, context.ContextId);
        if (!context.IsContinuation)
        {
            await updater.SubmitAsync(cancellationToken);
            if (context.UserText?.Contains("Stream numbered rows.", StringComparison.Ordinal) == true)
            {
                await updater.StartWorkAsync(cancellationToken: cancellationToken);
                const int rowCount = 120;
                for (var row = 1; row <= rowCount; row++)
                {
                    await updater.AddArtifactAsync(
                        [Part.FromText($"- **Row {row:D3}**: `sample`\n")],
                        "rows",
                        append: row > 1,
                        lastChunk: row == rowCount,
                        cancellationToken: cancellationToken
                    );
                    if (row < rowCount)
                    {
                        await Task.Delay(TimeSpan.FromMilliseconds(50), cancellationToken);
                    }
                }

                await updater.CompleteAsync(cancellationToken: cancellationToken);
                return;
            }

            if (context.UserText?.Contains("Complete for nested gate.", StringComparison.Ordinal) == true)
            {
                await updater.CompleteAsync(Status(context, "Review complete."), cancellationToken);
                return;
            }

            await updater.RequireInputAsync(Status(context, "Which city?"), cancellationToken);
            return;
        }

        await updater.CompleteAsync(Status(context, $"Reply received: {context.UserText}"), cancellationToken);
    }

    public async Task CancelAsync(
        RequestContext context,
        AgentEventQueue eventQueue,
        CancellationToken cancellationToken
    ) => await new TaskUpdater(eventQueue, context.TaskId, context.ContextId).CancelAsync(cancellationToken);

    private static Message Status(RequestContext context, string text) =>
        new()
        {
            MessageId = Guid.NewGuid().ToString("N"),
            ContextId = context.ContextId,
            TaskId = context.TaskId,
            Role = Role.Agent,
            Parts = [Part.FromText(text)],
        };
}
