"use client";

import * as React from "react";
import Link from "next/link";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";

import {
  BASE_FONT_SIZES,
  CHAT_FONT_SIZES,
  CODE_FONT_SIZES,
  DEFAULT_APPEARANCE,
  DEFAULT_MODE,
  DEFAULT_THEME_ID,
  resolveFontSizes,
} from "@desktop/shared/appearance";
import type { AppearanceMode, AppearanceSettings } from "@desktop/shared/contracts";
import { Button, Card, CardContent, cn, Label } from "@agw/components";
import { type AvailableTheme, DEFAULT_THEME_TITLE } from "./resolve-theme";

const FOLLOW = "follow";

const MODES: readonly { mode: AppearanceMode; title: string }[] = [
  { mode: "system", title: "System" },
  { mode: "light", title: "Light" },
  { mode: "dark", title: "Dark" },
];

/** 缩略图中的一个窗口：侧栏与两行文字。One window in a thumbnail: a sidebar and two text lines. */
function ModePreview({ kind }: { kind: "light" | "dark" }) {
  return (
    <span className="agw-mode-preview" data-mode={kind}>
      <span className="agw-mode-preview-sidebar" />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="agw-mode-preview-line" />
        <span className="agw-mode-preview-line w-2/3" />
      </span>
    </span>
  );
}

function ModeButton({
  mode,
  title,
  selected,
  onSelect,
}: {
  mode: AppearanceMode;
  title: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="agw-mode-button group grid h-auto gap-1.5 p-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
      aria-label={`${title} mode`}
      aria-pressed={selected}
      data-appearance-mode={mode}
      onClick={onSelect}
    >
      <span
        className={cn(
          "agw-mode-frame flex h-16 w-28 overflow-hidden rounded-lg border-2 transition-colors",
          selected ? "border-primary" : "border-border group-hover:border-muted-foreground/40",
        )}
      >
        {mode === "dark" ? null : <ModePreview kind="light" />}
        {mode === "light" ? null : <ModePreview kind="dark" />}
      </span>
      <span className={selected ? "font-medium text-foreground" : "text-muted-foreground"}>
        {title}
      </span>
    </Button>
  );
}

type SizeFieldProps = {
  id: string;
  label: string;
  description: string;
  value: string;
  sizes: readonly number[];
  followText?: string;
  resetLabel: string;
  onChange: (value: string) => void;
  onReset: () => void;
};

function SizeField({
  id,
  label,
  description,
  value,
  sizes,
  followText,
  resetLabel,
  onChange,
  onReset,
}: SizeFieldProps) {
  return (
    <div className="agw-settings-field agw-font-size-field">
      <Label htmlFor={id}>{label}</Label>
      <div className="agw-settings-controls">
        <select
          id={id}
          className="agw-settings-select"
          value={value}
          aria-describedby={`${id}-description`}
          onChange={(event) => onChange(event.target.value)}
        >
          {followText ? <option value={FOLLOW}>{followText}</option> : null}
          {sizes.map((size) => (
            <option key={size} value={String(size)}>
              {size} px
            </option>
          ))}
        </select>
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          aria-label={resetLabel}
          title={resetLabel}
          onClick={onReset}
        >
          <RotateCcw />
        </Button>
      </div>
      <p id={`${id}-description`} className="agw-field-description">
        {description}
      </p>
    </div>
  );
}

const nullableSize = (value: string): number | null => (value === FOLLOW ? null : Number(value));

export function AppearanceSettingsForm({
  appearance,
  themes,
  manageThemesHref,
  save,
}: {
  /** `mode` 为有效 Mode。`mode` holds the effective mode. */
  appearance: AppearanceSettings;
  themes: readonly AvailableTheme[];
  manageThemesHref: string;
  save: (next: AppearanceSettings) => Promise<void>;
}) {
  const [value, setValue] = React.useState(appearance);
  const savedRef = React.useRef(appearance);
  savedRef.current = appearance;

  React.useEffect(() => {
    setValue(appearance);
  }, [appearance]);

  // 先更新本地状态再保存，保存失败时回到 appearance 属性。
  // Update the local state, then save; a failed save returns to the appearance prop.
  const apply = async (next: AppearanceSettings) => {
    setValue(next);
    try {
      await save(next);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to save appearance settings");
      setValue(savedRef.current);
    }
  };

  const sizes = resolveFontSizes(value);
  // 选中的主题不在列表中时（extension 状态还没有到达）仍显示它的 id。
  // The selected theme stays shown by id while it is not listed (before the extension state arrives).
  const missingTheme =
    value.theme !== DEFAULT_THEME_ID && !themes.some((theme) => theme.id === value.theme);
  const hasCssThemes = themes.some(({ theme }) => theme.format === "css");

  return (
    <div className="agw-appearance-form">
      <Card className="agw-visual-style gap-0 p-4 shadow-none">
        <CardContent className="agw-settings-fields px-0">
          <h2 className="text-sm font-semibold">Visual style</h2>
          <div className="agw-settings-field">
            <p className="text-sm font-medium" id="appearance-mode-label">
              Mode
            </p>
            <div
              className="agw-mode-options flex flex-wrap gap-2"
              role="group"
              aria-labelledby="appearance-mode-label"
            >
              {MODES.map(({ mode, title }) => (
                <ModeButton
                  key={mode}
                  mode={mode}
                  title={title}
                  selected={value.mode === mode}
                  onSelect={() => void apply({ ...value, mode })}
                />
              ))}
            </div>
          </div>
          <div className="agw-settings-field agw-theme-field">
            <Label htmlFor="appearance-theme">Theme</Label>
            <div className="agw-settings-controls">
              <select
                id="appearance-theme"
                className="agw-settings-select agw-theme-select"
                aria-describedby={hasCssThemes ? "appearance-css-description" : undefined}
                value={value.theme}
                onChange={(event) => void apply({ ...value, theme: event.target.value })}
              >
                <option value={DEFAULT_THEME_ID}>{DEFAULT_THEME_TITLE}</option>
                {themes.map(({ id, label, theme }) => (
                  <option key={id} value={id}>
                    {label}
                    {theme.format === "css" ? " (CSS)" : ""}
                  </option>
                ))}
                {missingTheme ? <option value={value.theme}>{value.theme}</option> : null}
              </select>
              <Button type="button" size="sm" variant="outline" asChild>
                <Link href={manageThemesHref}>Manage</Link>
              </Button>
            </div>
            {hasCssThemes ? (
              <p id="appearance-css-description" className="agw-field-description">
                CSS themes can move or hide controls. To restore the default theme, choose Reload
                without extensions from the tray menu.
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card className="agw-font-sizes gap-0 p-4 shadow-none">
        <CardContent className="agw-settings-fields px-0">
          <h2 className="text-sm font-semibold">Font sizes</h2>
          <SizeField
            id="appearance-base-font-size"
            label="Base font size"
            description="Scales the Desktop interface."
            value={String(value.baseFontSize)}
            sizes={BASE_FONT_SIZES}
            resetLabel="Reset base font size"
            onChange={(next) => void apply({ ...value, baseFontSize: Number(next) })}
            onReset={() => void apply({ ...value, baseFontSize: DEFAULT_APPEARANCE.baseFontSize })}
          />
          <SizeField
            id="appearance-chat-font-size"
            label="Chat font size"
            description="Used by Chat messages."
            value={value.chatFontSize === null ? FOLLOW : String(value.chatFontSize)}
            sizes={CHAT_FONT_SIZES}
            followText={`Follow base size (${sizes.chat} px)`}
            resetLabel="Reset chat font size"
            onChange={(next) => void apply({ ...value, chatFontSize: nullableSize(next) })}
            onReset={() => void apply({ ...value, chatFontSize: null })}
          />
          <SizeField
            id="appearance-code-font-size"
            label="Code font size"
            description="Used by Source in the Files view."
            value={value.codeFontSize === null ? FOLLOW : String(value.codeFontSize)}
            sizes={CODE_FONT_SIZES}
            followText={`Follow base size (${sizes.code} px)`}
            resetLabel="Reset code font size"
            onChange={(next) => void apply({ ...value, codeFontSize: nullableSize(next) })}
            onReset={() => void apply({ ...value, codeFontSize: null })}
          />
        </CardContent>
      </Card>

      <Card className="agw-chat-preview gap-2 p-4 shadow-none">
        <p className="agw-section-label">Chat preview</p>
        <div className="agw-prose" data-density="compact" data-appearance-preview="compact">
          <h3>Heading</h3>
          <p>
            Body text with <code>inline code</code> in a Chat message.
          </p>
          <ul>
            <li>First item</li>
            <li>Second item</li>
          </ul>
        </div>
      </Card>

      <div className="agw-settings-actions">
        <Button
          type="button"
          variant="outline"
          onClick={() => void apply({ ...DEFAULT_APPEARANCE, mode: DEFAULT_MODE })}
        >
          <RotateCcw className="h-4 w-4" />
          Reset all
        </Button>
      </div>
    </div>
  );
}
