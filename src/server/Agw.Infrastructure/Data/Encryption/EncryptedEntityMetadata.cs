using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text.Json;
using Agw.Shared.Data.Encryption;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace Agw.Infrastructure.Data.Encryption;

internal static class EncryptedEntityMetadata
{
    private static readonly ConditionalWeakTable<IEntityType, IProperty[]> EncryptedPropertiesByEntityType = new();

    public static void Validate(ModelBuilder modelBuilder)
    {
        foreach (var entityType in modelBuilder.Model.GetEntityTypes())
        {
            var encryptedProperties = GetEncryptedProperties(entityType).ToList();
            if (encryptedProperties.Count == 0)
            {
                continue;
            }

            var primaryKey = entityType.FindPrimaryKey();
            if (!HasEncryptionKey(primaryKey))
            {
                throw new AgwException(
                    ErrorCodes.EncryptedModelInvalid,
                    $"Entity '{entityType.DisplayName()}' must have a supported primary key to use {nameof(EncryptedAttribute)}."
                );
            }

            if (string.IsNullOrWhiteSpace(entityType.GetTableName()))
            {
                throw new AgwException(
                    ErrorCodes.EncryptedModelInvalid,
                    $"Entity '{entityType.DisplayName()}' must map to a table to use {nameof(EncryptedAttribute)}."
                );
            }

            foreach (var property in encryptedProperties)
            {
                if (property.ClrType != typeof(string) && property.ClrType != typeof(Dictionary<string, string>))
                {
                    throw new AgwException(
                        ErrorCodes.EncryptedModelInvalid,
                        $"Encrypted property '{entityType.DisplayName()}.{property.Name}' has unsupported type '{property.ClrType.Name}'."
                    );
                }

                if (property.GetContainingKeys().Any() || property.GetContainingIndexes().Any())
                {
                    throw new AgwException(
                        ErrorCodes.EncryptedModelInvalid,
                        $"Encrypted property '{entityType.DisplayName()}.{property.Name}' cannot participate in a key or index."
                    );
                }
            }
        }
    }

    /// <summary>
    /// 实体类型的加密属性；每个模型中的实体类型只通过反射查找一次。
    /// The encrypted properties of an entity type; each entity type of a model is inspected by reflection once.
    /// </summary>
    public static IReadOnlyList<IProperty> GetEncryptedProperties(IEntityType entityType) =>
        EncryptedPropertiesByEntityType.GetValue(
            entityType,
            static type =>
                type.GetProperties()
                    .Where(property => property.PropertyInfo?.GetCustomAttribute<EncryptedAttribute>() != null)
                    .ToArray()
        );

    private static IEnumerable<IMutableProperty> GetEncryptedProperties(IMutableEntityType entityType) =>
        entityType
            .GetProperties()
            .Where(property => property.PropertyInfo?.GetCustomAttribute<EncryptedAttribute>() != null);

    public static (string TableName, Guid EntityId) GetIdentity(IEntityType entityType, object entity)
    {
        var tableName = entityType.GetTableName();
        var primaryKey = entityType.FindPrimaryKey();
        if (string.IsNullOrWhiteSpace(tableName) || !HasEncryptionKey(primaryKey))
        {
            throw new AgwException(
                ErrorCodes.EncryptedModelInvalid,
                $"Entity '{entityType.DisplayName()}' does not have valid encryption identity metadata."
            );
        }

        var key = primaryKey!.Properties;
        var entityId =
            key.Count == 1
                ? (Guid)(key[0].PropertyInfo!.GetValue(entity) ?? Guid.Empty)
                : GetCompositeIdentity(key, entity);
        if (entityId == Guid.Empty)
        {
            throw new AgwException(
                ErrorCodes.EncryptedModelInvalid,
                $"Entity '{entityType.DisplayName()}' must have a non-empty Guid primary key before encrypted data is processed."
            );
        }

        return (tableName, entityId);
    }

    private static bool HasEncryptionKey(IReadOnlyKey? key) =>
        key?.Properties is { Count: > 0 } properties
        && (
            properties.Count == 1
                ? properties[0].PropertyInfo != null && properties[0].ClrType == typeof(Guid)
                : properties.All(property =>
                    property.PropertyInfo != null
                    && (
                        property.ClrType == typeof(Guid)
                        || property.ClrType == typeof(string)
                        || property.ClrType == typeof(int)
                    )
                )
        );

    private static Guid GetCompositeIdentity(IReadOnlyList<IProperty> key, object entity)
    {
        var values = key.Select(property => property.PropertyInfo!.GetValue(entity)).ToArray();
        if (values.Any(value => value is null || value is Guid guid && guid == Guid.Empty))
            throw new AgwException(
                ErrorCodes.EncryptedModelInvalid,
                "An encrypted entity requires a complete primary key."
            );
        return new Guid(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(values)).AsSpan(0, 16));
    }
}
