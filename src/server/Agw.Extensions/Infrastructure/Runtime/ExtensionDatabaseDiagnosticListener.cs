using System.Diagnostics;
using Microsoft.EntityFrameworkCore;
using DiagnosticEvent = System.Collections.Generic.KeyValuePair<string, object?>;

namespace Agw.Extensions.Infrastructure.Runtime;

internal sealed class ExtensionDatabaseDiagnosticListener : DiagnosticListener
{
    public ExtensionDatabaseDiagnosticListener()
        : base(DbLoggerCategory.Name) { }

    // OpenTelemetry 会保留订阅句柄。监听器关闭时释放缓存了扩展 EF Core 类型的观察者。
    // OpenTelemetry retains the subscription handle. Release its observer and cached private EF Core types on completion.
    public override IDisposable Subscribe(IObserver<DiagnosticEvent> observer) =>
        base.Subscribe(new GenerationObserver(observer));

    private sealed class GenerationObserver : IObserver<DiagnosticEvent>
    {
        private IObserver<DiagnosticEvent>? _observer;

        public GenerationObserver(IObserver<DiagnosticEvent> observer)
        {
            _observer = observer;
        }

        public void OnNext(DiagnosticEvent value) => _observer?.OnNext(value);

        public void OnError(Exception error) => _observer?.OnError(error);

        public void OnCompleted() => Interlocked.Exchange(ref _observer, null)?.OnCompleted();
    }
}
