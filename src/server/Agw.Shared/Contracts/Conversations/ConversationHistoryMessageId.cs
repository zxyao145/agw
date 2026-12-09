using System.Security.Cryptography;
using Agw.Shared.Utils;

namespace Agw.Shared.Contracts.Conversations;

public static class ConversationHistoryMessageId
{
    public static Guid ForNodeInput(string historyScope, Guid inputMessageId) =>
        FromStableKey($"{historyScope}:{inputMessageId:N}");

    /// <summary>
    /// 沿用已保存的会话消息 ID 格式。
    /// Derives a row ID using the format of existing conversation message IDs.
    /// </summary>
    public static Guid FromStableKey(string key)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        Sha256Util.HashUtf8(key, hash);
        hash[7] = (byte)((hash[7] & 0x0F) | 0x50);
        hash[8] = (byte)((hash[8] & 0x3F) | 0x80);
        return new Guid(hash[..16], bigEndian: true);
    }
}
