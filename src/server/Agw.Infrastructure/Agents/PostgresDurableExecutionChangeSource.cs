using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Configuration;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Agw.Infrastructure.Agents;

public sealed class PostgresDurableExecutionChangeSource : IDurableExecutionChangeSource
{
    private readonly IOptions<DatabaseSettings> _settings;

    public PostgresDurableExecutionChangeSource(IOptions<DatabaseSettings> settings)
    {
        _settings = settings;
    }

    public async Task ListenAsync(
        Action connected,
        Action<DurableExecutionChange> changed,
        CancellationToken cancellationToken
    )
    {
        var connectionString = new NpgsqlConnectionStringBuilder(_settings.Value.ConnectionString)
        {
            Pooling = false,
            Multiplexing = false,
        };

        await using var connection = new NpgsqlConnection(connectionString.ConnectionString);
        connection.Notification += (_, notification) =>
        {
            if (notification.Channel == "agw_durable_ready")
            {
                if (notification.Payload.Length == 0)
                    changed(new DurableExecutionChange(DurableExecutionChangeKind.WorkAvailable));
                else if (Guid.TryParseExact(notification.Payload, "D", out var conversationId))
                    changed(
                        new DurableExecutionChange(DurableExecutionChangeKind.ConversationAccepted, conversationId)
                    );
            }
            else if (
                notification.Channel == "agw_durable_events"
                && Guid.TryParseExact(notification.Payload, "D", out var turnId)
            )
            {
                changed(new DurableExecutionChange(DurableExecutionChangeKind.EventsCommitted, turnId));
            }
        };
        await connection.OpenAsync(cancellationToken).ConfigureAwait(false);
        await using (var command = new NpgsqlCommand("LISTEN agw_durable_ready; LISTEN agw_durable_events", connection))
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);

        connected();
        while (!cancellationToken.IsCancellationRequested)
            await connection.WaitAsync(cancellationToken).ConfigureAwait(false);
    }
}
