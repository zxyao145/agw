import assert from "node:assert/strict";
import test, { before } from "node:test";

import type { ThemeChangedNotification, ThemeInfo } from "../api";

const environmentReady = import("@agw/test-harness").then(({ setupDomEnvironment }) =>
  setupDomEnvironment(),
);

let theme: typeof import("./theme");

before(async () => {
  await environmentReady;
  theme = await import("./theme");
});

const OPTIONS = { extensionId: "sample" };

const jsonTheme = (kind: "light" | "dark", tokens: Record<string, string>): ThemeInfo => ({
  id: "soft-theme:soft",
  title: "Soft",
  kind,
  tokens,
});

test("applyTheme links the typography stylesheet once and marks the extension document", () => {
  theme.applyTheme(jsonTheme("light", {}), document, OPTIONS);
  theme.applyTheme(jsonTheme("dark", {}), document, OPTIONS);

  const links = document.head.querySelectorAll("link[data-agw-typography]");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.getAttribute("href"), "/__agw/typography.css");
  assert.equal(document.documentElement.dataset.agwDocument, "extension");
  assert.equal(document.documentElement.dataset.agwExtension, "sample");
});

test("JSON themes replace their inline variables and set the dark class", () => {
  const root = document.documentElement;
  theme.applyTheme(
    jsonTheme("dark", { "--background": "#212121", "--agw-font-size-base": "18px" }),
    document,
    OPTIONS,
  );
  assert.equal(root.style.getPropertyValue("--background"), "#212121");
  assert.equal(root.style.getPropertyValue("--agw-font-size-base"), "18px");
  assert.ok(root.classList.contains("dark"));
  assert.equal(root.style.colorScheme, "dark");

  theme.applyTheme(jsonTheme("light", { "--agw-font-size-base": "16px" }), document, OPTIONS);
  assert.equal(root.style.getPropertyValue("--background"), "");
  assert.equal(root.style.getPropertyValue("--agw-font-size-base"), "16px");
  assert.equal(root.classList.contains("dark"), false);
  root.style.setProperty("--page-own", "1");
  theme.applyTheme(jsonTheme("light", {}), document, OPTIONS);
  assert.equal(root.style.getPropertyValue("--page-own"), "1");
  root.style.removeProperty("--page-own");
});

test("legacy CSS theme fields are ignored by applyTheme and theme state", () => {
  const legacyTheme = { ...jsonTheme("dark", { "--background": "#111" }), cssText: ":root {}" };
  const state = theme.createThemeState(legacyTheme);
  theme.applyTheme(state.theme, document, OPTIONS);

  assert.equal("cssText" in state.theme, false);
  assert.equal(document.head.querySelectorAll("style").length, 0);
  assert.equal(document.documentElement.style.getPropertyValue("--background"), "#111");
});

test("theme changes keep JSON tokens and ignore legacy CSS style payloads", () => {
  const legacyTheme = {
    ...jsonTheme("dark", {}),
    cssText: ":root.dark { --background: #111; }",
  };
  const current = theme.createThemeState(legacyTheme);
  const change: ThemeChangedNotification = {
    theme: jsonTheme("light", { "--background": "#fff" }),
    style: { operation: "replace", styleId: "b", cssText: ":root {}" },
  };

  assert.deepEqual(theme.mergeThemeChange(current, change), {
    theme: jsonTheme("light", { "--background": "#fff" }),
  });
});
