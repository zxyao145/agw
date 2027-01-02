using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Skills;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Skills.Application.Content;
using Agw.Skills.Application.Persistence;
using Agw.Skills.Application.Remote;
using Agw.Skills.Contracts;
using Agw.Skills.Contracts.ConfigurationTransfer;
using Agw.Skills.Contracts.Registration;
using Agw.Skills.Contracts.Remote;
using Agw.Skills.Domain.Behaviors;
using Agw.Skills.Domain.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Agw.Skills.Application.ConfigurationTransfer;

public sealed class SkillTransferFacade : ISkillTransferFacade
{
    private readonly ISkillsDbContext _db;
    private readonly ICurrentUser _user;
    private readonly AgwDataPaths _paths;
    private readonly IApplicationLock _locks;
    private readonly IRemoteSkillRefreshLock _refreshLock;
    private readonly IRemoteSkillClient _remote;
    private readonly ISkillContentRetirement _retirement;
    private readonly SkillNameUniquenessDomainService _names;
    private readonly IServiceScopeFactory _scopes;
    private readonly TimeProvider _time;
    private readonly bool _rolling;
    private readonly IReadOnlyDictionary<Guid, IAgentSkillRegistration> _registrations;
    private readonly Dictionary<string, RemoteSkillDefinition> _remoteDefinitions = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, PreparedSkill> _prepared = [];
    private readonly List<Publication> _publications = [];
    private readonly Dictionary<Guid, string> _staged = [];
    private string? _stagingRoot;

    public SkillTransferFacade(
        ISkillsDbContext db,
        ICurrentUser user,
        AgwDataPaths paths,
        IApplicationLock locks,
        IRemoteSkillRefreshLock refreshLock,
        IRemoteSkillClient remote,
        ISkillContentRetirement retirement,
        SkillNameUniquenessDomainService names,
        IServiceScopeFactory scopes,
        TimeProvider time,
        IOptions<SkillOptions> options,
        IEnumerable<IAgentSkillRegistration> registrations
    )
    {
        _db = db;
        _user = user;
        _paths = paths;
        _locks = locks;
        _refreshLock = refreshLock;
        _remote = remote;
        _retirement = retirement;
        _names = names;
        _scopes = scopes;
        _time = time;
        _rolling = options.Value.RollingUpdate;
        _registrations = registrations.ToDictionary(registration => registration.Id);
    }

    public Task<IReadOnlyList<TransferEntry>> ReadAsync(bool includeFiles, CancellationToken cancellationToken) =>
        ReadCoreAsync(null, includeFiles, cancellationToken);

    public Task<IReadOnlyList<TransferEntry>> ReadSelectedAsync(
        IReadOnlySet<Guid> skillIds,
        CancellationToken cancellationToken
    ) => ReadCoreAsync(skillIds, true, cancellationToken);

    private async Task<IReadOnlyList<TransferEntry>> ReadCoreAsync(
        IReadOnlySet<Guid>? ids,
        bool includeFiles,
        CancellationToken cancellationToken
    )
    {
        var owner = _user.RequiredUserId;
        var query = _db
            .Skills.AsNoTracking()
            .Where(skill => skill.Kind == SkillKind.BuiltIn || skill.CreateBy == owner);
        if (ids != null)
            query = query.Where(skill => ids.Contains(skill.Id));
        var candidates = await query.OrderBy(skill => skill.Id).ToListAsync(cancellationToken);
        var entries = new List<TransferEntry>();
        var count = 0;
        long size = 0;
        foreach (var candidate in candidates)
        {
            if (!includeFiles)
            {
                if (CreateMetadata(candidate) is { } metadata)
                {
                    metadata["$version"] = HashMetadata(candidate, metadata);
                    entries.Add(new TransferEntry("Skill", candidate.Id, metadata));
                }
                continue;
            }

            await using var skillLock = await _locks.AcquireAsync(
                SkillMutationLock.GetResourceName(candidate.Id),
                cancellationToken
            );
            var skill = await _db
                .Skills.AsNoTracking()
                .SingleOrDefaultAsync(
                    item => item.Id == candidate.Id && (item.Kind == SkillKind.BuiltIn || item.CreateBy == owner),
                    cancellationToken
                );
            if (skill == null || CreateMetadata(skill) is not { } data)
                continue;

            if (data["kind"]?.GetValue<string>() == nameof(SkillKind.Local))
            {
                await using var ownerLock = await _locks.AcquireAsync(OwnerLockName(owner), cancellationToken);
                var directory = GetDirectory(skill);
                SkillDirectoryReplacement.Recover(directory, skill.Extra.ContentRevision);
                EnsureSafeDirectoryPath(directory, allowMissing: false);
                await using var contentLease = await _retirement.AcquireAsync(Location(directory), cancellationToken);
                var files = await ReadFilesAsync(directory, count, size, cancellationToken);
                count += files.Count;
                size += files.Sum(file => (long)file.Bytes.Length);
                var array = new JsonArray();
                foreach (var file in files)
                    array.Add(SkillTransferFiles.Encode(file.Path, file.Bytes));
                data["files"] = array;
                data["$version"] = HashFiles(skill, data, files);
            }
            else
            {
                data["$version"] = HashMetadata(skill, data);
            }
            entries.Add(new TransferEntry("Skill", skill.Id, data));
        }
        return entries;
    }

    public async Task ValidateAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        var count = 0;
        long size = 0;
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var write in writes)
        {
            cancellationToken.ThrowIfCancellationRequested();
            _prepared.Remove(write.Id);
            write.ContentVersion = null;
            if (
                write.Kind != "Skill"
                || !Enum.TryParse<SkillKind>(String(write.Data, "kind"), false, out var kind)
                || kind.ToString() != String(write.Data, "kind")
            )
                throw Invalid("Invalid skill kind.");

            if (kind == SkillKind.BuiltIn)
                throw new AgwException(ErrorCodes.BuiltInSkillImmutable);

            if (kind == SkillKind.Local)
            {
                EnsureFields(write.Data, "kind", "name", "description", "files");
                var skill = new Skill { Kind = kind };
                new SkillBehavior(skill).DefineLocal(String(write.Data, "name"), String(write.Data, "description"));
                if (!names.Add(skill.Name))
                    throw new AgwException(ErrorCodes.SkillAlreadyExists, "Multiple skills have the same name.");
                var files = SkillTransferFiles.Decode(write.Data, ref count, ref size);
                var version = HashFiles(skill, write.Data, files);
                write.ContentVersion = version;
                _prepared[write.Id] = new PreparedSkill(
                    kind,
                    skill.Name,
                    skill.Description,
                    null,
                    files,
                    null,
                    DataHash(write.Data),
                    version
                );
            }
            else if (kind == SkillKind.Remote)
            {
                EnsureFields(write.Data, "kind", "name", "description", "remoteUrl");
                var url = _remote.NormalizeUrl(String(write.Data, "remoteUrl"));
                if (new Uri(url).UserInfo.Length != 0)
                    throw Invalid("Remote skill URLs cannot contain credentials.");
                write.Data["remoteUrl"] = url;
                if (!write.ConfirmRemote)
                    continue;
                if (!_remoteDefinitions.TryGetValue(url, out var definition))
                {
                    definition = await _remote.FetchAsync(url, cancellationToken);
                    _remoteDefinitions.Add(url, definition);
                }
                var skill = new Skill { Kind = kind };
                new SkillBehavior(skill).DefineRemote(url, definition.Name, definition.Description);
                if (!names.Add(skill.Name))
                    throw new AgwException(ErrorCodes.SkillAlreadyExists, "Multiple skills have the same name.");
                write.Data["name"] = skill.Name;
                write.Data["description"] = skill.Description;
                var version = Convert.ToHexStringLower(
                    SHA256.HashData(Encoding.UTF8.GetBytes(RemoteSkillDefinitionSerializer.Serialize(definition)))
                );
                write.ContentVersion = version;
                _prepared[write.Id] = new PreparedSkill(
                    kind,
                    skill.Name,
                    skill.Description,
                    url,
                    [],
                    definition,
                    DataHash(write.Data),
                    version
                );
            }
            else
            {
                throw Invalid("Invalid skill kind.");
            }
        }
    }

    public async Task<ITransferLockScope> AcquireAsync(
        IReadOnlyList<TransferWrite> writes,
        CancellationToken cancellationToken
    )
    {
        if (_stagingRoot != null || _publications.Count != 0)
            throw Invalid("A skill transfer is already active.");
        var scope = new TransferLockScope(cancellationToken);
        try
        {
            foreach (var id in writes.Select(write => write.Id).Distinct().Order())
                scope.Add(await _locks.AcquireAsync(SkillMutationLock.GetResourceName(id), scope.Token));
            if (writes.Count != 0)
            {
                scope.Add(await _locks.AcquireAsync(OwnerLockName(_user.RequiredUserId), scope.Token));
                await RecoverInterruptedTransferAsync(scope.Token);
            }
            foreach (
                var id in writes
                    .Where(write => _prepared.GetValueOrDefault(write.Id)?.Kind == SkillKind.Remote)
                    .Select(write => write.Id)
                    .Distinct()
                    .Order()
            )
                scope.Add(await _refreshLock.AcquireAsync(id, scope.Token));

            if (writes.Any(write => _prepared.GetValueOrDefault(write.Id)?.Kind == SkillKind.Local))
            {
                _stagingRoot = StagingDirectory;
                Directory.CreateDirectory(_stagingRoot);
                foreach (var write in writes)
                {
                    var prepared = GetPrepared(write);
                    if (prepared.Kind != SkillKind.Local)
                        continue;
                    var directory = Path.Combine(_stagingRoot, write.Id.ToString("N"));
                    Directory.CreateDirectory(directory);
                    foreach (var file in prepared.Files)
                    {
                        var path = Path.Combine(directory, file.Path.Replace('/', Path.DirectorySeparatorChar));
                        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                        await File.WriteAllBytesAsync(path, file.Bytes, scope.Token);
                    }
                    _staged.Add(write.Id, directory);
                }
            }
            return scope;
        }
        catch
        {
            CleanupStaging();
            await scope.DisposeAsync();
            throw;
        }
    }

    public async Task ApplyAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        var owner = _user.RequiredUserId;
        foreach (var write in writes)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var prepared = GetPrepared(write);
            var existing = await _db.Skills.SingleOrDefaultAsync(
                skill => skill.Id == write.Id && (skill.Kind == SkillKind.BuiltIn || skill.CreateBy == owner),
                cancellationToken
            );
            if (write.Overwrite != (existing != null))
                throw new AgwException(ErrorCodes.FileChanged, "The target skill changed during import.");
            if (existing != null && (existing.Kind != prepared.Kind || _registrations.ContainsKey(existing.Id)))
                throw new AgwException(ErrorCodes.BuiltInSkillImmutable, "The target skill source cannot be changed.");

            var skill = existing ?? new Skill { Id = write.Id, Kind = prepared.Kind };
            var originalPath = existing?.Kind == SkillKind.Local ? GetDirectory(existing) : null;
            var originalPointer =
                existing == null ? null : new ContentPointer(existing.ContentPath, existing.Extra.ContentRevision);
            if (originalPath != null)
            {
                SkillDirectoryReplacement.Recover(originalPath, originalPointer!.Revision);
                EnsureSafeDirectoryPath(originalPath, allowMissing: false);
            }

            if (prepared.Kind == SkillKind.Local)
            {
                new SkillBehavior(skill).DefineLocal(prepared.Name, prepared.Description);
                await _names.EnsureNameAvailableAsync(skill, cancellationToken);
                var revision = Guid.CreateVersion7();
                var parent = _rolling ? $"{skill.Name}-{revision:N}" : SkillContentPaths.GetOwnerDirectoryName(owner);
                var directory = Path.Combine(_paths.SkillsDirectory, parent, skill.Name);
                EnsureSafeDirectoryPath(directory, allowMissing: true);
                var contentPath = Location(directory).ContentPath;
                var replacing = string.Equals(originalPath, directory, PathComparison);
                if (!replacing)
                {
                    if (await _db.Skills.AnyAsync(item => item.ContentPath == contentPath, cancellationToken))
                        throw new AgwException(ErrorCodes.SkillAlreadyExists, "The target skill directory is in use.");
                    SkillDirectoryReplacement.Recover(directory, null);
                    if (Path.Exists(directory) || File.Exists(directory + SkillContentPaths.RetiredMarkerSuffix))
                        throw new AgwException(ErrorCodes.SkillAlreadyExists, "The target skill directory is in use.");
                }
                // 中断后可根据目录标记和数据库版本恢复。Recover interrupted moves using the marker and stored revision.
                var marker = $"{revision:N}.{(_rolling ? "rolling" : "direct")}.{skill.Name}";
                using (File.Create(Path.Combine(_stagingRoot!, marker))) { }
                var backup = SkillDirectoryReplacement.Backup(directory, revision);
                _publications.Add(
                    new Publication(
                        write.Id,
                        directory,
                        backup,
                        originalPath,
                        originalPointer,
                        new ContentPointer(contentPath, revision)
                    )
                );
                Directory.Move(_staged[write.Id], directory);
                skill.ContentPath = contentPath;
                new SkillBehavior(skill).DefineLocalContent(null, revision);
            }
            else
            {
                new SkillBehavior(skill).DefineRemote(prepared.Url!, prepared.Name, prepared.Description);
                await _names.EnsureNameAvailableAsync(skill, cancellationToken);
                var cache = await _db.RemoteSkillCaches.SingleOrDefaultAsync(
                    item => item.SkillId == skill.Id,
                    cancellationToken
                );
                if (cache == null)
                {
                    cache = new RemoteSkillCache { SkillId = skill.Id };
                    await _db.RemoteSkillCaches.AddAsync(cache, cancellationToken);
                }
                cache.SourceUrl = prepared.Url!;
                cache.ContentJson = RemoteSkillDefinitionSerializer.Serialize(prepared.Definition!);
                cache.FetchedAt = _time.GetUtcNow();
            }
            if (existing == null)
                await _db.Skills.AddAsync(skill, cancellationToken);
        }
        await _db.SaveChangesAsync(cancellationToken);
    }

    public async Task FinishAsync(bool? committed, CancellationToken cancellationToken)
    {
        foreach (var publication in _publications.AsEnumerable().Reverse())
        {
            var applied = committed;
            if (applied == null)
            {
                await using var scope = _scopes.CreateAsyncScope();
                var db = scope.ServiceProvider.GetRequiredService<ISkillsDbContext>();
                var current = await db
                    .Skills.AsNoTracking()
                    .SingleOrDefaultAsync(
                        item => item.Id == publication.Id && item.CreateBy == _user.RequiredUserId,
                        CancellationToken.None
                    );
                var pointer =
                    current == null ? null : new ContentPointer(current.ContentPath, current.Extra.ContentRevision);
                if (pointer == publication.NewPointer)
                    applied = true;
                else if (pointer == publication.OldPointer)
                    applied = false;
                else
                    throw new AgwException(
                        ErrorCodes.FileChanged,
                        "The committed skill content could not be verified."
                    );
            }
            if (applied == true)
            {
                if (
                    publication.OldDirectory != null
                    && !string.Equals(publication.OldDirectory, publication.Directory, PathComparison)
                )
                    await _retirement.RetireAsync(Location(publication.OldDirectory), CancellationToken.None);
                SkillDirectoryReplacement.Complete(publication.Backup);
            }
            else
            {
                SkillDirectoryReplacement.RollBack(publication.Directory, publication.Backup);
                var parent = Directory.GetParent(publication.Directory);
                if (
                    parent?.Parent?.FullName == Path.GetFullPath(_paths.SkillsDirectory)
                    && !SkillContentPaths.IsOwnerDirectoryName(parent.Name)
                    && parent.Exists
                    && !parent.EnumerateFileSystemInfos().Any()
                )
                    parent.Delete();
            }
        }
        _publications.Clear();
        CleanupStaging();
    }

    private PreparedSkill GetPrepared(TransferWrite write)
    {
        if (
            !_prepared.TryGetValue(write.Id, out var prepared)
            || prepared.DataHash != DataHash(write.Data)
            || prepared.Version != write.ContentVersion
            || prepared.Kind == SkillKind.Remote && !write.ConfirmRemote
        )
            throw Invalid("The skill must be validated before import.");
        return prepared;
    }

    private JsonObject? CreateMetadata(Skill skill)
    {
        if (_registrations.TryGetValue(skill.Id, out var registration))
            return new JsonObject
            {
                ["kind"] = nameof(SkillKind.BuiltIn),
                ["name"] = registration.Name,
                ["description"] = registration.Description,
                ["registrationId"] = registration.Id.ToString("D"),
            };
        if (skill.Kind == SkillKind.BuiltIn)
            return null;
        var data = new JsonObject
        {
            ["kind"] = skill.Kind.ToString(),
            ["name"] = skill.Name,
            ["description"] = skill.Description,
        };
        if (skill.Kind == SkillKind.Remote)
            data["remoteUrl"] = skill.RemoteUrl;
        return data;
    }

    private async Task<IReadOnlyList<SkillTransferFile>> ReadFilesAsync(
        string directory,
        int previousCount,
        long previousSize,
        CancellationToken cancellationToken
    )
    {
        EnsureSafeDirectoryPath(directory, allowMissing: false);
        var pending = new Stack<string>();
        var files = new List<SkillTransferFile>();
        var directories = 0;
        var size = previousSize;
        pending.Push(directory);
        while (pending.TryPop(out var current))
        {
            foreach (var entry in new DirectoryInfo(current).EnumerateFileSystemInfos())
            {
                cancellationToken.ThrowIfCancellationRequested();
                if ((entry.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw Invalid("Skill directories cannot contain symbolic links.");
                if ((entry.Attributes & FileAttributes.Directory) != 0)
                {
                    if (++directories > SkillTransferFiles.MaxFiles * 64)
                        throw Invalid("The skill contains too many directories.");
                    pending.Push(entry.FullName);
                    continue;
                }
                var file = (FileInfo)entry;
                if (
                    previousCount + files.Count >= SkillTransferFiles.MaxFiles
                    || file.Length > SkillTransferFiles.MaxBytes - size
                )
                    throw Invalid("The transfer exceeds the local skill file limits.");
                var bytes = await ReadBoundedAsync(
                    file.FullName,
                    SkillTransferFiles.MaxBytes - size,
                    cancellationToken
                );
                size += bytes.Length;
                if (size > SkillTransferFiles.MaxBytes)
                    throw Invalid("The transfer exceeds the local skill file size limit.");
                var path = Path.GetRelativePath(directory, file.FullName).Replace(Path.DirectorySeparatorChar, '/');
                files.Add(new SkillTransferFile(path, bytes));
            }
        }
        SkillTransferFiles.ValidatePaths(files.Select(file => file.Path));
        return files.OrderBy(file => file.Path, StringComparer.Ordinal).ToArray();
    }

    private static async Task<byte[]> ReadBoundedAsync(string path, long remaining, CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            65536,
            FileOptions.Asynchronous
        );
        using var buffer = new MemoryStream();
        var chunk = new byte[65536];
        while (true)
        {
            var count = await stream.ReadAsync(chunk, cancellationToken);
            if (count == 0)
                return buffer.ToArray();
            if (buffer.Length + count > remaining)
                throw Invalid("The transfer exceeds the local skill file size limit.");
            buffer.Write(chunk, 0, count);
        }
    }

    private string GetDirectory(Skill skill)
    {
        var path = string.IsNullOrWhiteSpace(skill.ContentPath)
            ? Path.Combine(_paths.SkillsDirectory, skill.Name)
            : Path.Combine(
                _paths.Root,
                skill.ContentPath.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar)
            );
        var full = Path.GetFullPath(path);
        EnsureSafeDirectoryPath(full, allowMissing: true);
        return full;
    }

    private void EnsureSafeDirectoryPath(string directory, bool allowMissing)
    {
        var root = Path.GetFullPath(_paths.SkillsDirectory);
        var relative = Path.GetRelativePath(root, Path.GetFullPath(directory));
        if (
            Path.IsPathRooted(relative)
            || relative == "."
            || relative == ".."
            || relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal)
        )
            throw new AgwException(ErrorCodes.InvalidSkillDirectoryPath);
        var current = root;
        foreach (var segment in new[] { "" }.Concat(relative.Split(Path.DirectorySeparatorChar)))
        {
            current = Path.Combine(current, segment);
            FileAttributes attributes;
            try
            {
                attributes = File.GetAttributes(current);
            }
            catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException)
            {
                if (allowMissing)
                    return;
                throw Invalid("The local skill directory is missing.");
            }
            if ((attributes & FileAttributes.ReparsePoint) != 0 || (attributes & FileAttributes.Directory) == 0)
                throw new AgwException(
                    ErrorCodes.InvalidSkillDirectoryPath,
                    "Skill paths cannot contain symbolic links."
                );
        }
    }

    private SkillContentLocation Location(string directory) =>
        new(Path.GetRelativePath(_paths.Root, directory).Replace(Path.DirectorySeparatorChar, '/'), directory);

    private string StagingDirectory =>
        Path.Combine(
            _paths.TempDirectory,
            "agw-skill-transfer-" + SkillContentPaths.GetOwnerDirectoryName(_user.RequiredUserId)
        );

    private async Task RecoverInterruptedTransferAsync(CancellationToken token)
    {
        var root = StagingDirectory;
        if (!Directory.Exists(root))
            return;
        var owner = _user.RequiredUserId;
        foreach (var marker in Directory.EnumerateFiles(root))
        {
            var parts = Path.GetFileName(marker).Split('.');
            if (
                parts is not [var version, "direct" or "rolling", var name]
                || !Guid.TryParseExact(version, "N", out var revision)
                || string.IsNullOrWhiteSpace(name)
                || name.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-')
            )
                throw Invalid("Unrecognized skill transfer recovery marker.");
            var parent = parts[1] == "rolling" ? $"{name}-{version}" : SkillContentPaths.GetOwnerDirectoryName(owner);
            var directory = Path.Combine(_paths.SkillsDirectory, parent, name);
            EnsureSafeDirectoryPath(directory, allowMissing: true);
            var backup = $"{directory}.backup-{revision:N}";
            if (!File.Exists(backup) && !Directory.Exists(backup))
                continue;
            var path = Location(directory).ContentPath;
            var current = await _db
                .Skills.AsNoTracking()
                .SingleOrDefaultAsync(s => s.CreateBy == owner && s.ContentPath == path, token);
            SkillDirectoryReplacement.Recover(directory, current?.Extra.ContentRevision);
            if (parts[1] == "rolling" && current is null)
            {
                var folder = Directory.GetParent(directory)!;
                if (folder.Exists && !folder.EnumerateFileSystemInfos().Any())
                    folder.Delete();
            }
        }
        Directory.Delete(root, recursive: true);
    }

    private void CleanupStaging()
    {
        if (_stagingRoot != null && Directory.Exists(_stagingRoot))
            Directory.Delete(_stagingRoot, recursive: true);
        _stagingRoot = null;
        _staged.Clear();
    }

    private static string HashMetadata(Skill skill, JsonObject data) =>
        DataHash(
            new JsonObject
            {
                ["data"] = data.DeepClone(),
                ["revision"] = skill.Extra.ContentRevision?.ToString("D"),
                ["path"] = skill.ContentPath,
            }
        );

    private static string HashFiles(Skill skill, JsonObject data, IReadOnlyList<SkillTransferFile> files)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hash.AppendData(Encoding.UTF8.GetBytes(HashMetadata(skill, data)));
        foreach (var file in files.OrderBy(file => file.Path, StringComparer.Ordinal))
        {
            var path = Encoding.UTF8.GetBytes(file.Path);
            hash.AppendData(BitConverter.GetBytes(path.Length));
            hash.AppendData(path);
            hash.AppendData(BitConverter.GetBytes(file.Bytes.Length));
            hash.AppendData(file.Bytes);
        }
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    private static string DataHash(JsonObject data) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(data.ToJsonString())));

    private static string String(JsonObject data, string field) =>
        data[field] is JsonValue value && value.TryGetValue<string>(out var text) && !string.IsNullOrWhiteSpace(text)
            ? text
            : throw Invalid($"Skill field '{field}' is required.");

    private static void EnsureFields(JsonObject data, params string[] fields)
    {
        if (data.Any(item => !fields.Contains(item.Key, StringComparer.Ordinal)))
            throw Invalid("The skill contains an unsupported field.");
    }

    private static string OwnerLockName(string owner) =>
        $"skill-content-owner:{SkillContentPaths.GetOwnerDirectoryName(owner)}";

    private static StringComparison PathComparison =>
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    private static AgwException Invalid(string message) => new(ErrorCodes.InvalidParam, message);

    private sealed record PreparedSkill(
        SkillKind Kind,
        string Name,
        string Description,
        string? Url,
        IReadOnlyList<SkillTransferFile> Files,
        RemoteSkillDefinition? Definition,
        string DataHash,
        string Version
    );

    private sealed record ContentPointer(string Path, Guid? Revision);

    private sealed record Publication(
        Guid Id,
        string Directory,
        string Backup,
        string? OldDirectory,
        ContentPointer? OldPointer,
        ContentPointer NewPointer
    );

    private sealed class TransferLockScope : ITransferLockScope
    {
        private readonly List<IAsyncDisposable> _leases = [];
        private readonly CancellationTokenSource _cancellation;

        public TransferLockScope(CancellationToken cancellationToken) =>
            _cancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);

        public CancellationToken Token => _cancellation.Token;

        public void Add(IApplicationLockLease lease)
        {
            _leases.Add(lease);
            _registrations.Add(lease.HandleLostToken.Register(_cancellation.Cancel));
        }

        private readonly List<CancellationTokenRegistration> _registrations = [];

        public void Add(IAsyncDisposable lease) => _leases.Add(lease);

        public async ValueTask DisposeAsync()
        {
            foreach (var registration in _registrations)
                registration.Dispose();
            foreach (var lease in _leases.AsEnumerable().Reverse())
                await lease.DisposeAsync();
            _cancellation.Dispose();
        }
    }
}
