import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApplicationForm, DestinationForm } from "./settings";

test("a new application opens with App ID and App Secret first", () => {
  const html = renderToStaticMarkup(
    createElement(ApplicationForm, {
      app: null,
      apps: [],
      busy: false,
      onSelect: () => assert.fail(),
      onSave: () => assert.fail(),
    }),
  );
  assert.match(html, /App ID.*App Secret.*Application name/s);
  assert.match(html, /type="password"/);
  assert.doesNotMatch(html, /Webhook URL/);
});

test("application actions appear above the credential fields", () => {
  const app = {
    id: "feishu",
    name: "Feishu",
    mode: "App" as const,
    openDomain: "https://open.feishu.cn",
    hasWebhookUrl: false,
    hasWebhookSecret: false,
    appId: "cli_test",
    hasAppSecret: true,
    maxUserTargets: 1,
    version: 1,
    connectionStatus: "Connected",
  };
  const html = renderToStaticMarkup(
    createElement(ApplicationForm, {
      app,
      apps: [app],
      busy: false,
      onSelect: () => assert.fail(),
      onSave: () => assert.fail(),
    }),
  );
  assert.match(
    html,
    /Save changes.*Verify credentials.*Delete application.*Add application.*App ID/s,
  );
});

test("the default destination kind follows the application user limit", () => {
  function render(userCount: number, maxUserTargets: number) {
    return renderToStaticMarkup(
      createElement(DestinationForm, {
        userCount,
        maxUserTargets,
        busy: false,
        discovered: [],
        onSave: () => assert.fail(),
      }),
    );
  }

  assert.match(render(0, 1), /Open ID/);
  assert.match(render(1, 1), /Chat ID/);
  assert.match(render(2, 1), /Chat ID/);
  assert.match(render(1, 2), /Open ID/);
});
