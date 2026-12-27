import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import type { AsyncQuestionCard } from "@agw/execution-core";
import { build } from "esbuild";
import { chromium } from "playwright";
import type {} from "./async-question-fixture";

test("Codex questions keep draft selections through updates and resolve in the same card", async (t) => {
  const artifacts = resolve(".scratch/async-question-tests");
  await mkdir(artifacts, { recursive: true });
  const profile = await mkdtemp(resolve(artifacts, "profile-"));
  const browser = await chromium.launchPersistentContext(profile, {
    headless: true,
    artifactsDir: artifacts,
  });
  t.after(async () => {
    await browser.close();
    await rm(profile, { recursive: true, force: true });
  });
  const bundle = await build({
    entryPoints: ["browser-tests/async-question-fixture.tsx"],
    bundle: true,
    write: false,
    jsx: "automatic",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  });
  const page = browser.pages()[0]!;
  page.setDefaultTimeout(5000);
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!doctype html><div id="root"></div>');
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await page.goto(`http://127.0.0.1:${address.port}`);
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  assert.ifError(errors[0]);
  const card: AsyncQuestionCard = {
    cardId: "call_123",
    sourceTurnId: "0190c7e9-19f3-7fb5-8c16-21b70989f002",
    status: "pending",
    questions: [
      { title: "收藏后在哪里显示？", options: ["只在 Favorites 显示", "两个分组都显示"] },
      { title: "保存在哪里？", options: [] },
    ],
  };
  const render = (value: AsyncQuestionCard) =>
    page.evaluate((next) => window.questions.render(next), value);
  await render(card);
  await page.getByText("两个分组都显示", { exact: true }).click();
  await page.getByRole("button", { name: "Next question" }).click();
  const submit = page.getByRole("button", { name: "Submit answers" });
  assert.equal(await submit.isDisabled(), true);
  await render(card);
  await page.getByRole("textbox", { name: "保存在哪里？" }).fill("Server");
  await submit.click();
  assert.equal(await submit.isDisabled(), true);
  const answers = ["两个分组都显示", "Server"];
  assert.deepEqual(await page.evaluate(() => window.questions.submissions), [
    { cardId: card.cardId, sourceTurnId: card.sourceTurnId, answers, cancelled: false },
  ]);
  await render({ ...card, status: "answered", answers });
  await page.getByText("Asked 2 questions").waitFor();
  assert.equal(await submit.count(), 0);
  assert.equal(await page.getByText("Server", { exact: true }).count(), 1);

  await render({ ...card, cardId: "call_456" });
  await page.getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(await page.evaluate(() => window.questions.submissions[1]), {
    cardId: "call_456",
    sourceTurnId: card.sourceTurnId,
    answers: null,
    cancelled: true,
  });
  assert.ifError(errors[0]);
});
