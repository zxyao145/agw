import type { ThemeChangedNotification, ThemeInfo } from "../api";

const TYPOGRAPHY_STYLESHEET = "/__agw/typography.css";

/** SDK 保存的 v1 连接主题状态。The theme state the SDK keeps for a v1 connection. */
export type ThemeState = { theme: ThemeInfo };

function publicTheme(theme: ThemeInfo): ThemeInfo {
  return { id: theme.id, title: theme.title, kind: theme.kind, tokens: theme.tokens };
}

export function createThemeState(theme: ThemeInfo): ThemeState {
  return { theme: publicTheme(theme) };
}

/** 合并主题快照并忽略旧版 v1 host 的 CSS 字段。Merges the theme snapshot and ignores legacy CSS fields from older v1 hosts. */
export function mergeThemeChange(
  _current: ThemeState,
  change: ThemeChangedNotification,
): ThemeState {
  return createThemeState(change.theme);
}

type DocumentThemeState = { inline: Set<string> };

const documents = new WeakMap<Document, DocumentThemeState>();

function documentState(target: Document): DocumentThemeState {
  let state = documents.get(target);
  if (!state) {
    state = { inline: new Set() };
    documents.set(target, state);
    target.defaultView?.addEventListener("pagehide", () => releaseDocumentTheme(target), {
      once: true,
    });
  }
  return state;
}

function setInline(
  root: HTMLElement,
  state: DocumentThemeState,
  tokens: Record<string, string>,
): void {
  for (const name of state.inline) {
    if (!(name in tokens)) root.style.removeProperty(name);
  }
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  state.inline = new Set(Object.keys(tokens));
}

/** 将宿主计算的公共变量应用到 extension 页面。Applies the host's computed public variables to the extension page. */
export function applyTheme(
  theme: ThemeInfo,
  target: Document,
  options: { extensionId: string },
): void {
  if (!target.head.querySelector("link[data-agw-typography]")) {
    const link = target.createElement("link");
    link.rel = "stylesheet";
    link.href = TYPOGRAPHY_STYLESHEET;
    link.dataset.agwTypography = "";
    target.head.append(link);
  }
  const root = target.documentElement;
  root.dataset.agwDocument = "extension";
  root.dataset.agwExtension = options.extensionId;
  setInline(root, documentState(target), theme.tokens);
  root.classList.toggle("dark", theme.kind === "dark");
  root.style.colorScheme = theme.kind;
}

/** 页面卸载时释放主题状态记录。Releases per-document theme bookkeeping when the page unloads. */
export function releaseDocumentTheme(target: Document): void {
  documents.delete(target);
}
