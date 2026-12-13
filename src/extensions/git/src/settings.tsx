import { Textarea } from "@agw/components";
import {
  defineView,
  type ExtensionApi,
  type RepositoryCommitMessageModel,
} from "@agw/extension-sdk";
import { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { readCommitMessageSettings, writeCommitMessageSettings } from "./commit-message-settings";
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

  async function save(event: FormEvent) {
    event.preventDefault();
    if (models === null || saving) return;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      await writeCommitMessageSettings(api, serverId, { modelProviderId, instructions });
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
        <label htmlFor="commit-message-instructions">Commit message instructions</label>
        <Textarea
          id="commit-message-instructions"
          className="ui-input"
          rows={4}
          aria-describedby="commit-message-instructions-hint"
          value={instructions}
          disabled={models === null || saving}
          onChange={(event) => {
            setInstructions(event.currentTarget.value);
            setSaved(false);
          }}
        />
        <p id="commit-message-instructions-hint" className="hint">
          Leave blank to use the default Git commit instructions.
        </p>
        <Button type="submit" variant="primary" disabled={models === null || saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
        {error && <InlineAlert tone="error">{error}</InlineAlert>}
        {saved && <p role="status">Saved.</p>}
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
