using XenoAtom.Glob.Ignore;

namespace Agw.Files.Infrastructure.Git;

internal sealed class WatchIgnoreRules(string root)
{
    private sealed record Scope(IgnoreRuleSet[] Rules)
    {
        public IgnoreMatcher Matcher { get; } = new(Rules);
    }

    private static readonly Scope Empty = new([]);
    private readonly Dictionary<string, Scope?> _directories = new(StringComparer.Ordinal);

    public void Clear()
    {
        lock (_directories)
            _directories.Clear();
    }

    public bool IsIgnored(string path)
    {
        lock (_directories)
        {
            var name = Path.GetFileName(path);
            if (name is ".gitignore" or ".ignore" || _directories.ContainsKey(path))
                _directories.Clear();
            try
            {
                var scope = GetScope(Path.GetDirectoryName(path) ?? "");
                if (scope is null)
                    return true;
                if (scope == Empty)
                    return false;
                return scope.Matcher.Evaluate(path, !File.Exists(Path.Combine(root, path))).IsIgnored;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
            {
                // 规则文件可能正在被替换，保留本次通知并在下次事件重试。
                // A rule file may be in the middle of replacement. Keep this event and retry on the next one.
                return false;
            }
        }
    }

    private Scope? GetScope(string directory)
    {
        if (_directories.TryGetValue(directory, out var cached))
            return cached;
        var parent = Empty;
        if (directory.Length > 0)
        {
            parent = GetScope(Path.GetDirectoryName(directory) ?? "");
            if (parent is null)
                return null;
            if (parent.Matcher.Evaluate(directory, isDirectory: true).IsIgnored)
                return _directories[directory] = null;
        }

        // 子目录规则优先，同一目录依次应用 .gitignore 和 .ignore。
        // Child rules take precedence. Within a directory, apply .gitignore before .ignore.
        var rules = parent.Rules;
        foreach (var file in new[] { ".gitignore", ".ignore" })
        {
            var path = Path.Combine(root, directory, file);
            if (File.Exists(path) && RepositoryLayout.ProjectRelative(root, path) is not null)
                rules = [.. rules, IgnoreRuleSet.ParseGitIgnore(File.ReadAllText(path), directory)];
        }
        return _directories[directory] = rules == parent.Rules ? parent : new Scope(rules);
    }
}
