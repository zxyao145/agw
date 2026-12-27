using Microsoft.AspNetCore.Http;

namespace Agw.Files.Api;

internal static class WorkspaceWatchStream
{
    public static async Task WriteAsync<T>(
        HttpResponse response,
        CancellationToken stopping,
        Func<CancellationToken, IAsyncEnumerable<T>> watch,
        Func<T, string> format
    )
    {
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(
            response.HttpContext.RequestAborted,
            stopping
        );
        var ct = cancellation.Token;
        try
        {
            await foreach (var change in watch(ct))
            {
                if (!response.HasStarted)
                {
                    response.ContentType = "text/event-stream";
                    response.Headers.CacheControl = "no-store";
                    response.Headers["X-Accel-Buffering"] = "no";
                }
                await response.WriteAsync($"data: {format(change)}\n\n", ct);
                await response.Body.FlushAsync(ct);
            }
        }
        catch (OperationCanceledException) when (stopping.IsCancellationRequested)
        {
            return;
        }
    }
}
