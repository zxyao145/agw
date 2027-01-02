"use client";

import * as React from "react";
import { Button, Checkbox, Input, Label } from "@agw/components";

import type {
  MarketplaceSettings,
  MarketplaceSettingsRequest,
} from "../services/server-marketplace";

export function MarketplaceSourceSettings({
  settings,
  busy,
  onSave,
}: {
  settings: MarketplaceSettings;
  busy: boolean;
  onSave(request: MarketplaceSettingsRequest): Promise<boolean>;
}) {
  const [indexUrl, setIndexUrl] = React.useState(settings.indexUrl);
  const [token, setToken] = React.useState("");
  const [clearToken, setClearToken] = React.useState(false);

  React.useEffect(() => {
    setIndexUrl(settings.indexUrl);
    setToken("");
    setClearToken(false);
  }, [settings.indexUrl]);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const saved = await onSave({
      indexUrl: indexUrl.trim(),
      version: settings.version,
      clearToken,
      ...(token.trim() ? { token: token.trim() } : {}),
    });
    if (saved) {
      setToken("");
      setClearToken(false);
    }
  }

  const changed = indexUrl.trim() !== settings.indexUrl;
  return (
    <form className="max-w-xl space-y-4" onSubmit={(event) => void save(event)}>
      <div className="space-y-2">
        <Label htmlFor="marketplace-index">Marketplace index URL</Label>
        <Input
          id="marketplace-index"
          type="url"
          required
          disabled={busy}
          value={indexUrl}
          onChange={(event) => setIndexUrl(event.target.value)}
        />
        <p className="text-sm text-muted-foreground">
          Use the URL of a public or private marketplace index. Installed extensions retain their
          source until you switch them.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="marketplace-token">Access token</Label>
        <Input
          id="marketplace-token"
          type="password"
          autoComplete="new-password"
          disabled={busy || clearToken}
          placeholder={settings.hasToken ? "Token configured" : "Optional for private sources"}
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />
        <p className="text-sm text-muted-foreground">
          {settings.hasToken
            ? changed
              ? "Changing the URL clears the stored token unless you enter a replacement."
              : "A token is configured. Enter a new token to replace it."
            : "Leave empty for a public source."}
        </p>
        {settings.hasToken && (
          <div className="flex items-center gap-2">
            <Checkbox
              id="marketplace-clear-token"
              checked={clearToken}
              disabled={busy}
              onCheckedChange={(checked) => {
                setClearToken(checked === true);
                if (checked === true) setToken("");
              }}
            />
            <Label htmlFor="marketplace-clear-token">Clear stored token</Label>
          </div>
        )}
      </div>
      <Button type="submit" disabled={busy || (!changed && !token.trim() && !clearToken)}>
        {busy ? "Saving…" : "Save source"}
      </Button>
    </form>
  );
}
