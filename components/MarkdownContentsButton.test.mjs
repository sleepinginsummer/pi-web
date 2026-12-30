import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { readMarkdownHeadings, scrollToHeading } = await jiti.import("./MarkdownContentsButton.tsx");

test("contents use rendered headings, exclude empty labels and ignore duplicate math text", () => {
  const dom = new JSDOM(`<h2 data-heading-anchor="intro"> Intro <strong>one</strong> </h2>
    <h3 data-heading-anchor="formula"><span class="katex-mathml">x</span>x</h3>
    <h2 data-heading-anchor="intro-1">Intro one</h2><h2 data-heading-anchor="empty"><img></h2>
    <pre># Sample</pre>`);
  try {
    assert.deepEqual(readMarkdownHeadings(dom.window.document), [
      { anchor: "intro", level: 0, label: "Intro one" },
      { anchor: "formula", level: 1, label: "x" },
      { anchor: "intro-1", level: 0, label: "Intro one" },
    ]);
  } finally { dom.window.close(); }
});

test("a contents jump reveals nested details within the selected preview only", (t) => {
  const dom = new JSDOM(`<h2 data-heading-anchor="target">Elsewhere</h2>
    <main><details><details><h2 data-heading-anchor="target">Here</h2></details></details></main>`);
  const original = globalThis.CSS;
  globalThis.CSS = { escape: (value) => value };
  t.after(() => { dom.window.close(); if (original === undefined) delete globalThis.CSS; else globalThis.CSS = original; });
  const root = dom.window.document.querySelector("main");
  let called = 0;
  root.querySelector("h2").scrollIntoView = (options) => {
    assert.equal(options.block, "start");
    assert.equal(root.querySelectorAll("details[open]").length, 2);
    called++;
  };
  scrollToHeading(root, "missing");
  scrollToHeading(root, "target");
  assert.equal(called, 1);
});
