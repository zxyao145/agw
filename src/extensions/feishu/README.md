# Feishu extension

Build the extension package from the `src` workspace:

```bash
pnpm --filter @agw/extension-feishu build
```

The package is written to `src/extensions/feishu/dist`. The server host needs Node.js available as `node` because the Feishu SDK worker runs as a child process.

## Receive and answer agent questions

1. Install the Feishu package on the server and enable it from **System → Server extensions**.
2. In Desktop, enable Feishu in **Settings → Extensions**. Open **Feishu settings** and save the **App ID** and **App Secret** for a custom app that can send messages and receive `card.action.trigger` over a long connection.
3. In **Destinations**, choose **User** and enter a name and the recipient’s Open ID (`ou_…`) for this app. Each app currently supports one user and multiple group chats.
4. In **Settings → Capabilities → Tools → ask_user_question → Approval Channels**, enable the user who should receive and answer questions.

New questions arrive as interactive cards in the bot's private chat. You can answer in Feishu or in Agw, and the first valid answer resumes the conversation.
