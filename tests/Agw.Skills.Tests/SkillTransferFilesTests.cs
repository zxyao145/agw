using System.Text;
using System.Text.Json.Nodes;
using Agw.Shared.Exceptions;
using Agw.Skills.Application.ConfigurationTransfer;

namespace Agw.Skills.Tests;

public class SkillTransferFilesTests
{
    [Theory]
    [InlineData("../escape")]
    [InlineData("/absolute")]
    [InlineData("C:/absolute")]
    [InlineData("dir\\file")]
    [InlineData("dir/../file")]
    [InlineData("dir//file")]
    [InlineData("dir/NUL.txt")]
    [InlineData("dir/file.")]
    public void ValidatePaths_InvalidPath_Rejects(string path)
    {
        Assert.Throws<AgwException>(() => SkillTransferFiles.ValidatePaths(["SKILL.md", path]));
    }

    [Theory]
    [InlineData("a/file", "A/file")]
    [InlineData("a", "a/file")]
    [InlineData("a/file", "a/file")]
    [InlineData("é/file", "e\u0301/file")]
    public void ValidatePaths_ConflictingPaths_Rejects(string first, string second)
    {
        Assert.Throws<AgwException>(() => SkillTransferFiles.ValidatePaths(["SKILL.md", first, second]));
    }

    [Fact]
    public void Decode_TextAndBinary_PreservesBytesAndUpdatesName()
    {
        const string markdown = "---\r\nname: original\r\ndescription: Description\r\n---\r\nInstructions\r\n";
        const string text = "one\r\ntwo\r\n";
        byte[] binary = [0, 255, 128, 42];
        var data = new JsonObject
        {
            ["name"] = "renamed",
            ["files"] = new JsonArray(
                new JsonObject { ["path"] = "SKILL.md", ["text"] = markdown },
                SkillTransferFiles.Encode("references/text.txt", Encoding.UTF8.GetBytes(text)),
                SkillTransferFiles.Encode("assets/data.bin", binary)
            ),
        };
        var count = 0;
        long size = 0;
        var files = SkillTransferFiles.Decode(data, ref count, ref size);
        Assert.Equal(3, count);
        Assert.Contains("name: renamed", Encoding.UTF8.GetString(files.Single(file => file.Path == "SKILL.md").Bytes));
        Assert.EndsWith(
            "Instructions\r\n",
            Encoding.UTF8.GetString(files.Single(file => file.Path == "SKILL.md").Bytes)
        );
        Assert.Equal(Encoding.UTF8.GetBytes(text), files.Single(file => file.Path == "references/text.txt").Bytes);
        Assert.Equal(binary, files.Single(file => file.Path == "assets/data.bin").Bytes);
        Assert.True(((JsonObject)((JsonArray)data["files"]!)[2]!).ContainsKey("base64"));
    }

    [Theory]
    [InlineData("not front matter")]
    [InlineData("---\nname: original\ndescription: [invalid\n---\nInstructions")]
    [InlineData("---\nname: original\ndescription: Description\n---\n")]
    [InlineData("---\nname: original\ndescription: Description\n---\nInstructions\0")]
    [InlineData("---\nname: &name original\ndescription: *name\n---\nInstructions")]
    public void Decode_InvalidMarkdown_Rejects(string markdown)
    {
        var data = new JsonObject
        {
            ["name"] = "original",
            ["files"] = new JsonArray(new JsonObject { ["path"] = "SKILL.md", ["text"] = markdown }),
        };
        var count = 0;
        long size = 0;
        Assert.Throws<AgwException>(() => SkillTransferFiles.Decode(data, ref count, ref size));
    }

    [Fact]
    public void Decode_ExceedsBatchSize_Rejects()
    {
        var data = new JsonObject
        {
            ["name"] = "original",
            ["files"] = new JsonArray(new JsonObject { ["path"] = "SKILL.md", ["text"] = "x" }),
        };
        var count = 0;
        var size = SkillTransferFiles.MaxBytes;
        Assert.Throws<AgwException>(() => SkillTransferFiles.Decode(data, ref count, ref size));
    }
}
