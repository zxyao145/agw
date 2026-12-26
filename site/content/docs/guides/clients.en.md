---
title: "Web, Desktop, and Mobile"
description: "Choose a client, connect to the right Server, and manage conversations."
weight: 110
lastmod: 2026-12-26
translationKey: docs/guides/clients
---

Prerequisite: an initialized Server. Clients do not replace the Server-side model, file, or execution environment.

| Client | Connection | Use case |
| --- | --- | --- |
| Web | Session Cookie from the administrator password or a third-party account; same-origin APIs | Browser management and chat |
| Desktop | API Key, entered manually or issued by third-party sign-in; multiple Server profiles | Local or remote daily workspace |
| Mobile | API Key, entered manually; multiple Server profiles | Conversations and project access on mobile |

## Connect

1. For Web, open the Server URL, or port `3001` during source development.
2. Desktop Full can use its bundled Server. In Client, open **Settings → Servers**, click **+** (Add remote Server), and enter **Name**, **Server URL**, and **API token**. A remote `http://` URL requires ticking a consent box acknowledging that the API token and traffic cross the network unencrypted.
3. Configure Mobile with a Server URL reachable from the device and an API Key. Device localhost usually is not your development computer. Create the API Key in Web under **Settings → Server access**. Deleting a Mobile profile does not revoke its API Key on the Server; revoke it in Web.
4. Start a short conversation and verify the target Server, Project, and history.

Desktop centers on Chat; Projects and other administration routes live in Settings. Its workspace combines a Ribbon (`Conversations`, `Files`, `Jobs`, `Events`, `Notifications`, and extension entries), a collapsible left sidebar, and Main Workspace tabs (`Cmd/Ctrl+W` closes the active tab, `Ctrl+Tab` and `Ctrl+Shift+Tab` switch tabs), plus a per-Project **Floating Chat** panel.

Desktop manages themes under **Settings → Appearance** (Light, Dark, System, and installed theme extensions) and extensions under **Settings → Extensions**. See [Use extensions]({{< relref "/docs/guides/extensions" >}}) for bundled extensions and the marketplace.

Each Server profile uses an isolated cache. Changing its URL or API Key discards the old connection’s cache so data from different Servers does not get mixed.

![AGW Desktop chat: select a Project and Agent, then enter a message.](/images/screenshots/desktop-chat.png)
{caption="AGW Desktop chat: select a Project and Agent, then enter a message."}

## Where to find features

Web and Desktop organize the same features differently:

| Feature | Web navigation | Desktop |
| --- | --- | --- |
| Conversations | Projects → Chat | Main window |
| Projects | Projects → Projects | Title bar, or Settings → Projects |
| Jobs | Projects → Jobs | Ribbon → Jobs |
| Agents, Agentflows | Agent & Flow | Settings → Agents, Agentflows |
| Models | Model & Provider → Providers, Models | Settings → Providers, Models |
| User memory, Skills, MCP, integrations | Capabilities | Settings → Capabilities |
| Tool catalog and question channels | Choose tools in the agent or Project form | Settings → Capabilities → Tools |
| Usage and traces | Overview → Dashboard, Trace | Settings → Overview, Trace |
| Events and notifications | Activity | Ribbon |
| API Keys, administrator password | System → Settings | Managed in Web |
| Server extensions | System → Server extensions (administrators) | Managed in Web |

See [Shortcuts]({{< relref "/docs/reference/shortcuts" >}}) for common keys.

## Third-party account sign-in

When Server has identity providers enabled, the Web sign-in page shows account buttons and returns you to the page you requested. Desktop shows “Sign in with …” in the Server profile; the system browser completes authentication and Desktop receives its API Key without any manual paste. The same place offers “Sign out” to revoke that API Key. When the built-in local Server profile is in third-party sign-in mode without a usable API Key, such as after signing out or expiry, it also shows “Use local administrator”.

Mobile has no third-party sign-in and uses an API Key entered manually. Each third-party account is a separate user whose data stays apart from the administrator account. See [Configuration and authentication]({{< relref "/docs/operations/configuration" >}}) for setup and [Third-party account sign-in]({{< relref "/docs/features/oidc-login" >}}) for behavior.

## Runtime differences

Desktop renderer uses its own port `3000` and does not require the Web development server. Full's Server daemon continues after the desktop window closes; closing minimizes to the tray by default.

Mobile uses Expo with native projects generated through CNG. These docs provide the [source-development path]({{< relref "/docs/development/setup" >}}), without assuming an app-store package exists. Use HTTPS for remote access and ensure the proxy supports execution WebSockets.

## Implementation and references

- [Desktop](https://github.com/zxyao145/agw/blob/main/src/clients/desktop/README.md)
- [Mobile](https://github.com/zxyao145/agw/blob/main/src/clients/mobile/README.md)
