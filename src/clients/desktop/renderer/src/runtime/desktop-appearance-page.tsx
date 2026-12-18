"use client";

import { useSearchParams } from "next/navigation";

import { Card, CardContent } from "@agw/components";
import { AppearanceSettingsForm } from "./appearance/appearance-settings-form";
import { useDesktopTheme } from "./appearance/theme-provider";
import { buildSettingsHref, getDesktopChatReturnHref } from "./components/app-shell-routing";

export function DesktopAppearancePage() {
  const { appearance, themes, saveAppearance } = useDesktopTheme();
  const returnTo = useSearchParams().get("returnTo");

  return (
    <div className="agw-settings-page agw-appearance-page">
      <div className="agw-settings-header">
        <p className="agw-section-label">Appearance</p>
        <h1 className="agw-page-title">Theme and font sizes</h1>
        <p className="agw-page-description">
          Choose the mode, theme and text sizes used across Desktop, Chat and documents.
        </p>
      </div>
      {appearance ? (
        <AppearanceSettingsForm
          appearance={appearance}
          themes={themes}
          manageThemesHref={buildSettingsHref(
            "/extensions/?category=themes",
            getDesktopChatReturnHref(returnTo),
          )}
          save={saveAppearance}
        />
      ) : (
        <Card className="gap-0 py-0 shadow-none">
          <CardContent className="p-4 text-sm text-muted-foreground">
            Loading Desktop settings…
          </CardContent>
        </Card>
      )}
    </div>
  );
}
