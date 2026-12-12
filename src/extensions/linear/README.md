# Linear server extension

Build the extension package from the `src` workspace:

```bash
pnpm --filter @agw/extension-linear build
```

The package is written to `src/extensions/linear/dist`. It contains the server assembly, its published dependencies, a root `manifest.json`, and SHA-256 checksums for the package files.

Install or update the extension while all participating Hosts are stopped. Copy `dist` as an independent directory under each Host's configured `Extensions:Directory`, then restart the Hosts and enable Linear from Web **System → Server extensions**. Keep the same package contents available to ControlPlane, DataPlane, and Standalone Hosts used by the deployment.

Enabling Linear preserves existing Agent, Project, and credential configuration.
