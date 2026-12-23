import {
  Atom,
  BookOpen,
  Bot,
  Braces,
  File,
  FileArchive,
  FileCode,
  FileCog,
  FileMusic,
  FileSpreadsheet,
  FileText,
  Film,
  FlaskConical,
  GitBranch,
  Hash,
  Image,
  ListTree,
  Workflow,
  type LucideIcon,
} from "lucide-react";

function fileGlyph(name: string): [LucideIcon, string] {
  const lower = name.toLowerCase();
  if (lower === "readme.md") return [BookOpen, "book"];
  if (lower === "agents.md") return [Bot, "agent"];
  if (lower === "workflow.md") return [Workflow, "workflow"];
  if (lower.startsWith(".git")) return [GitBranch, "git"];
  if (/\.(test|spec)\.[jt]sx?$/.test(lower)) return [FlaskConical, "test"];
  switch (lower.split(".").pop()) {
    case "md":
    case "mdx":
      return [FileText, "markdown"];
    case "tsx":
    case "jsx":
      return [Atom, "react"];
    case "ts":
    case "mts":
    case "cts":
      return [FileCode, "typescript"];
    case "js":
    case "mjs":
    case "cjs":
      return [FileCode, "javascript"];
    case "cs":
    case "csproj":
    case "slnx":
      return [FileCode, "dotnet"];
    case "json":
    case "jsonc":
      return [Braces, "json"];
    case "yaml":
    case "yml":
      return [ListTree, "yaml"];
    case "css":
    case "scss":
    case "less":
      return [Hash, "style"];
    case "toml":
    case "ini":
    case "env":
    case "config":
      return [FileCog, "config"];
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "svg":
    case "avif":
      return [Image, "image"];
    case "wav":
    case "mp3":
    case "flac":
      return [FileMusic, "audio"];
    case "mp4":
    case "webm":
    case "mov":
      return [Film, "video"];
    case "csv":
    case "xls":
    case "xlsx":
      return [FileSpreadsheet, "table"];
    case "zip":
    case "gz":
    case "tar":
    case "7z":
      return [FileArchive, "archive"];
    case "txt":
    case "log":
    case "pdf":
      return [FileText, "text"];
    case "py":
    case "java":
    case "c":
    case "cpp":
    case "go":
    case "rs":
    case "sh":
    case "html":
    case "xml":
    case "sql":
    case "vue":
      return [FileCode, "code"];
    default:
      return [File, "file"];
  }
}

export function ExplorerFileIcon({ name }: { name: string }) {
  const [Icon, type] = fileGlyph(name);
  return (
    <Icon
      aria-hidden="true"
      data-file-kind={type}
      className="agw-file-icon size-4 shrink-0 text-muted-foreground"
    />
  );
}
