#:project ../server/Agw.Extensions/Agw.Extensions.csproj
#:property PublishAot=false

using System.Security.Cryptography;
using System.Text.Json;
using Agw.Extensions;
using Agw.Extensions.Infrastructure.Packages;

var root = Path.GetFullPath(args[0]);
using var index = JsonDocument.Parse(await File.ReadAllBytesAsync(Path.Combine(root, "index.json")));
var options = new ExtensionOptions();
foreach (var item in index.RootElement.GetProperty("extensions").EnumerateArray())
{
    var slug = item.GetProperty("slug").GetString();
    var digest = item.GetProperty("sha256").GetString();
    var archive = await File.ReadAllBytesAsync(Path.Combine(root, $"{slug}-{digest}.zip"));
    if (
        archive.Length != item.GetProperty("size").GetInt32()
        || Convert.ToHexStringLower(SHA256.HashData(archive)) != digest
    )
    {
        Console.Error.WriteLine($"Invalid marketplace archive size or checksum for {slug}.");
        return 1;
    }

    var targets = item.GetProperty("targets").GetInt32();
    if ((targets & 1) == 0)
        continue;

    var package = await ExtensionPackageReader.ValidateAsync(archive, options);
    if (
        package.Manifest.Id != item.GetProperty("id").GetString()
        || package.Manifest.Version != item.GetProperty("version").GetString()
        || (int)package.Manifest.Targets != targets
        || package.Files.Values.Sum(file => file.LongLength) > options.MaximumPackageBytes
    )
    {
        Console.Error.WriteLine($"Invalid Server package metadata or extracted size for {slug}.");
        return 1;
    }
    Console.WriteLine($"Validated Server extension {slug} {package.Manifest.Version}.");
}
return 0;
