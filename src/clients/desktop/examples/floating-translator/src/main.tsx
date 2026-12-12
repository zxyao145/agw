import "./styles.css";

import { Button, Label, SearchableSelect, Textarea } from "@agw/components";
import { defineView, type Disposable, type ExtensionApi } from "@agw/extension-sdk";
import { ArrowRight, Copy, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { readPreferences, useServerProfileId, type TranslationPreferences } from "./preferences";
import { translate } from "./translate";

const languages = [
  { title: "简体中文", keywords: ["zh-CN", "Simplified Chinese"] },
  { title: "繁体中文-香港", keywords: ["zh-HK", "繁體中文", "Traditional Chinese", "Hong Kong"] },
  {
    title: "繁体中文-台湾",
    keywords: ["zh-TW", "繁體中文", "臺灣", "Traditional Chinese", "Taiwan"],
  },
  { title: "英语", keywords: ["en", "English"] },
  { title: "日语", keywords: ["ja", "Japanese"] },
  { title: "韩语", keywords: ["ko", "Korean"] },
  { title: "法语", keywords: ["fr", "French"] },
  { title: "德语", keywords: ["de", "German"] },
  { title: "泰语", keywords: ["th", "Thai"] },
  { title: "俄语", keywords: ["ru", "Russian", "俄罗斯"] },
].map((language) => ({ ...language, value: language.title }));

function Translator({ api, floatingPopup }: { api: ExtensionApi; floatingPopup: boolean }) {
  const serverId = useServerProfileId(api);
  const [savedPreferences, setSavedPreferences] = useState<{
    serverId: string;
    preferences: TranslationPreferences | null;
  }>();
  const preferences =
    savedPreferences?.serverId === serverId ? savedPreferences.preferences : undefined;
  const [language, setLanguage] = useState(languages[0].value);
  const [source, setSource] = useState("");
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);
  const sourceInput = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    sourceInput.current?.focus();
  }, []);

  useEffect(() => {
    if (!serverId) return;
    let request = 0;
    const refresh = () => {
      const current = ++request;
      void readPreferences(api, serverId).then(
        (saved) => {
          if (current === request) setSavedPreferences({ serverId, preferences: saved });
        },
        (failure: unknown) => {
          if (current === request)
            setError(failure instanceof Error ? failure.message : String(failure));
        },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      request += 1;
      window.removeEventListener("focus", refresh);
    };
  }, [api, serverId]);

  const canTranslate = Boolean(preferences && source.trim() && !running);

  function resetResult(): void {
    setResult("");
    setError("");
    setCopied(false);
  }

  async function runTranslation(): Promise<void> {
    if (!canTranslate) return;
    setRunning(true);
    resetResult();
    try {
      const saved = await readPreferences(api, serverId);
      if (api.context.get().server.id !== serverId) throw new Error("Server 已切换，请重试。");
      setSavedPreferences({ serverId, preferences: saved });
      if (!saved) return;
      setResult(
        await translate(api, {
          projectId: saved.projectId,
          agentId: saved.agentId,
          source,
          language,
        }),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRunning(false);
    }
  }

  async function copyResult(): Promise<void> {
    try {
      await navigator.clipboard.writeText(result);
      setCopied(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  function close(): void {
    void api.ui
      .closeFloatingPopup()
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : String(failure)),
      );
  }

  return (
    <main
      className="grid h-dvh grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden border border-border bg-popover text-popover-foreground data-[floating-popup=false]:rounded-xl"
      data-floating-popup={floatingPopup}
      aria-label="悬浮翻译"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
    >
      <header className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <span className="shrink-0 whitespace-nowrap text-sm font-medium">自动识别</span>
        <ArrowRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="w-37 min-w-0">
          <SearchableSelect
            id="translation-language"
            ariaLabel="目标语言"
            options={languages}
            placeholder="选择语言"
            searchPlaceholder="搜索语言"
            size="sm"
            value={language}
            clearable={false}
            disabled={running}
            onValueChange={(value) => {
              if (!value || value === language) return;
              setLanguage(value);
              resetResult();
            }}
          />
        </div>
        {preferences && (
          <span
            className="min-w-0 truncate rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground"
            title={preferences.agentName}
          >
            {preferences.agentName}
          </span>
        )}
        <Button
          className="ml-auto shrink-0"
          size="icon-sm"
          variant="ghost"
          onClick={close}
          aria-label="关闭翻译小窗"
          title="关闭"
        >
          <X aria-hidden className="size-4" />
        </Button>
      </header>

      <form
        id="translation-form"
        className="grid min-h-0 grid-rows-[minmax(0,1fr)_minmax(0,1.2fr)] px-4"
        onSubmit={(event) => {
          event.preventDefault();
          void runTranslation();
        }}
      >
        <section className="min-h-0 border-b border-border py-3">
          <Label className="sr-only" htmlFor="translation-source">
            原文
          </Label>
          <Textarea
            id="translation-source"
            ref={sourceInput}
            className="size-full min-h-0 resize-none border-0 bg-transparent p-0 text-[15px] leading-relaxed text-foreground/85 shadow-none focus-visible:ring-1 dark:bg-transparent"
            placeholder="输入或粘贴原文"
            value={source}
            disabled={running}
            onChange={(event) => {
              setSource(event.target.value);
              resetResult();
            }}
          />
        </section>
        <section className="min-h-0 overflow-y-auto py-3" aria-label="译文">
          <p className="mb-1 text-xs font-medium text-muted-foreground">译文</p>
          {result && (
            <p
              id="translation-result"
              className="whitespace-pre-wrap break-words text-[16px] font-medium leading-relaxed"
            >
              {result}
            </p>
          )}
          {running && (
            <p className="text-sm text-muted-foreground" role="status">
              正在翻译…
            </p>
          )}
          {preferences === null && (
            <p className="text-sm text-muted-foreground" role="status">
              请在扩展设置中选择翻译 Agent 和执行项目。
            </p>
          )}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
        </section>
      </form>

      <footer className="flex min-w-0 items-center gap-1.5 border-t border-border bg-muted/40 px-3 py-2">
        <Button size="sm" variant="ghost" disabled={!result} onClick={() => void copyResult()}>
          <Copy aria-hidden className="size-4" />
          {copied ? "已复制" : "复制"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!canTranslate || !(result || error)}
          onClick={() => void runTranslation()}
        >
          <RotateCcw aria-hidden className="size-4" />
          重试
        </Button>
        <span className="ml-auto shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {Array.from(source).length.toLocaleString("zh-CN")} 字符
        </span>
        <Button
          form="translation-form"
          type="submit"
          size="sm"
          className="shrink-0"
          disabled={!canTranslate}
        >
          翻译
        </Button>
      </footer>
    </main>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("The translator view is missing its root element.");
const root = createRoot(container);
let theme: Disposable | undefined;

defineView({
  onLoad(api, params) {
    theme = api.theme.apply();
    const floatingPopup =
      (params as { floatingPopup?: boolean } | undefined)?.floatingPopup === true;
    root.render(<Translator api={api} floatingPopup={floatingPopup} />);
  },
  onUnload() {
    root.unmount();
    theme?.dispose();
  },
});
