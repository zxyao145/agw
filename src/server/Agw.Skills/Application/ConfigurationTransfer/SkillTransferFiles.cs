using System.Text;
using System.Text.Json.Nodes;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using YamlDotNet.Core;
using YamlDotNet.Core.Events;
using YamlDotNet.RepresentationModel;

namespace Agw.Skills.Application.ConfigurationTransfer;

internal sealed record SkillTransferFile(string Path, byte[] Bytes);

internal static class SkillTransferFiles
{
    internal const int MaxFiles = 4096;
    internal const long MaxBytes = 100L * 1024 * 1024;
    private const int MaxFrontmatterLength = 64 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);

    public static IReadOnlyList<SkillTransferFile> Decode(JsonObject data, ref int count, ref long size)
    {
        if (data["files"] is not JsonArray files || files.Count == 0)
            throw Invalid("Local skills require files including SKILL.md.");

        var paths = new List<string>();
        var result = new List<SkillTransferFile>();
        foreach (var item in files)
        {
            if (item is not JsonObject file || !TryString(file["path"], out var path))
                throw Invalid("Each skill file requires a relative path.");
            if (file.ContainsKey("text") == file.ContainsKey("base64"))
                throw Invalid($"Skill file '{path}' requires exactly one of text and base64.");
            if (++count > MaxFiles)
                throw Invalid("The transfer exceeds the local skill file count limit.");

            byte[] bytes;
            try
            {
                if (file.ContainsKey("text"))
                {
                    if (!TryString(file["text"], out var text) || Utf8.GetByteCount(text) > MaxBytes - size)
                        throw Invalid($"Skill file '{path}' has invalid text or exceeds the size limit.");
                    bytes = Utf8.GetBytes(text);
                }
                else
                {
                    if (!TryString(file["base64"], out var base64) || base64.Length > ((MaxBytes - size + 2) / 3) * 4)
                        throw Invalid($"Skill file '{path}' has invalid base64 or exceeds the size limit.");
                    bytes = Convert.FromBase64String(base64);
                }
            }
            catch (Exception exception) when (exception is FormatException or EncoderFallbackException)
            {
                throw Invalid($"Skill file '{path}' has invalid content.");
            }

            size += bytes.Length;
            if (size > MaxBytes)
                throw Invalid("The transfer exceeds the local skill file size limit.");
            paths.Add(path);
            result.Add(new SkillTransferFile(path, bytes));
        }

        ValidatePaths(paths);
        var markdown = result.Single(file => file.Path == "SKILL.md");
        var name = data["name"]?.GetValue<string>().Trim() ?? throw Invalid("A local skill requires a name.");
        var updated = ValidateMarkdown(markdown.Bytes, name);
        size += updated.Length - markdown.Bytes.Length;
        if (size > MaxBytes)
            throw Invalid("The transfer exceeds the local skill file size limit.");
        result[result.IndexOf(markdown)] = markdown with { Bytes = updated };
        return result;
    }

    public static void ValidatePaths(IEnumerable<string> paths)
    {
        var entries = new Dictionary<string, (string Path, bool Directory)>(StringComparer.OrdinalIgnoreCase);
        var hasMarkdown = false;
        foreach (var path in paths)
        {
            if (string.IsNullOrWhiteSpace(path) || path.Length > 1024 || path.Contains('\\') || path.StartsWith('/'))
                throw Invalid("Skill file paths must be relative and use forward slashes.");
            var parts = path.Split('/');
            if (parts.Length > 64 || parts.Any(InvalidSegment))
                throw Invalid($"Skill file path '{path}' is invalid.");
            for (var index = 0; index < parts.Length; index++)
            {
                var prefix = string.Join('/', parts, 0, index + 1);
                var key = prefix.Normalize(NormalizationForm.FormC);
                var isDirectory = index < parts.Length - 1;
                if (entries.TryGetValue(key, out var existing))
                {
                    if (
                        !isDirectory
                        || !existing.Directory
                        || !string.Equals(existing.Path, prefix, StringComparison.Ordinal)
                    )
                        throw Invalid($"Skill file path '{path}' conflicts with another path.");
                }
                else
                {
                    entries.Add(key, (prefix, isDirectory));
                }
            }
            hasMarkdown |= path == "SKILL.md";
        }

        if (!hasMarkdown)
            throw Invalid("Local skills require a root SKILL.md file.");
    }

    public static JsonObject Encode(string path, byte[] bytes)
    {
        try
        {
            var text = Utf8.GetString(bytes);
            if (!text.Any(character => char.IsControl(character) && character is not ('\r' or '\n' or '\t')))
                return new JsonObject { ["path"] = path, ["text"] = text };
        }
        catch (DecoderFallbackException)
        {
            // 非 UTF-8 内容使用 Base64 保留原始字节。
            // Base64 preserves the original bytes of non-UTF-8 content.
        }
        return new JsonObject { ["path"] = path, ["base64"] = Convert.ToBase64String(bytes) };
    }

    private static byte[] ValidateMarkdown(byte[] bytes, string name)
    {
        string content;
        try
        {
            content = Utf8.GetString(bytes);
        }
        catch (DecoderFallbackException)
        {
            throw Invalid("SKILL.md must be valid UTF-8.");
        }

        if (content.Any(character => char.IsControl(character) && character is not ('\r' or '\n' or '\t')))
            throw Invalid("SKILL.md cannot contain control characters.");

        var start = content.StartsWith('\uFEFF') ? 1 : 0;
        var firstEnd = content.IndexOf('\n', start);
        if (firstEnd < 0 || content[start..firstEnd].TrimEnd('\r', ' ', '\t') != "---")
            throw Invalid("SKILL.md must start with YAML front matter.");
        var position = firstEnd + 1;
        var closing = -1;
        var afterClosing = -1;
        while (position < content.Length && position - firstEnd <= MaxFrontmatterLength)
        {
            var end = content.IndexOf('\n', position);
            if (end < 0)
                end = content.Length;
            if (content[position..end].TrimEnd('\r', ' ', '\t') == "---")
            {
                closing = position;
                afterClosing = end == content.Length ? end : end + 1;
                break;
            }
            position = end + 1;
        }

        if (closing < 0 || string.IsNullOrWhiteSpace(content[afterClosing..]))
            throw Invalid("SKILL.md requires complete front matter and instructions.");

        var yaml = content[(firstEnd + 1)..closing];
        try
        {
            var parser = new Parser(new StringReader(yaml));
            var depth = 0;
            while (parser.MoveNext())
            {
                if (parser.Current is AnchorAlias || parser.Current is NodeEvent node && !node.Tag.IsEmpty)
                    throw Invalid("SKILL.md front matter cannot contain aliases or tags.");
                if (parser.Current is MappingStart or SequenceStart && ++depth > 64)
                    throw Invalid("SKILL.md front matter exceeds the nesting limit.");
                if (parser.Current is MappingEnd or SequenceEnd)
                    depth--;
            }

            var stream = new YamlStream();
            stream.Load(new StringReader(yaml));
            if (stream.Documents.Count != 1 || stream.Documents[0].RootNode is not YamlMappingNode mapping)
                throw Invalid("SKILL.md requires a YAML mapping.");
            if (
                !mapping.Children.TryGetValue(new YamlScalarNode("name"), out var nameNode)
                || nameNode is not YamlScalarNode { Value: { } originalName }
                || !mapping.Children.TryGetValue(new YamlScalarNode("description"), out var descriptionNode)
                || descriptionNode is not YamlScalarNode { Value: { } description }
            )
                throw Invalid("SKILL.md requires name and description metadata.");
            _ = new AgentSkillFrontmatter(originalName, description);
            if (string.Equals(originalName, name, StringComparison.Ordinal))
                return bytes;

            mapping.Children[new YamlScalarNode("name")] = new YamlScalarNode(name);
            using var writer = new StringWriter();
            stream.Save(writer, assignAnchors: false);
            var rewritten = writer.ToString().Replace("\r\n", "\n", StringComparison.Ordinal);
            if (rewritten.StartsWith("---\n", StringComparison.Ordinal))
                rewritten = rewritten[4..];
            if (rewritten.EndsWith("...\n", StringComparison.Ordinal))
                rewritten = rewritten[..^4];
            return Utf8.GetBytes(content[..(firstEnd + 1)] + rewritten + content[closing..]);
        }
        catch (Exception exception) when (exception is YamlException or ArgumentException)
        {
            throw Invalid("SKILL.md front matter is invalid.");
        }
    }

    private static bool InvalidSegment(string segment)
    {
        if (
            segment is "" or "." or ".."
            || segment.Length > 255
            || segment.EndsWith('.')
            || segment.EndsWith(' ')
            || segment.Any(character => char.IsControl(character) || "<>:\"|?*".Contains(character))
        )
            return true;
        try
        {
            if (Utf8.GetByteCount(segment) > 255)
                return true;
        }
        catch (EncoderFallbackException)
        {
            return true;
        }
        var stem = segment.Split('.')[0];
        return stem.Equals("CON", StringComparison.OrdinalIgnoreCase)
            || stem.Equals("PRN", StringComparison.OrdinalIgnoreCase)
            || stem.Equals("AUX", StringComparison.OrdinalIgnoreCase)
            || stem.Equals("NUL", StringComparison.OrdinalIgnoreCase)
            || stem.Length == 4
                && (
                    stem.StartsWith("COM", StringComparison.OrdinalIgnoreCase)
                    || stem.StartsWith("LPT", StringComparison.OrdinalIgnoreCase)
                )
                && "123456789¹²³".Contains(stem[3]);
    }

    private static bool TryString(JsonNode? node, out string value)
    {
        value = string.Empty;
        return node is JsonValue json && json.TryGetValue(out value!);
    }

    private static AgwException Invalid(string message) => new(ErrorCodes.InvalidParam, message);
}
