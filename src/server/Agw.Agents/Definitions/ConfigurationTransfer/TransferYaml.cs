using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Shared.Exceptions;
using YamlDotNet.Core;
using YamlDotNet.Core.Events;
using YamlDotNet.RepresentationModel;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

internal static class TransferYaml
{
    internal const int MaxBytes = 100 * 1024 * 1024;

    internal static async Task<JsonObject> ReadAsync(Stream file, CancellationToken cancellationToken)
    {
        try
        {
            using var reader = new StreamReader(
                file,
                new UTF8Encoding(false, true),
                detectEncodingFromByteOrderMarks: false,
                leaveOpen: true
            );
            var text = await reader.ReadToEndAsync(cancellationToken);
            var yaml = new YamlStream();
            yaml.Load(new LimitedParser(new StringReader(text.TrimStart('\uFEFF'))));
            if (yaml.Documents.Count != 1 || FromYaml(yaml.Documents[0].RootNode) is not JsonObject root)
                throw new AgwException(ErrorCodes.InvalidParam, "Expected one YAML configuration document.");
            return root;
        }
        catch (YamlException error)
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                $"Invalid YAML at line {error.Start.Line}, column {error.Start.Column}."
            );
        }
        catch (DecoderFallbackException)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "The configuration must be UTF-8.");
        }
    }

    internal static byte[] Write(JsonObject root)
    {
        using var writer = new StringWriter(CultureInfo.InvariantCulture) { NewLine = "\n" };
        new YamlStream(new YamlDocument(ToYaml(root))).Save(writer, false);
        var bytes = Encoding.UTF8.GetBytes(writer.ToString());
        if (bytes.Length > MaxBytes)
            throw new AgwException(ErrorCodes.InvalidParam, "The YAML file exceeds 100 MiB. Select fewer items.");
        return bytes;
    }

    private static YamlNode ToYaml(JsonNode? node) =>
        node switch
        {
            JsonObject obj => new YamlMappingNode(
                obj.Select(pair => new KeyValuePair<YamlNode, YamlNode>(
                    new YamlScalarNode(pair.Key),
                    ToYaml(pair.Value)
                ))
            ),
            JsonArray array => new YamlSequenceNode(array.Select(ToYaml)),
            null => new YamlScalarNode("null") { Style = ScalarStyle.Plain },
            _ when node.GetValueKind() == JsonValueKind.String => new YamlScalarNode(node.ToString())
            {
                Style = ScalarStyle.DoubleQuoted,
            },
            _ => new YamlScalarNode(node.ToJsonString()) { Style = ScalarStyle.Plain },
        };

    private static JsonNode? FromYaml(YamlNode node)
    {
        if (node is YamlMappingNode mapping)
        {
            var obj = new JsonObject();
            foreach (var pair in mapping)
            {
                if (
                    pair.Key is not YamlScalarNode { Value: { Length: > 0 } key }
                    || key is "<<" or "$secret" or "$version"
                    || obj.ContainsKey(key)
                )
                    throw new AgwException(
                        ErrorCodes.InvalidParam,
                        $"Invalid or duplicate YAML field at line {pair.Key.Start.Line}."
                    );
                obj.Add(key, FromYaml(pair.Value));
            }
            return obj;
        }
        if (node is YamlSequenceNode list)
            return new JsonArray(list.Children.Select(FromYaml).ToArray());
        var scalar = (YamlScalarNode)node;
        var value = scalar.Value ?? "";
        if (scalar.Style != ScalarStyle.Plain)
            return value;
        if (value is "" or "~" or "null" or "Null" or "NULL")
            return null;
        if (bool.TryParse(value, out var flag))
            return flag;
        if (
            decimal.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out _)
            && (char.IsAsciiDigit(value[0]) || value[0] == '-')
        )
            return JsonNode.Parse(value);
        return value;
    }

    // 在构造节点前限制嵌套和别名。Limit nesting and aliases before constructing the YAML tree.
    private sealed class LimitedParser(TextReader reader) : IParser
    {
        private readonly Parser _parser = new(reader);
        private int _depth;
        public ParsingEvent? Current => _parser.Current;

        public bool MoveNext()
        {
            if (!_parser.MoveNext())
                return false;
            if (Current is AnchorAlias or NodeEvent { Anchor.IsEmpty: false } or NodeEvent { Tag.IsEmpty: false })
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "YAML aliases, anchors and explicit tags are not supported."
                );
            if (Current is MappingStart or SequenceStart && ++_depth > 64)
                throw new AgwException(ErrorCodes.InvalidParam, "The YAML file exceeds the nesting limit.");
            if (Current is MappingEnd or SequenceEnd)
                _depth--;
            return true;
        }
    }
}
