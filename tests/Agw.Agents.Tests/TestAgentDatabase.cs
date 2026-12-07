using Agw.Infrastructure.Data;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace Agw.Agents.Tests;

internal sealed class TestAgentDatabase : IDisposable
{
    private readonly DbContextOptions<AgwDbContext> _options;

    public TestAgentDatabase()
    {
        // Production migrations do not create database foreign keys.
        var sqlite = new SqliteConnectionStringBuilder
        {
            DataSource = Guid.NewGuid().ToString("N"),
            Mode = SqliteOpenMode.Memory,
            Cache = SqliteCacheMode.Shared,
            ForeignKeys = false,
            Pooling = false,
        };
        _options = new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(sqlite.ConnectionString).Options;
        Context = CreateContext();
        // 保持连接打开，使各个作用域都能访问同一个内存数据库。
        // Keep this connection open so each scope can access the same in-memory database.
        Context.Database.OpenConnection();
        Context.Database.EnsureCreated();
    }

    public AgwDbContext Context { get; }

    public AgwDbContext CreateContext() => new(_options);

    public void Dispose() => Context.Dispose();
}
