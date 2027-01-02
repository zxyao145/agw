using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Agw.Extensions.Application.Marketplace;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Agw.Extensions.Tests;

public sealed class MarketplaceFeedTests
{
    [Fact]
    public async Task CatalogAsync_PrivateSource_ProtectsCredentialsAndIsolatesCachedResponses()
    {
        var ct = TestContext.Current.CancellationToken;
        using var key = ECDsa.Create();
        var request = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256);
        var names = new SubjectAlternativeNameBuilder();
        names.AddIpAddress(IPAddress.Loopback);
        request.CertificateExtensions.Add(names.Build());
        var now = TimeProvider.System.GetUtcNow();
        using var cert = request.CreateSelfSigned(now.AddMinutes(-1), now.AddHours(1));
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0, bind => bind.UseHttps(cert)));
        await using var host = builder.Build();
        var secret = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        var reads = 0;
        host.Use(
            async (context, next) =>
            {
                if (context.Request.Headers.Authorization != $"Bearer {secret}")
                {
                    context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                    return;
                }
                await next();
            }
        );
        host.MapGet("/v1/index.json", () => Results.Redirect("resources/index.json"));
        host.MapGet(
            "/v1/resources/index.json",
            () =>
                Results.Json(
                    new
                    {
                        version = "1.0.0",
                        resources = new[]
                        {
                            new Dictionary<string, string>
                            {
                                ["@type"] = "ExtensionCatalog/1.0.0",
                                ["@id"] = "catalog.json",
                            },
                        },
                    }
                )
        );
        host.MapGet(
            "/v1/resources/catalog.json",
            () =>
            {
                Interlocked.Increment(ref reads);
                return Results.Json(new { extensions = Array.Empty<MarketplaceEntry>() });
            }
        );
        host.MapGet("/other-origin", () => Results.Redirect("https://127.0.0.1:1/catalog.json"));
        await host.StartAsync(ct);
        var services = new ServiceCollection();
        services.AddSingleton(TimeProvider.System);
        services.AddExtensionMarketplace(standalone: true);
        services
            .AddHttpClient("ExtensionMarketplace")
            .ConfigurePrimaryHttpMessageHandler(
                (handler, _) =>
                {
                    var transport = Assert.IsType<SocketsHttpHandler>(handler);
                    transport.SslOptions.RemoteCertificateValidationCallback = (_, certificate, _, errors) =>
                        (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) == 0 && cert.Equals(certificate);
                }
            );
        await using var provider = services.BuildServiceProvider();
        var feed = provider.GetRequiredService<IMarketplaceFeed>();
        var origin = new Uri(host.Urls.Single());
        var source = new MarketplaceSource(new Uri(origin, "v1/index.json"), 1, secret);
        Assert.Empty(await feed.CatalogAsync(source, ct));
        Assert.Empty(await feed.CatalogAsync(source, ct));
        Assert.Equal(1, reads);
        var denied = await Assert.ThrowsAsync<AgwException>(() =>
            feed.CatalogAsync(source with { Revision = 2, Token = null }, ct)
        );
        Assert.Contains("401", denied.Message);
        Assert.DoesNotContain(secret, denied.Message);
        await Assert.ThrowsAsync<AgwException>(() =>
            feed.CatalogAsync(source with { Index = new Uri(origin, "other-origin") }, ct)
        );
        Assert.DoesNotContain(secret, source.ToString());
    }
}
