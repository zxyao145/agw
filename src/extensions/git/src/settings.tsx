import { Textarea } from "@agw/components";
import {
  defineView,
  type ExtensionApi,
  type RepositoryCommitMessageModel,
} from "@agw/extension-sdk";
import { RotateCcw } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_COMMIT_INSTRUCTIONS,
  readCommitMessageSettings,
  writeCommitMessageSettings,
} from "./commit-message-settings";
import {
  Button,
  InlineAlert,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui";
import { errorMessage } from "./view";
import "./ui/styles.css";

const NO_MODEL = "none";

function CommitMessageSettings({ api, serverId }: { api: ExtensionApi; serverId: string }) {
  const [models, setModels] = useState<RepositoryCommitMessageModel[] | null>(null);
  const [modelProviderId, setModelProviderId] = useState("");
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const disabled = models === null || saving;

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      api.repositories.listCommitMessageModels(),
      readCommitMessageSettings(api, serverId, controller.signal),
    ]).then(
      ([options, settings]) => {
        if (controller.signal.aborted) return;
        setModels(options);
        setModelProviderId(
          options.some(({ id }) => id === settings.modelProviderId) ? settings.modelProviderId : "",
        );
        setInstructions(settings.instructions);
      },
      (caught: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(caught));
      },
    );
    return () => controller.abort();
  }, [api, serverId]);

  function updateInstructions(value: string) {
    setInstructions(value);
    setSaved(false);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const prompt = instructions.trim() ? instructions : DEFAULT_COMMIT_INSTRUCTIONS;
      await writeCommitMessageSettings(api, serverId, { modelProviderId, instructions: prompt });
      setInstructions(prompt);
      setSaved(true);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="git-extension-settings">
      <form
        onSubmit={(event) => void save(event)}
        aria-busy={(models === null && !error) || saving}
      >
        <label htmlFor="commit-message-model">Generate commit message model</label>
        {models && (
          <Select
            value={modelProviderId || NO_MODEL}
            disabled={!models.length || saving}
            onValueChange={(value) => {
              if (!value) return;
              setModelProviderId(value === NO_MODEL ? "" : value);
              setSaved(false);
            }}
          >
            <SelectTrigger id="commit-message-model">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_MODEL}>Select a model</SelectItem>
              {models.map(({ id, modelName, providerName }) => (
                <SelectItem key={id} value={id}>
                  {modelName} · {providerName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {models?.length === 0 && (
          <p className="hint">Configure a model provider for this Server.</p>
        )}
        <div className="git-instructions-heading">
          <label htmlFor="commit-message-instructions">Commit message instructions</label>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || instructions === DEFAULT_COMMIT_INSTRUCTIONS}
            onClick={() => updateInstructions(DEFAULT_COMMIT_INSTRUCTIONS)}
          >
            <RotateCcw size={14} aria-hidden />
            Restore default
          </Button>
        </div>
        <Textarea
          id="commit-message-instructions"
          className="ui-input ui-monospace"
          spellCheck={false}
          value={instructions}
          disabled={disabled}
          onChange={(event) => updateInstructions(event.currentTarget.value)}
        />
        {error && <InlineAlert tone="error">{error}</InlineAlert>}
        <div className="actions">
          {saved && (
            <span role="status" className="notice">
              Saved.
            </span>
          )}
          <Button type="submit" variant="primary" disabled={disabled}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </main>
  );
}

function GitSettings({ api }: { api: ExtensionApi }) {
  const [serverId, setServerId] = useState(() => api.context.get().server.id);
  useEffect(() => {
    const subscription = api.context.onDidChange(({ server }) => setServerId(server.id));
    return () => subscription.dispose();
  }, [api]);
  return <CommitMessageSettings key={serverId} api={api} serverId={serverId} />;
}

const root = createRoot(document.getElementById("root")!);
defineView({
  onLoad(api) {
    api.theme.apply();
    root.render(<GitSettings api={api} />);
  },
  onUnload() {
    root.unmount();
  },
});
