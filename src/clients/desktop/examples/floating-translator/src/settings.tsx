import "./styles.css";

import { Button, Label, SearchableSelect, Textarea } from "@agw/components";
import {
  defineView,
  type Disposable,
  type ExtensionApi,
  type ModelProviderOption,
} from "@agw/extension-sdk";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { readPreferences, savePreferences, useServerProfileId } from "./preferences";
import { DEFAULT_TRANSLATION_INSTRUCTIONS } from "./translate";

function Settings({ api }: { api: ExtensionApi }) {
  const serverId = useServerProfileId(api);
  return <ModelSettings key={serverId} api={api} serverId={serverId} />;
}

function ModelSettings({ api, serverId }: { api: ExtensionApi; serverId: string }) {
  const [models, setModels] = useState<ModelProviderOption[] | null>(null);
  const [modelProviderId, setModelProviderId] = useState("");
  const [instructions, setInstructions] = useState(DEFAULT_TRANSLATION_INSTRUCTIONS);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!serverId) return;
    const controller = new AbortController();
    void Promise.all([
      api.models.list({ signal: controller.signal }),
      readPreferences(api, serverId),
    ]).then(
      ([available, saved]) => {
        if (controller.signal.aborted) return;
        setModels(available);
        setModelProviderId(
          available.find((model) => model.id === saved?.modelProviderId)?.id ?? "",
        );
        setInstructions(saved?.instructions.trim() || DEFAULT_TRANSLATION_INSTRUCTIONS);
        setError("");
      },
      (failure: unknown) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => controller.abort();
  }, [api, serverId]);

  const selectedModel = models?.find((model) => model.id === modelProviderId);
  const disabled = saving || models === null;

  async function save() {
    if (!selectedModel || disabled || api.context.get().server.id !== serverId) return;
    const prompt = instructions.trim() || DEFAULT_TRANSLATION_INSTRUCTIONS;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      await savePreferences(api, serverId, {
        modelProviderId,
        modelName: selectedModel.modelName,
        instructions: prompt,
      });
      if (api.context.get().server.id === serverId) {
        setInstructions(prompt);
        setStatus("已保存");
      }
    } catch (failure) {
      if (api.context.get().server.id === serverId)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="p-4 text-foreground">
      <div className="grid gap-4">
        <div className="max-w-lg">
          <SearchableSelect
            id="translator-model"
            label="翻译模型"
            options={
              models?.map(({ id, modelName, providerName }) => ({
                value: id,
                title: `${modelName} · ${providerName}`,
              })) ?? []
            }
            placeholder="选择模型"
            searchPlaceholder="搜索模型"
            size="sm"
            clearable={false}
            keepBelow
            value={modelProviderId}
            onValueChange={(id) => {
              if (!id) return;
              setModelProviderId(id);
              setStatus("");
            }}
            disabled={disabled || !models?.length}
          />
          {models?.length === 0 && (
            <p className="mt-2 text-sm text-muted-foreground">请先在当前 Server 中配置模型。</p>
          )}
        </div>
        <div className="grid gap-2">
          <Label htmlFor="translator-instructions">翻译指令</Label>
          <Textarea
            id="translator-instructions"
            className="field-sizing-fixed resize-y"
            rows={8}
            aria-describedby="translator-instructions-hint"
            value={instructions}
            disabled={disabled}
            onChange={(event) => {
              setInstructions(event.currentTarget.value);
              setStatus("");
            }}
          />
          <p id="translator-instructions-hint" className="text-sm text-muted-foreground">
            留空时使用默认翻译指令。
          </p>
        </div>
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={disabled || !selectedModel}
            onClick={() => void save()}
          >
            保存配置
          </Button>
          <span className="text-xs text-muted-foreground" role="status">
            {status}
          </span>
        </div>
      </div>
    </main>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("The translator settings view is missing its root element.");
const root = createRoot(container);
let theme: Disposable | undefined;

defineView({
  onLoad(api) {
    theme = api.theme.apply();
    root.render(<Settings api={api} />);
  },
  onUnload() {
    root.unmount();
    theme?.dispose();
  },
});
