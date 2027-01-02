import { apiGet, apiPost, type components } from "@agw/api";

type Schemas = components["schemas"];

export type MarketplaceSettings = Schemas["MarketplaceSettings"];
export type MarketplaceInstallation = Schemas["MarketplaceInstallation"];
export type MarketplaceEntry = Schemas["MarketplaceEntry"];
export type MarketplaceVersion = Schemas["MarketplaceVersion"];
export type MarketplacePreview = Schemas["MarketplacePreview"];
export type MarketplaceAction = "install" | "upgrade" | "adopt" | "switchSource" | "uninstall";
export type MarketplaceRequest = Pick<Schemas["MarketplaceRequest"], "extensionId" | "version"> & {
  action: MarketplaceAction;
  purge?: boolean;
  confirmation?: string | null;
  confirmMigration?: boolean;
  confirmPurge?: boolean;
};
export type MarketplaceSettingsRequest = Schemas["MarketplaceSettingsRequest"];

export async function getMarketplaceSettings(): Promise<MarketplaceSettings> {
  const settings = await apiGet("/api/extensions/marketplace/settings");
  if (settings == null) throw new Error("The server returned no marketplace settings.");
  return settings;
}

export async function updateMarketplaceSettings(
  request: MarketplaceSettingsRequest,
): Promise<MarketplaceSettings> {
  const settings = await apiPost("/api/extensions/marketplace/settings", { body: request });
  if (settings == null) throw new Error("The server returned no marketplace settings.");
  return settings;
}

export async function listMarketplaceEntries(): Promise<MarketplaceEntry[]> {
  const entries = await apiGet("/api/extensions/marketplace/catalog");
  if (entries == null) throw new Error("The server returned no marketplace catalog.");
  return entries;
}

export async function listMarketplaceVersions(extensionId: string): Promise<MarketplaceVersion[]> {
  const versions = await apiGet("/api/extensions/marketplace/versions", {
    params: { query: { extensionId } },
  });
  if (versions == null) throw new Error("The server returned no marketplace versions.");
  return versions;
}

export async function previewMarketplaceOperation(
  request: MarketplaceRequest,
): Promise<MarketplacePreview> {
  const preview = await apiPost("/api/extensions/marketplace/preview", {
    body: operationBody(request),
  });
  if (preview == null) throw new Error("The server returned no marketplace preview.");
  return preview;
}

export async function executeMarketplaceOperation(
  request: MarketplaceRequest,
): Promise<MarketplaceSettings> {
  const settings = await apiPost("/api/extensions/marketplace/execute", {
    body: operationBody(request),
  });
  if (settings == null) throw new Error("The server returned no marketplace settings.");
  return settings;
}

function operationBody(request: MarketplaceRequest): Schemas["MarketplaceRequest"] {
  return {
    ...request,
    purge: request.purge ?? false,
    confirmation: request.confirmation ?? null,
    confirmMigration: request.confirmMigration ?? false,
    confirmPurge: request.confirmPurge ?? false,
  };
}
