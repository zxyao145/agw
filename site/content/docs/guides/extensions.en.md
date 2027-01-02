---
title: "Use extensions"
description: "Install, enable, and manage Desktop and Server extensions, file viewers, and themes."
weight: 105
lastmod: 2027-01-02
translationKey: docs/guides/extensions
---

AGW supports extensions for both the Desktop workspace and the Server. Desktop extensions add local file viewers, workspace views, and themes. Server extensions add server-side APIs, event handlers, notification channels, and Skills, and can also distribute paired Desktop views.

## Desktop extensions

Desktop ships with bundled extensions enabled on first run. You can disable or uninstall any of them:

| Bundled extension | Purpose |
| --- | --- |
| **Markdown** | Opens `*.md`, `*.markdown`, and text files with **Mixed** (block editor), **Preview** (read-only rendering), and **Code** (Monaco editor with formatting), including Mermaid diagram rendering and text encoding switching |
| **Image Viewer** | Displays PNG, APNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG images with zoom, drag-to-pan, and pixel/file size details |
| **Git** | Adds a **Repositories** sidebar and **Git** main view to manage default-branch checkouts and [feature worktrees]({{< relref "/docs/guides/git-worktrees" >}}), browse branches, and inspect uncommitted changes |
| **Soft Theme** | Provides soft light and dark themes |
| **暖纸山居** | Provides light and dark themes with an ink mountain backdrop |

Install Excalidraw, Warm Minimalism Theme, [极昼冰川](https://agw-ai.dev/extensions/svalbard-fjord-theme/), [浮光掠影](https://agw-ai.dev/extensions/turrell-halo-theme/), and [漆器莳绘](https://agw-ai.dev/extensions/urushi-makie-theme/) from **Settings → Extensions → Marketplace** as needed. If you used a bundled copy of any of these extensions, install it from the marketplace after upgrading. Desktop preserves user-installed copies and extension data.

### Install and manage

Prerequisites: open AGW Desktop. Installing from a local folder or `.zip` archive does not require a remote Server connection.

1. Open **Settings → Extensions** (filter by themes to view theme extensions only).
2. Choose an installation source:
   - Search **Marketplace** by name or author. For **Desktop** extensions, choose **Install** or **Update**, review the requested permissions, and confirm installation.
   - **Folder**: select an extension directory containing `manifest.json`.
   - **`.zip` archive**: [download a Desktop extension](https://agw-ai.dev/extensions/#desktop), verify the SHA-256 checksum on its details page, and select the ZIP file.
   - Desktop automatically syncs views for combined extensions such as TaskPilot and Feishu when the connected Server enables them.
3. Enable the extension. Desktop opens a dedicated confirmation window listing all requested permissions; high-risk permissions (local file access, cloud file writes, repository operations, execution sessions, A2A, chat traffic observation, and clipboard reads) are highlighted. Review and confirm.
4. Verify the extension surface:
   - Extensions with Ribbon items or views appear in the left Ribbon or main workspace tabs.
   - File viewers appear to the right of the file name when opening matching file patterns; switch viewers there or use the **More** menu to set the default viewer for that file type.
   - Themes appear under **Settings → Appearance**, alongside System, Light, and Dark modes.

From an extension's details panel, you can **Reload**, disable, or **Uninstall** it (optionally deleting its data folder), or open the extensions and data folders. If an extension disrupts the UI, choose **Reload without extensions** from the tray menu to enter safe mode, then click **Resume extensions** on the Extensions page to resume.

## Server extensions

On a single Standalone instance, sign in as an administrator and open **Settings → Extensions → Marketplace → Server management** in Desktop or **System → Server extensions** in Web. Select **Marketplace**, choose a version and confirm installation. The extension becomes active without restarting Server. Desktop syncs any paired view. See [online management]({{< relref "/docs/operations/extensions" >}}) for private sources, upgrades and removal.

### Manual installation

Download a [Server](https://agw-ai.dev/extensions/#server) or [Desktop + Server](https://agw-ai.dev/extensions/#combined) ZIP from the Extension Marketplace or choose **Download ZIP** in Desktop. Verify the SHA-256 checksum, stop all relevant Hosts, and extract the complete archive into its own subdirectory under `Extensions:Directory` on every Host. Place `manifest.json` directly inside that subdirectory. Replace the entire subdirectory when updating.

Server extensions run inside AGW Hosts. The repository includes the following extensions.

- **Linear**: lets agents read Linear issues, projects, and comments, with optional write access. See [Integrations]({{< relref "/docs/guides/integrations" >}}).
- **TaskPilot** ([guide]({{< relref "/docs/guides/taskpilot" >}})): converts subscribed events into user-owned matters and serialized execution rounds, running an Agent or managing GitHub pull request deliveries through the user's GitHub Connection, with a paired Desktop main view.
- **Feishu** ([guide]({{< relref "/docs/guides/feishu" >}})): provides a Feishu notification channel, card actions, and account binding, with a paired Desktop settings view.

### Enable a manually installed extension

Prerequisites: an administrator has placed the extension folder on every participating Host while stopped and restarted the Hosts. See [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}) for host setup.

1. Sign in to Web as an administrator and open **System → Server extensions** (`/extensions`).
2. Check the discovered version and current Host runtime state, then enable the extension. Newly discovered extensions start disabled; enablement applies across Hosts.
3. Use the extension's capabilities:
   - Skills registered by enabled extensions are provided automatically during runtime capability composition without importing or binding them on the **Skills** page.
   - Notification channels and event handlers become available in **Events** and **Notifications**.
   - For combined extensions, wait for the Desktop view to sync, then review permissions and enable it under **Settings → Extensions**.

Disabling or removing a Server extension preserves its enablement setting, extension business tables, migration history, and data directory.

## Limitations and next steps

- Desktop extension network access is limited to approved `hostPermissions`. Check the extension details panel for recently blocked requests when troubleshooting.
- Multi-Host deployments require coordinated manual installation and restarts.
- For host installation and restart procedures, see [Server extensions and ACP hosts]({{< relref "/docs/operations/extensions" >}}).
- To build your own extension, see [Build Server and Desktop extensions]({{< relref "/docs/development/extension-sdk" >}}).

## Implementation and references

- [Desktop extension runtime](https://github.com/zxyao145/agw/blob/main/src/clients/desktop/README.md)
- [Server extension SDK](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Extensions.Sdk/README.md)
- [TaskPilot extension](https://github.com/zxyao145/agw/blob/main/src/extensions/taskpilot/README.md)
- [Feishu extension](https://github.com/zxyao145/agw/blob/main/src/extensions/feishu/README.md)
