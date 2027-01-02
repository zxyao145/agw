import type { ExtensionContributes, ExtensionManifest } from "@agw/extension-sdk";
import { extensionDisplayName } from "@desktop/shared/extension-manifest";
import type { ExtensionState } from "./extension-host";

/** manifest 声明的主题名称。Theme titles from the manifest. */
export function themeTitles(manifest: ExtensionManifest | null): string[] {
  return manifest?.contributes?.themes?.map((theme) => theme.title) ?? [];
}

function contributes(extension: ExtensionState): ExtensionContributes {
  return extension.installed.manifest?.contributes ?? {};
}

function hasAny(...lists: (readonly unknown[] | undefined)[]): boolean {
  return lists.some((list) => (list?.length ?? 0) > 0);
}

/**
 * Extensions 页面按 manifest 的 contributes 划分的类型，键是 `category` 参数的取值。一个 extension 可以属于多个类型。
 * The Extensions page types, derived from the manifest's contributes and keyed by the `category` parameter. An
 * extension can belong to several types.
 */
export const EXTENSION_CATEGORIES: Readonly<
  Record<string, { label: string; matches(extension: ExtensionState): boolean }>
> = {
  themes: {
    label: "Theme",
    matches: (extension) => themeTitles(extension.installed.manifest).length > 0,
  },
  "file-viewers": {
    label: "File viewer",
    matches: (extension) => hasAny(contributes(extension).fileViewers),
  },
  views: {
    label: "View",
    matches: (extension) => {
      const { sidebarViews, mainViews } = contributes(extension);
      return hasAny(sidebarViews, mainViews);
    },
  },
  commands: {
    label: "Command",
    matches: (extension) => {
      const { commands, ribbon, chat, explorerActions } = contributes(extension);
      return hasAny(
        commands,
        ribbon,
        chat?.composerActions,
        chat?.messageActions,
        chat?.conversationActions,
        explorerActions,
      );
    },
  },
};

/** extension 所属的类型，按 `EXTENSION_CATEGORIES` 的顺序。The types of an extension, in `EXTENSION_CATEGORIES` order. */
export function extensionCategories(extension: ExtensionState): string[] {
  return Object.keys(EXTENSION_CATEGORIES).filter((category) =>
    EXTENSION_CATEGORIES[category].matches(extension),
  );
}

/**
 * Extensions 页面的顺序：按卡片标题（manifest 的 name，没有 manifest 时为 id）排序，标题相同时按 id。返回新数组。
 * The Extensions page order: by card title (the manifest's name, or the id without a manifest), then by id. Returns a
 * new array.
 */
export function sortExtensionsByName(extensions: readonly ExtensionState[]): ExtensionState[] {
  const title = (extension: ExtensionState) =>
    extensionDisplayName(extension.installed.manifest) ?? extension.extensionId;
  return [...extensions].sort(
    (left, right) => title(left).localeCompare(title(right)) || left.id.localeCompare(right.id),
  );
}

/**
 * 按 `category` 筛选已安装的扩展，保留 Server 包错误，隐藏仅有缓存的扩展。
 * Filter installed extensions by category, keeping Server package errors and hiding cache-only entries.
 */
export function extensionsInCategory(
  extensions: readonly ExtensionState[],
  category: string | null,
): readonly ExtensionState[] | null {
  if (category !== null && !Object.hasOwn(EXTENSION_CATEGORIES, category)) return null;
  return extensions.filter((extension) => {
    const { installed } = extension;
    if (
      installed.source === "server" &&
      installed.serverAvailable === false &&
      installed.validation === "valid"
    ) {
      return false;
    }
    return category === null || EXTENSION_CATEGORIES[category].matches(extension);
  });
}
