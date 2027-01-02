import {
  Blocks,
  Bot,
  Boxes,
  Cable,
  FileCode2,
  Link2,
  Network,
  Puzzle,
  Sparkles,
  Workflow,
  type LucideIcon,
} from "lucide-react";

const KIND_ICONS: Readonly<Record<string, LucideIcon>> = {
  Agent: Bot,
  Agentflow: Workflow,
  Provider: Boxes,
  Model: Sparkles,
  ModelProvider: Link2,
  McpServer: Network,
  Skill: Blocks,
  Installation: Puzzle,
  Connection: Cable,
};

const GROUP_ICONS: Readonly<Record<string, LucideIcon>> = {
  Agents: Bot,
  Agentflows: Workflow,
  Providers: Boxes,
  Models: Sparkles,
  "MCP servers": Network,
  Skills: Blocks,
  Integrations: Cable,
};

const KIND_LABELS: Readonly<Record<string, string>> = {
  Agent: "Agent",
  Agentflow: "Agentflow",
  Provider: "Provider",
  Model: "Model",
  ModelProvider: "Model binding",
  McpServer: "MCP server",
  Skill: "Skill",
  Installation: "Plugin",
  Connection: "Connection",
};

export const IMPORT_ACTION_LABELS: Readonly<Record<string, string>> = {
  create: "Create",
  reuse: "Reuse existing",
  overwrite: "Overwrite existing",
  rename: "Create with a new name",
  map: "Map to existing",
};

// 返回与侧栏导航一致的配置类型图标。
// Returns the configuration kind icon matching the application navigation.
export function getTransferKindIcon(kind: string): LucideIcon {
  return KIND_ICONS[kind] ?? FileCode2;
}

// 返回分组标题对应的图标。
// Returns the icon associated with a configuration group header.
export function getTransferGroupIcon(groupLabel: string): LucideIcon {
  return GROUP_ICONS[groupLabel] ?? FileCode2;
}

// 返回人类可读的子类型标签。
// Returns a human-readable label for a configuration kind.
export function formatTransferKindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

// 将字节大小格式化为紧凑的十进制或二进制单位字符串。
// Formats a byte count into a compact human-readable size string.
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(kib >= 100 ? 0 : 1)} KB`;
  const mib = kib / 1024;
  return `${mib.toFixed(1)} MB`;
}
