import assert from "node:assert/strict";
import test from "node:test";

import type { ServerExtensionStatus } from "../services/server-extensions";
import type { MarketplaceEntry, MarketplaceInstallation } from "../services/server-marketplace";
import {
  filterMarketplaceEntries,
  isManagedInstallation,
  isPendingInstallation,
  marketplaceAction,
  marketplaceTargets,
  requiresCurrentVersion,
} from "./marketplace-model";

const entry: MarketplaceEntry = {
  id: "one",
  slug: "one",
  displayName: "Task Pilot",
  description: "Manage tasks",
  author: "Agw",
  version: "2.0.0",
  targets: 3,
  types: ["tools"],
};
const installation: MarketplaceInstallation = {
  id: "one",
  version: "1.0.0",
  sha256: "hash",
  source: "https://example.com/index.json",
  state: "installed",
  error: null,
};
const status: ServerExtensionStatus = {
  id: "one",
  name: "one",
  displayName: "Task Pilot",
  targets: 3,
  currentVersion: "1.0.0",
  isEnabled: true,
  settingsVersion: 1,
  state: "Active",
  activeInvocations: 0,
  activeLeases: 0,
};

test("filters marketplace entries by name, type, and target", () => {
  assert.deepEqual(filterMarketplaceEntries([entry], "pilot", "tools", "3"), [entry]);
  assert.deepEqual(filterMarketplaceEntries([entry], "pilot", "views", "2"), []);
  assert.deepEqual(filterMarketplaceEntries([entry], "pilot", "tools", "1"), []);
  assert.equal(marketplaceTargets(3), "Server + Desktop");
});

test("chooses operations using the current version and source", () => {
  const source = installation.source;
  assert.equal(marketplaceAction("2.0.0", undefined, undefined, source), "install");
  assert.equal(marketplaceAction("1.0.0", undefined, status, source), "adopt");
  assert.equal(marketplaceAction("2.0.0", undefined, status, source), null);
  assert.equal(marketplaceAction("2.0.0", installation, status, source), "upgrade");
  assert.equal(marketplaceAction("1.0.0", installation, status, "another"), "switchSource");
  assert.equal(marketplaceAction("2.0.0", installation, status, "another"), null);
  assert.equal(marketplaceAction("0.9.0", installation, status, source), null);
  assert.equal(isManagedInstallation({ ...installation, state: "retained" }), false);
  assert.equal(
    marketplaceAction("1.0.0", { ...installation, state: "retained" }, undefined, "another"),
    "switchSource",
  );
  assert.equal(
    marketplaceAction("1.0.0", { ...installation, state: "failed" }, undefined, source),
    "upgrade",
  );
  assert.equal(marketplaceAction("1.0.0", installation, undefined, source), "upgrade");
  assert.equal(marketplaceAction("2.0.0", installation, undefined, source), "upgrade");
  assert.equal(marketplaceAction("0.9.0", installation, undefined, source), null);
  assert.equal(
    marketplaceAction("0.9.0", { ...installation, state: "failed" }, undefined, source),
    null,
  );
  assert.equal(
    marketplaceAction("2.0.0", { ...installation, state: "retained" }, undefined, source),
    "install",
  );
  assert.equal(
    marketplaceAction("2.0.0", { ...installation, state: "uninstalled" }, undefined, source),
    "install",
  );
  assert.equal(
    marketplaceAction("1.0.0", { ...installation, state: "purgeFailed" }, undefined, source),
    null,
  );
  assert.equal(
    marketplaceAction(
      "2.0.0",
      { ...installation, version: "2.0.0", state: "failed" },
      status,
      source,
    ),
    "upgrade",
  );
  assert.equal(
    marketplaceAction(
      "1.0.0",
      { ...installation, version: "2.0.0", state: "failed" },
      status,
      source,
    ),
    null,
  );
  assert.equal(
    requiresCurrentVersion({ ...installation, state: "retained" }, undefined, "another"),
    true,
  );
  assert.equal(requiresCurrentVersion(undefined, status, source), true);
  assert.equal(isPendingInstallation({ ...installation, state: "upgrading" }), true);
  assert.equal(
    marketplaceAction("2.0.0", { ...installation, state: "upgrading" }, status, source),
    null,
  );
});
