# Client Monorepo Directory Structure

Web and Desktop are independent applications with separate Next.js route shells. They do not import, build, locate, or consume artifacts from each other; Mobile is an Expo workspace application, and reusable infrastructure and business modules live under `clients/packages`. The pnpm/Turborepo workspace is rooted at `src`, where `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, and `turbo.json` live. Extension projects live under `src/extensions`.

```text
clients/
├── web/                              # @agw/web: browser Next.js application
│   └── src/
│       └── app/                      # thin browser routes, layouts, CSS, shell composition
│           ├── login/page.tsx        # imports @agw/auth
│           ├── (app)/
│           │   ├── (agents)/        # imports @agw/agents
│           │   ├── (events)/        # imports @agw/events
│           │   ├── (interface)/chat/ # imports @agw/chat
│           │   ├── (jobs)/          # imports @agw/jobs
│           │   ├── (notifications)/ # imports @agw/notifications
│           │   ├── (overview)/      # imports @agw/observability
│           │   ├── (providers)/     # imports @agw/providers
│           │   ├── (tasks)/         # imports @agw/projects
│           │   ├── (tools)/         # imports @agw/integrations MCP UI
│           │   ├── extensions/      # imports @agw/server-extensions
│           │   ├── integrations/    # imports @agw/integrations
│           │   ├── quick-prompts/   # imports @agw/settings
│           │   ├── settings/        # imports @agw/settings
│           │   ├── skills/          # imports @agw/skills
│           │   └── user-memory/     # imports @agw/tools
│           └── layout.tsx            # composes browser providers
│
├── desktop/                          # @agw/desktop: independent Electron application
│   ├── renderer/                     # Desktop-owned Next.js React renderer
│   │   └── src/
│   │       ├── app/                  # Desktop route shell importing @agw/* packages
│   │       └── runtime/              # Electron bridge adapter, shell, connection UI
│   └── src/
│       ├── main/                     # Electron main process
│       ├── preload/                  # whitelisted context bridge
│       └── shared/contracts/         # internal cross-process data shapes
│
├── mobile/                           # @agw/mobile: Expo Router application
│   ├── app/                          # route files and route-group layouts
│   ├── src/features/                 # Mobile-owned screens, state, and adapters
│   ├── src/components/               # React Native UI primitives
│   └── tests/                        # Jest Expo and React Native tests
│
├── packages/
│   ├── http-client/                  # HTTP primitives, response parsing, transport errors
│   ├── api/                          # generated OpenAPI types and typed API runtime
│   ├── execution-types/              # dependency-free execution protocol, interaction, and traffic types
│   ├── execution-core/               # platform-neutral execution protocol and message helpers
│   ├── extension-sdk/                # Desktop extension API types, RPC protocol, and SDK runtime
│   ├── chat-core/                    # React Native-safe message and attachment helpers
│   ├── projects-core/                # platform-neutral project, task, and file clients
│   ├── components/                   # shared React UI and design tokens
│   │   └── src/
│   │       ├── ui-web/
│   │       │   └── shadcn/
│   │       └── ui-tokens/
│   ├── auth/                         # authentication state and Web UI
│   ├── agents/                       # Agents and Agentflows
│   ├── code-view/                    # Monaco editor, status bar and diff viewer, loaded on first display
│   ├── projects/                     # Projects, tasks, histories, and file explorer
│   ├── chat-runtime/                 # platform-neutral SignalR, session/activity, Conversation state, ChatHttpClient, Token usage
│   ├── chat/                         # shared Web/Desktop DOM Chat renderer
│   ├── chat-native/                  # React Native Chat host, Composer, and Context History
│   ├── providers/                    # Providers and models
│   ├── integrations/                 # plugins, connections, shared capabilities
│   ├── events/                       # Event Center UI
│   ├── notifications/                # Notification Center UI
│   ├── server-extensions/            # Server extensions management UI
│   ├── jobs/                         # scheduled jobs and logs
│   ├── skills/                       # skill management
│   ├── tools/                        # Tool and ToolBlock management
│   ├── observability/                # dashboard and traces
│   ├── settings/                     # Server and account settings
│   └── test-harness/                 # shared DOM and local HTTP server test utilities
│
├── tools/
│   └── scripts/
│       └── check-client-boundaries.mjs # manifest-level boundaries, then runs dependency-cruiser
├── .dependency-cruiser.cjs           # import-level boundaries between workspaces
├── .oxlintrc.json                    # shared lint configuration
├── .oxfmtrc.json                     # shared formatter configuration
├── tsconfig.json
└── tsconfig.react.json
```

Domain packages use this shape as needed:

```text
packages/<domain>/
├── src/
│   ├── schemas/          # optional validation schemas
│   ├── types/            # domain-owned TypeScript types
│   ├── lib/              # platform-neutral pure TypeScript helpers
│   ├── hooks/            # reusable React hooks
│   ├── services/         # application workflows and business coordination
│   ├── adapters/         # optional platform boundaries
│   ├── state/            # domain state stores
│   ├── ui-web/           # React pages/components shared by Web and Electron
│   │   ├── pages/
│   │   └── components/
│   └── index.ts          # public package surface
├── package.json
└── tsconfig.json
```

Rules:

- `web/src/app` imports public `@agw/*` package entry points; business implementations do not live in Web.
- Packages never import `@agw/web`, `web/src`, or Web's `@/` alias.
- Web and Desktop never import, locate, build, or depend on each other; both resolve workspace dependencies through root `packages`.
- `desktop/renderer` is part of `@agw/desktop`, not a separate workspace package. It imports public `@agw/*` package entry points through its own route shell.
- Desktop builds and packages its own static renderer export. No root tool assembles Desktop from Web artifacts.
- Electron bridge contracts remain internal to `desktop/src/shared/contracts`; business packages do not depend on them.
- Mobile is a workspace package and uses the same root install and Turborepo tasks. It consumes `@agw/chat-native` as its Chat host alongside React Native-safe packages such as `@agw/api`, `@agw/execution-core`, and `@agw/projects-core`. Only `@agw/chat-native` owns Mobile's transitive `@agw/chat-core`/`@agw/chat-runtime` dependencies; Mobile never imports them directly, Web/Desktop applications, or Web UI barrels.
- Mobile native `android/` and `ios/` projects are Expo CNG output and are not hand-maintained.
