using System.Text.Json;
using Agw.Agents.Definitions.ConfigurationTransfer;
using Agw.Shared.Exceptions;
using Agw.Shared.Results;
using Agw.Shared.Utils;
using Bens.Results;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Agents.Definitions.Controllers;

public sealed class ConfigurationImportForm
{
    public required IFormFile File { get; init; }
    public string? Options { get; init; }
    public string? Password { get; init; }
    public string? SecretValues { get; init; }
}

[ApiController]
[Route("api/config-transfer")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class ConfigurationTransferController : ControllerBase
{
    private readonly ConfigurationTransferAppService _transfer;
    private readonly TimeProvider _clock;

    public ConfigurationTransferController(ConfigurationTransferAppService transfer, TimeProvider clock)
    {
        _transfer = transfer;
        _clock = clock;
    }

    [HttpPost("export-preview")]
    [ProducesApiResult(typeof(ConfigurationTransferPreview))]
    public async Task<IActionResult> PreviewExportAsync(
        [FromBody] ExportConfigurationRequest request,
        CancellationToken cancellationToken
    ) => ApiResult.Ok(await _transfer.PreviewExportAsync(request, cancellationToken));

    [HttpPost("export")]
    [ProducesResponseType(typeof(FileContentResult), StatusCodes.Status200OK, "application/yaml")]
    public async Task<IActionResult> ExportAsync(
        [FromBody] ExportConfigurationRequest request,
        CancellationToken cancellationToken
    ) =>
        File(
            await _transfer.ExportAsync(request, cancellationToken),
            "application/yaml",
            $"agw-config-{_clock.GetUtcNow():yyyyMMdd}.yaml"
        );

    [HttpPost("import-preview")]
    [Consumes("multipart/form-data")]
    [RequestSizeLimit(TransferYaml.MaxBytes + 1024 * 1024)]
    [ProducesApiResult(typeof(ConfigurationTransferPreview))]
    public Task<IActionResult> PreviewImportAsync(
        [FromForm] ConfigurationImportForm request,
        CancellationToken cancellationToken
    ) => ImportFileAsync(request, false, cancellationToken);

    [HttpPost("import")]
    [Consumes("multipart/form-data")]
    [RequestSizeLimit(TransferYaml.MaxBytes + 1024 * 1024)]
    [ProducesApiResult(typeof(ConfigurationImportResult))]
    public Task<IActionResult> ImportAsync(
        [FromForm] ConfigurationImportForm request,
        CancellationToken cancellationToken
    ) => ImportFileAsync(request, true, cancellationToken);

    private async Task<IActionResult> ImportFileAsync(
        ConfigurationImportForm request,
        bool apply,
        CancellationToken cancellationToken
    )
    {
        if (request.File is not { Length: > 0 and <= TransferYaml.MaxBytes })
            throw new AgwException(ErrorCodes.InvalidParam, "Select a non-empty YAML file up to 100 MiB.");
        await using var file = request.File.OpenReadStream();
        try
        {
            var options = JsonSerializer.Deserialize<ImportConfigurationOptions>(
                request.Options ?? "{}",
                WebJsonOptions.Default
            );
            var secrets = JsonSerializer.Deserialize<Dictionary<string, string>>(
                request.SecretValues ?? "{}",
                WebJsonOptions.Default
            );
            if (options is null || options.Decisions is null || options.Excluded is null || secrets is null)
                throw new AgwException(ErrorCodes.InvalidParam);
            var input = await TransferYaml.ReadAsync(file, cancellationToken);
            var plan = await _transfer.PreviewImportAsync(input, options, request.Password, secrets, cancellationToken);
            return apply
                ? ApiResult.Ok(await _transfer.ApplyAsync(plan, options.PreviewVersion, cancellationToken))
                : ApiResult.Ok(plan.Preview);
        }
        catch (JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid configuration data or import options.");
        }
    }
}
