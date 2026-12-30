import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import { HeadingFolds } from "./heading-folds";
import { collectTextRuns } from "./preview-search";

function section() {
  const { document } = new JSDOM(`<article>
    <h1 id="top"><button data-heading-toggle></button>Top</h1>
    <p>Text</p>
    <h2 id="inner"><button data-heading-toggle></button>Inner</h2>
    <details><summary>Name</summary><p id="target">Match</p></details>
    <h2 id="peer">Peer</h2>
    <h1 id="end"><button data-heading-toggle></button>End</h1>
    <blockquote><h2>Nested</h2></blockquote>
    <section data-footnotes>Footnotes</section>
  </article>`).window;
  return document.querySelector("article")!;
}

test("folds preserve child state, stop at peers and leave footnotes visible", () => {
  const article = section();
  const folds = new HeadingFolds(new Set());
  folds.apply(article);
  folds.toggle("inner");
  assert.equal(article.querySelector("details")!.hidden, true);
  assert.equal(article.querySelector<HTMLElement>("#peer")!.hidden, false);
  folds.toggle("top");
  assert.equal(article.querySelector("#top button")!.getAttribute("aria-expanded"), "false");
  assert.equal(article.querySelector<HTMLElement>("#inner")!.hidden, true);
  folds.toggle("top");
  assert.equal(article.querySelector("details")!.hidden, true);
  folds.toggle("end");
  assert.equal(article.querySelector("blockquote")!.hidden, true);
  assert.equal(article.querySelector("section")!.hidden, false);
});

test("restored folds keep hidden search text and expand only the ancestors of a match", () => {
  const ids = new Set(["top", "inner", "end", "removed"]);
  const folds = new HeadingFolds(ids);
  const article = section();
  folds.apply(article);
  assert.equal(ids.has("removed"), false);
  assert.ok(collectTextRuns(article).some((run) => run.text === "Match"));
  folds.revealElement(article.querySelector("#target")!);
  assert.equal(article.querySelector("details")!.open, true);
  assert.equal(article.querySelector("details")!.hidden, false);
  assert.deepEqual([...ids], ["end"]);
  const reopened = section();
  new HeadingFolds(ids).apply(reopened);
  assert.equal(reopened.querySelector("blockquote")!.hidden, true);
});

test("search excludes embedded PDF text and controls", () => {
  const article = section();
  article.querySelector("p")!.innerHTML = 'Before<span class="media-embed">PDF<br>Next</span>After';
  assert.ok(collectTextRuns(article).some((run) => run.text === "BeforeAfter"));
});
