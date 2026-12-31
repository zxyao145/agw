import type { FileItem } from "@agw/projects-core";

export interface FlattenedFileItem {
  item: FileItem;
  depth: number;
}

export interface FileTree {
  items: FileItem[];
  expandedPaths: Set<string>;
}

export function buildFileTree(items: FileItem[]): FileTree {
  const roots: FileItem[] = [];
  const directories = new Map<string, FileItem[]>();
  const expandedPaths = new Set<string>();

  function getParentChildren(path: string): FileItem[] {
    const slash = path.lastIndexOf("/");
    if (slash <= 0) return roots;
    if (slash < path.length - 1) {
      const siblings = directories.get(path.slice(0, slash));
      if (siblings) return siblings;
    }

    const parts = path.split("/").filter(Boolean);
    let parentChildren = roots;
    let currentPath = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      currentPath = currentPath ? `${currentPath}/${parts[index]}` : parts[index];
      let children = directories.get(currentPath);
      if (!children) {
        children = [];
        directories.set(currentPath, children);
        expandedPaths.add(currentPath);
        parentChildren.push({ name: parts[index], path: currentPath, type: "directory", children });
      }
      parentChildren = children;
    }
    return parentChildren;
  }

  const { compare } = new Intl.Collator();
  const sorted = [...items].sort((a, b) => compare(a.path, b.path));
  for (const item of sorted) {
    const siblings = getParentChildren(item.path);
    if (item.type !== "directory") {
      siblings.push(item);
      continue;
    }
    const children = item.children ? [...item.children] : [];
    siblings.push({ ...item, children });
    directories.set(item.path, children);
    expandedPaths.add(item.path);
    if (children.length) addExpandedDirectories(children, expandedPaths);
  }
  return { items: roots, expandedPaths };
}

function addExpandedDirectories(items: FileItem[], expandedPaths: Set<string>) {
  for (const item of items) {
    if (item.type !== "directory") continue;
    expandedPaths.add(item.path);
    if (item.children) addExpandedDirectories(item.children, expandedPaths);
  }
}

export function flattenFileTree(items: FileItem[], expanded: Set<string>): FlattenedFileItem[] {
  const result: FlattenedFileItem[] = [];
  const append = (current: FileItem[], depth: number) => {
    for (const item of current) {
      result.push({ item, depth });
      if (item.type === "directory" && expanded.has(item.path) && item.children) {
        append(item.children, depth + 1);
      }
    }
  };
  append(items, 0);
  return result;
}
