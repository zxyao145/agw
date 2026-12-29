using System.Text.Json;
using Agw.Agents.Execution.Agents.History;
using Agw.Projects.Contracts.History;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

public sealed class AgentMessageProjectionTests
{
    [Fact]
    public void MapComplete_ModelResponse_PreservesIndependentHeaderAndFilteredContents()
    {
        var source = new ChatMessage(ChatRole.Assistant, [new TextContent("answer"), new TextContent(" ")])
        {
            MessageId = "response",
            AuthorName = "model",
            CreatedAt = DateTimeOffset.UnixEpoch,
            AdditionalProperties = new() { ["details"] = new[] { 42 } },
            RawRepresentation = new object(),
        };

        var mapped = Assert.Single(new ModelMessageAdapter().MapComplete([source]));

        Assert.Equal(source.MessageId, mapped.MessageId);
        Assert.Equal(source.AuthorName, mapped.AuthorName);
        Assert.Equal(source.CreatedAt, mapped.CreatedAt);
        Assert.Null(mapped.RawRepresentation);
        Assert.Equal(42, Assert.IsType<JsonElement>(mapped.AdditionalProperties!["details"])[0].GetInt32());
        Assert.NotSame(source.AdditionalProperties, mapped.AdditionalProperties);
        Assert.Equal("answer", Assert.IsType<TextContent>(Assert.Single(mapped.Contents)).Text);
        Assert.NotSame(source.Contents[0], mapped.Contents[0]);
        Assert.Equal(2, source.Contents.Count);
    }

    [Fact]
    public void MapComplete_InterleavedCodexFragments_PreservesTypesAnnotationsAndLatestProperties()
    {
        var first = new TextContent("a")
        {
            AdditionalProperties = new() { ["blockId"] = "shared", ["version"] = 1 },
            Annotations = [new CitationAnnotation { Title = "first" }],
        };
        var last = new TextContent("b")
        {
            AdditionalProperties = new() { ["blockId"] = "shared", ["version"] = 2 },
            Annotations = [new CitationAnnotation { Title = "last" }],
        };
        var reasoning = new TextReasoningContent("reason") { AdditionalProperties = new() { ["blockId"] = "shared" } };
        var signed = new TextReasoningContent("signed")
        {
            AdditionalProperties = new() { ["blockId"] = "shared" },
            ProtectedData = "signature",
        };
        var source = new ChatMessage(ChatRole.Assistant, [first, reasoning, signed, last, reasoning, last]);

        var mapped = Assert.Single(new CodexMessageAdapter().MapComplete([source]));

        Assert.Equal(3, mapped.Contents.Count);
        var text = Assert.IsType<TextContent>(mapped.Contents[0]);
        Assert.Equal("abb", text.Text);
        Assert.Equal(2, text.AdditionalProperties!["version"]);
        Assert.Equal(
            ["first", "last", "last"],
            text.Annotations!.Cast<CitationAnnotation>().Select(item => item.Title)
        );
        Assert.Equal("reasonreason", Assert.IsType<TextReasoningContent>(mapped.Contents[1]).Text);
        Assert.Equal("signature", Assert.IsType<TextReasoningContent>(mapped.Contents[2]).ProtectedData);
        Assert.Equal("a", first.Text);
        Assert.Single(first.Annotations);
    }

    [Fact]
    public void MapComplete_CodexItemsAcrossThreadsAndSources_PreservesGroupBoundaries()
    {
        var first = new TextContent("a")
        {
            AdditionalProperties = new() { ["threadId"] = "one", ["itemId"] = "x" },
        };
        var second = new TextContent("b")
        {
            AdditionalProperties = new() { ["threadId"] = "two", ["itemId"] = "x" },
        };
        var source = new ChatMessage(ChatRole.Assistant, [first, second, first, new TextContent("c")]);
        var next = new ChatMessage(ChatRole.Assistant, "d");

        var messages = new CodexMessageAdapter().MapComplete([source, next]);

        Assert.Equal(["aa", "b", "c", "d"], messages.Select(message => message.Text));
        Assert.NotEqual(messages[0].MessageId, messages[1].MessageId);
    }

    [Fact]
    public void Put_CompleteMessageAfterDeltas_PreservesSnapshotsAndMatchesResultByText()
    {
        var projection = CreateProjection();
        projection.Append(Message("original"));
        var previous = Assert.Single(projection.CapturePending());
        var replacement = Message("final");
        replacement.Contents.Add(new TextContent(" answer"));
        var body = projection.Put(replacement);
        var result = Message("final answer", messageId: "result");
        result.AdditionalProperties = new() { ["type"] = "result" };

        var delivered = projection.Put(result);
        projection.Complete();

        Assert.Equal("original", previous.Message.Text);
        Assert.Equal(previous.Message.MessageId, body.MessageId);
        Assert.Equal(body.MessageId, delivered.AdditionalProperties!["resultSourceMessageId"]);
        Assert.Equal("final answer", projection.CapturePending().Single(item => !item.IsResult).Message.Text);
    }

    [Fact]
    public void Append_UserMessagePutInEarlierStep_ReusesExistingRow()
    {
        var projection = CreateProjection();
        var id = Guid.CreateVersion7().ToString("N");
        var put = projection.Put(new ChatMessage(ChatRole.User, "continue") { MessageId = id }, stepIndex: 4);

        var appended = projection.Append(new ChatMessage(ChatRole.User, "continue") { MessageId = id }, stepIndex: 5);

        Assert.Equal(put.MessageId, Assert.Single(projection.ReadMessages()).MessageId);
        Assert.Equal(put.MessageId, appended.MessageId);
    }

    [Fact]
    public void Append_AssistantMessageWithSameSourceInLaterStep_CreatesNewRow()
    {
        var projection = CreateProjection();
        projection.Put(new ChatMessage(ChatRole.Assistant, "a") { MessageId = "chatcmpl-1" }, stepIndex: 1);

        projection.Append(new ChatMessage(ChatRole.Assistant, "b") { MessageId = "chatcmpl-1" }, stepIndex: 2);

        Assert.Equal(2, projection.ReadMessages().Count);
    }

    [Fact]
    public void CloneContent_TextAndReasoning_CopySerializableStateIntoIndependentCollections()
    {
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var citation = new CitationAnnotation { Title = "source" };
        AIContent[] originals =
        [
            new TextContent("answer")
            {
                Annotations = [citation],
                AdditionalProperties = new AdditionalPropertiesDictionary { ["blockId"] = "block:1" },
                RawRepresentation = new object(),
            },
            new TextReasoningContent("thinking")
            {
                ProtectedData = "signature",
                AdditionalProperties = new AdditionalPropertiesDictionary { ["blockId"] = "block:0" },
                RawRepresentation = new object(),
            },
        ];

        foreach (var original in originals)
        {
            var copy = AgentMessageProjection.CloneContent(original);
            copy.AdditionalProperties!["blockId"] = "changed";

            Assert.Equal(original.GetType(), copy.GetType());
            Assert.Null(copy.RawRepresentation);
            Assert.NotEqual("changed", original.AdditionalProperties!["blockId"]);
            copy.AdditionalProperties["blockId"] = original.AdditionalProperties["blockId"];
            Assert.Equal(JsonSerializer.Serialize(original, options), JsonSerializer.Serialize(copy, options));
        }
        var textCopy = AgentMessageProjection.CloneContent(originals[0]);
        Assert.NotSame(originals[0].Annotations, textCopy.Annotations);
        Assert.Same(citation, Assert.Single(textCopy.Annotations!));
    }

    [Fact]
    public void ModelDeltas_OmittedRoleAndAuthor_KeepMessageAndBlockBoundaries()
    {
        var projection = CreateProjection();
        var adapter = new ModelMessageAdapter();
        var updates = new[]
        {
            new AgentResponseUpdate(ChatRole.Assistant, [new TextReasoningContent("reason")])
            {
                MessageId = "answer",
                AuthorName = "model",
            },
            new AgentResponseUpdate { MessageId = "answer", Contents = [new TextContent("a")] },
            new AgentResponseUpdate { MessageId = "answer", Contents = [new FunctionCallContent("call", "lookup")] },
            new AgentResponseUpdate { MessageId = "answer", Contents = [new TextContent("b")] },
        };
        foreach (var update in updates)
            projection.Append(adapter.Map(update)!);

        var message = Assert.Single(projection.ReadMessages());
        Assert.Equal("model", message.AuthorName);
        Assert.Collection(
            message.Contents,
            content => Assert.IsType<TextReasoningContent>(content),
            content => Assert.Equal("a", Assert.IsType<TextContent>(content).Text),
            content => Assert.IsType<FunctionCallContent>(content),
            content => Assert.Equal("b", Assert.IsType<TextContent>(content).Text)
        );
    }

    [Theory]
    [InlineData(1)]
    [InlineData(3)]
    [InlineData(87)]
    public void Append_PartitionAndAcknowledgementBoundaries_PreserveOneMessage(int batchSize)
    {
        var projection = CreateProjection();
        const string expected = "The user wants to fix `pnpm test`.\nKeep every space.";
        string? id = null;
        var index = 0;
        foreach (var character in expected)
        {
            var delta = projection.Append(Message(character.ToString()));
            id ??= delta.MessageId;
            Assert.Equal(id, delta.MessageId);
            Assert.Equal(character.ToString(), delta.Text);
            if (++index % batchSize == 0)
                projection.Acknowledge(projection.CapturePending());
        }

        var final = Assert.Single(projection.ReadMessages());
        Assert.Equal(expected, final.Text);
        Assert.Equal(id, final.MessageId);
        Assert.True(ConversationHistoryMetadata.IsModelHistoryExcluded(final));
        projection.Complete();
        final = Assert.Single(projection.ReadMessages());
        Assert.False(ConversationHistoryMetadata.IsModelHistoryExcluded(final));
    }

    [Fact]
    public void GetPendingMessageIds_RepeatedDeltasAndPartialAcknowledgement_PreservesPendingOrder()
    {
        var projection = CreateProjection();
        var first = Guid.Parse(projection.Append(Message("a")).MessageId!);
        var initial = projection.GetPendingMessageIds();
        projection.Append(Message("b"));
        Assert.Same(initial, projection.GetPendingMessageIds());
        var second = Guid.Parse(projection.Append(Message("c", messageId: "other")).MessageId!);
        Assert.Equal([first], initial);
        Assert.Equal([first, second], projection.GetPendingMessageIds());

        var captured = projection.CapturePending();
        projection.Append(Message("d", messageId: "other"));
        projection.Acknowledge(captured);
        Assert.Equal([second], projection.GetPendingMessageIds());
        projection.Append(Message("e"));
        Assert.Equal([first, second], projection.GetPendingMessageIds());
        projection.Acknowledge(projection.CapturePending());
        Assert.Empty(projection.GetPendingMessageIds());
        projection.Complete();
        Assert.Equal([first, second], projection.GetPendingMessageIds());
    }

    [Fact]
    public void Acknowledge_EarlierCapture_DoesNotClearNewerChange()
    {
        var projection = CreateProjection();
        projection.Append(Message("a"));
        var first = projection.CapturePending();
        projection.Append(Message("b"));

        projection.Acknowledge(first);

        Assert.Equal("ab", Deserialize(Assert.Single(projection.CapturePending())).Text);
        Assert.Equal("a", Deserialize(Assert.Single(first)).Text);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void CodexDeltas_RepeatedTextAndWhitespace_AppendEveryContent(bool thinking)
    {
        var adapter = new CodexMessageAdapter();
        var projection = CreateProjection();
        var parts = new[] { "a", "a", " ", "b" };
        foreach (var part in parts)
            projection.Append(
                adapter.Map(
                    new AgentResponseUpdate(
                        ChatRole.Assistant,
                        [thinking ? new TextReasoningContent(part) : new TextContent(part)]
                    )
                    {
                        MessageId = "item_0",
                        AuthorName = "codex",
                        AdditionalProperties = new() { ["type"] = "item.updated" },
                    }
                )!
            );

        var content = Assert.Single(Assert.Single(projection.ReadMessages()).Contents);
        Assert.Equal(
            "aa b",
            thinking ? Assert.IsType<TextReasoningContent>(content).Text : Assert.IsType<TextContent>(content).Text
        );
    }

    [Fact]
    public void CodexItems_DistinctMessages_PreserveEachMessage()
    {
        var adapter = new CodexMessageAdapter();
        var projection = CreateProjection();
        foreach (var id in new[] { "item_0", "item_1" })
            projection.Append(
                adapter.Map(
                    new AgentResponseUpdate(ChatRole.Assistant, "same text")
                    {
                        MessageId = id,
                        AuthorName = "codex",
                        AdditionalProperties = new() { ["type"] = "item.completed" },
                    }
                )!
            );

        var snapshots = projection.CapturePending();
        Assert.Equal(2, snapshots.Count);
        Assert.NotEqual(snapshots[0].MessageId, snapshots[1].MessageId);
        Assert.All(snapshots, snapshot => Assert.Equal("same text", Deserialize(snapshot).Text));
    }

    [Fact]
    public void Append_InterleavedMessagesAndBlocks_PreservesIdentityAndOrder()
    {
        var projection = CreateProjection();
        projection.Append(Message("a"));
        projection.Append(Message("second", messageId: "other"));
        projection.Append(Message("other block", blockId: "other"));
        projection.Append(Message("b"));

        var messages = projection.ReadMessages();
        Assert.Equal(2, messages.Count);
        Assert.Equal(["ab", "other block"], messages[0].Contents.OfType<TextContent>().Select(content => content.Text));
        Assert.Equal("second", messages[1].Text);
    }

    [Fact]
    public void Append_ToolAndMediaContents_PreservesEachOccurrence()
    {
        var projection = CreateProjection();
        var message = new ChatMessage(
            ChatRole.Assistant,
            [new FunctionCallContent("call", "lookup"), new DataContent(new byte[] { 1, 2, 3 }, "image/png")]
        )
        {
            MessageId = "message",
        };
        projection.Append(message);
        projection.Append(message);

        var contents = Assert.Single(projection.ReadMessages()).Contents;
        Assert.Equal(2, contents.OfType<FunctionCallContent>().Count());
        Assert.All(contents.OfType<DataContent>(), media => Assert.Equal(new byte[] { 1, 2, 3 }, media.Data.ToArray()));
        Assert.Equal(2, contents.OfType<DataContent>().Count());
    }

    [Fact]
    public void Append_ResultWithSharedSourceId_KeepsSeparateIdentityAndSourceReference()
    {
        var projection = CreateProjection();
        var body = projection.Append(Message("answer"));
        var result = Message("answer");
        result.AdditionalProperties = new() { ["type"] = "result", ["resultSourceMessageId"] = "message" };

        var delivered = projection.Append(result);

        Assert.NotEqual(body.MessageId, delivered.MessageId);
        Assert.Equal(body.MessageId, delivered.AdditionalProperties!["resultSourceMessageId"]);
        Assert.Equal(2, projection.ReadMessages().Count);
    }

    [Fact]
    public void CapturePending_DurableStream_KeepsDraftOutOfPeriodicHistoryUntilComplete()
    {
        var projection = CreateProjection(deferStreamingText: true);
        var committed = projection.Put(Message("done", messageId: "previous"), stepIndex: 1);
        var live = projection.Append(Message("partial"), stepIndex: 2);
        var flush = projection.CapturePending();
        Assert.Equal(committed.MessageId, Assert.Single(flush).Message.MessageId);
        projection.Acknowledge(flush);
        Assert.Empty(projection.CapturePending());
        Assert.Equal("partial", live.Text);
        projection.Append(Message(" answer"), stepIndex: 2);
        projection.Complete();
        var saved = Assert.Single(projection.CapturePending(), row => row.Message.MessageId == live.MessageId);
        Assert.Equal("partial answer", saved.Message.Text);
    }

    [Fact]
    public void CapturePending_DurableStream_KeepsInputAndCalibratedMessagesVisible()
    {
        var projection = CreateProjection(deferStreamingText: true);
        var input = projection.Put(new ChatMessage(ChatRole.User, "prompt") { MessageId = "user" }, stepIndex: 0);
        var first = projection.Append(Message("par"), stepIndex: 1);
        Assert.Equal(input.MessageId, Assert.Single(projection.CapturePending()).Message.MessageId);
        projection.Acknowledge(projection.CapturePending());
        projection.Put(Message("partial"), stepIndex: 1);
        var calibrated = Assert.Single(projection.CapturePending());
        Assert.Equal(first.MessageId, calibrated.Message.MessageId);
        Assert.Equal("partial", calibrated.Message.Text);
    }

    internal static AgentMessageProjection CreateProjection(bool deferStreamingText = false) =>
        new(
            new ConversationMessageWriteScope
            {
                ProjectId = Guid.NewGuid(),
                ContextId = "test",
                Generation = 0,
                ProducerId = Guid.NewGuid(),
            },
            TimeProvider.System,
            deferStreamingText
        );

    private static ChatMessage Message(string text, string blockId = "text", string messageId = "message") =>
        new(ChatRole.Assistant, [new TextContent(text) { AdditionalProperties = new() { ["blockId"] = blockId } }])
        {
            MessageId = messageId,
        };

    private static ChatMessage Deserialize(ConversationMessageSnapshot snapshot)
    {
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        return JsonSerializer.Deserialize<ChatMessage>(JsonSerializer.Serialize(snapshot.Message, options), options)!;
    }
}
