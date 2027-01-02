using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

internal static class TransferEncryption
{
    private const int Iterations = 600_000;

    internal static void Encrypt(JsonObject document, Dictionary<string, string> secrets, string password)
    {
        var salt = RandomNumberGenerator.GetBytes(16);
        var nonce = RandomNumberGenerator.GetBytes(12);
        var tag = new byte[16];
        var plain = JsonSerializer.SerializeToUtf8Bytes(secrets);
        var cipher = new byte[plain.Length];
        try
        {
            using var aes = Create(password, salt);
            aes.Encrypt(nonce, plain, cipher, tag, PublicData(document));
            document["encryptedSecrets"] = new JsonObject
            {
                ["kdf"] = "PBKDF2-HMAC-SHA256",
                ["iterations"] = Iterations,
                ["algorithm"] = "AES-256-GCM",
                ["salt"] = Convert.ToBase64String(salt),
                ["nonce"] = Convert.ToBase64String(nonce),
                ["ciphertext"] = Convert.ToBase64String(cipher),
                ["tag"] = Convert.ToBase64String(tag),
            };
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plain);
        }
    }

    internal static Dictionary<string, string> Decrypt(JsonObject document, string password)
    {
        var box = document["encryptedSecrets"] as JsonObject;
        if (
            box is not { Count: 7 }
            || box["kdf"]?.ToString() != "PBKDF2-HMAC-SHA256"
            || box["algorithm"]?.ToString() != "AES-256-GCM"
            || box["iterations"]?.ToString() != Iterations.ToString(System.Globalization.CultureInfo.InvariantCulture)
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Unsupported credential encryption settings.");
        try
        {
            byte[] Bytes(string name) => Convert.FromBase64String(box[name]?.ToString() ?? "");
            var salt = Bytes("salt");
            var nonce = Bytes("nonce");
            var tag = Bytes("tag");
            if (salt.Length != 16 || nonce.Length != 12 || tag.Length != 16)
                throw new AgwException(ErrorCodes.InvalidParam, "Invalid credential encryption settings.");
            var cipher = Bytes("ciphertext");
            var plain = new byte[cipher.Length];
            try
            {
                using var aes = Create(password, salt);
                aes.Decrypt(nonce, cipher, tag, plain, PublicData(document));
                return JsonSerializer.Deserialize<Dictionary<string, string>>(plain)
                    ?? throw new AgwException(ErrorCodes.InvalidParam, "Invalid credential data.");
            }
            finally
            {
                CryptographicOperations.ZeroMemory(plain);
            }
        }
        catch (Exception ex) when (ex is CryptographicException or FormatException or JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Incorrect password or modified configuration.");
        }
    }

    private static AesGcm Create(string password, byte[] salt)
    {
        Span<byte> key = stackalloc byte[32];
        try
        {
            Rfc2898DeriveBytes.Pbkdf2(password, salt, key, Iterations, HashAlgorithmName.SHA256);
            return new AesGcm(key, 16);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
        }
    }

    // 绑定可见配置，防止密钥被改送到其他地址。Authenticate the public settings, including credential destinations.
    private static byte[] PublicData(JsonObject document)
    {
        using var stream = new MemoryStream();
        using var writer = new Utf8JsonWriter(stream);
        Write(document);
        writer.Flush();
        return stream.ToArray();

        void Write(JsonNode? node)
        {
            switch (node)
            {
                case JsonObject obj:
                    writer.WriteStartObject();
                    foreach (var (name, value) in obj.OrderBy(pair => pair.Key, StringComparer.Ordinal))
                    {
                        if (obj == document && name == "encryptedSecrets")
                            continue;
                        writer.WritePropertyName(name);
                        Write(value);
                    }
                    writer.WriteEndObject();
                    break;
                case JsonArray array:
                    writer.WriteStartArray();
                    foreach (var item in array)
                        Write(item);
                    writer.WriteEndArray();
                    break;
                case null:
                    writer.WriteNullValue();
                    break;
                default:
                    node.WriteTo(writer);
                    break;
            }
        }
    }
}
