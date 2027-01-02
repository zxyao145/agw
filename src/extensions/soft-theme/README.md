# Soft Theme

Soft gives AGW Desktop a neutral palette with subtle gray borders, rounded corners, and blue focus indicators. The light mode uses white surfaces and the dark mode uses charcoal.

## Apply the theme

1. Enable **Soft Theme** in **Settings → Extensions**.
2. Open **Settings → Appearance** and choose **Soft**.
3. Select **Light**, **Dark**, or **System**. Open the file explorer to see the sidebar and selection colors.

## Build

The theme is defined in `themes/soft.json`. From the `src` workspace, run `pnpm --filter @agw/extension-soft-theme build` to package it in `src/extensions/soft-theme/dist`.
