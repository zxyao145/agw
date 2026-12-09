using Agw.Shared.Contracts.Events;

namespace Agw.Shared.Tests.Events;

public sealed class EventTagCodecTests
{
    [Theory]
    [InlineData("created", true)]
    [InlineData("has,comma", false)]
    [InlineData("line\nbreak", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void IsValidTag_Tag_ReturnsExpectedResult(string? tag, bool expected)
    {
        Assert.Equal(expected, EventTagCodec.IsValidTag(tag));
    }

    [Fact]
    public void Encode_ValidTags_UsesCommaSeparatedValue()
    {
        Assert.Equal("created,order", EventTagCodec.Encode(["created", "order"]));
    }
}
