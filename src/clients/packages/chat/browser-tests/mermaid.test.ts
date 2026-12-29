import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import type {} from "./conversation-image-files-fixture";

test("conversation diagrams stream, preview and recover from invalid input", async (t) => {
  const artifactsDir = resolve(".scratch/mermaid");
  await mkdir(artifactsDir, { recursive: true });
  const profile = await mkdtemp(resolve(artifactsDir, "profile-"));
  const bundle = await build({
    entryPoints: ["browser-tests/conversation-image-files-fixture.tsx"],
    bundle: true,
    write: false,
    jsx: "automatic",
    format: "esm",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  const css = await build({ entryPoints: ["src/image-preview.css"], bundle: true, write: false });
  const library = "/mermaid/dist/mermaid.min.js";
  const files = new Map([
    ["/fixture.js", bundle.outputFiles[0].text],
    [library, await readFile(new URL(import.meta.resolve("mermaid/dist/mermaid.min.js")), "utf8")],
    [
      "/mermaid-frame.js",
      await readFile("src/ui-web/components/message/renders/mermaid-frame.js", "utf8"),
    ],
  ]);
  const server = createServer((request, response) => {
    const file = files.get(request.url!);
    if (file) response.writeHead(200, { "Content-Type": "text/javascript" }).end(file);
    else if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html" }).end(
        `<!doctype html><style>${css.outputFiles[0].text}
         :root { --background: white } .dark { --background: black }</style>
         <div id="root"></div><script type="module" src="/fixture.js"></script>`,
      );
    } else response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const browser = await chromium.launchPersistentContext(profile, { headless: true, artifactsDir });
  t.after(async () => {
    await browser.close();
    server.close();
    await rm(profile, { recursive: true, force: true });
  });
  await browser.grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const renderer of ["md-card", "tiptap"] as const) {
    await t.test(renderer, async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      const errors: Error[] = [];
      const requests: string[] = [];
      page.on("pageerror", (error) => errors.push(error));
      page.on("request", (request) => requests.push(request.url()));
      await page.goto(origin);
      const source = "flowchart LR\n  A[用户] --> B[图表]";
      const partial = "~~~Mermaid title=example\n" + source + "\n";
      const complete = partial + "~~~";
      const update = (text: string) =>
        page.evaluate((value) => window.conversationImageFilesFixture.updateMarkdown(value), text);
      await page.evaluate(
        ({ renderer, markdown }) => {
          window.conversationImageFilesFixture.mount({
            apiBaseUrl: location.origin,
            apiToken: "",
            projectId: "",
            serverId: "",
            directories: [],
            markdown,
            renderer,
          });
        },
        { renderer, markdown: partial },
      );
      const block = page.locator(".msg-content-md-code-block").first();
      await block.locator("pre").waitFor();
      for (const [label, code] of [
        ["Empty", "~~~mermaid\n   \n~~~"],
        ["Other language", "~~~mermaid-js\nA-->B\n~~~"],
        ["Short fence", "~~~~mermaid\nA-->B\n~~~"],
      ]) {
        await update(label + "\n\n" + code);
        await page.getByText(label, { exact: true }).waitFor();
        assert.equal(await block.locator("pre").count(), 1);
        assert.equal(await block.locator('[role="status"]').count(), 0);
      }
      assert.equal(requests.includes(origin + library), false);
      assert.equal(await page.locator("iframe").count(), 0);
      await update(partial);
      await block.getByText(/用户/).waitFor();
      await update(complete);
      const image = block.locator("img");
      await image.waitFor();
      const first = await image.getAttribute("src");
      assert.ok(first && first.startsWith("data:image/svg+xml"));
      assert.match(decodeURIComponent(first), /用户/);
      assert.equal(await page.locator("iframe").getAttribute("sandbox"), "allow-scripts");
      await block.getByRole("button", { name: "Copy code" }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
      await block.getByRole("button", { name: "Show source" }).click();
      await update(complete + "\n\nMore text");
      await page.getByText("More text").waitFor();
      assert.equal(await block.locator("pre code").textContent(), source + "\n");
      await block.getByRole("button", { name: "Show diagram" }).click();
      assert.equal(await image.getAttribute("src"), first);
      await image.press("Enter");
      const preview = page.locator('[data-slot="image-preview"]');
      await preview.getByRole("button", { name: "Zoom in" }).click();
      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "detached" });
      assert.ok(await image.evaluate((el) => el === document.activeElement));
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await page.waitForFunction(() => {
        const src = document.querySelector("img")?.src;
        return src && decodeURIComponent(src).includes("background-color: black");
      });
      await update(
        "~~~mermaid\nflowchart LR\n A[\n~~~\n\n~~~mermaid\nsequenceDiagram\nA->>B: Hello\n~~~",
      );
      await block.getByText(/Invalid Mermaid diagram/).waitFor();
      assert.match(await block.locator("pre").innerText(), /A\[/);
      const second = page.locator(".msg-content-md-code-block").nth(1).locator("img");
      assert.match(decodeURIComponent((await second.getAttribute("src"))!), /Hello/);
      await update("> ~~~mermaid\n> flowchart LR\n> A --> B\n> ~~~");
      await page.locator("blockquote img").waitFor();
      await update(
        [
          "~~~mermaid",
          '%%{init: {"securityLevel":"loose","themeCSS":"#injected-test{}"}}%%',
          "flowchart LR",
          "A[Start] --> B[Finish]",
          'click A "https://example.invalid/link"',
          "~~~",
        ].join("\n"),
      );
      await page.locator(".agw-prose > .msg-content-md-code-block img").waitFor();
      const safe = decodeURIComponent((await image.getAttribute("src"))!);
      assert.match(safe, /Start/);
      assert.doesNotMatch(safe, /#injected-test/);
      assert.equal(await page.locator(".agw-prose a").count(), 0);
      assert.equal(
        await page
          .locator("iframe")
          .evaluate((frame) => (frame as HTMLIFrameElement).contentDocument),
        null,
      );
      assert.equal(await page.locator("#root svg[id^=chat-mermaid]").count(), 0);
      assert.equal(requests.filter((url) => url === origin + library).length, 1);
      assert.ok(requests.every((url) => url.startsWith(origin + "/")));
      assert.deepEqual(errors, []);
      await page.close();
    });
  }
});
