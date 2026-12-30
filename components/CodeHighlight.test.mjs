import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import postcss from "postcss";
import React from "react";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "localStorage"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: window[name] });
}
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { cleanup, render, fireEvent, waitFor } = await import("@testing-library/react");
const { CodeBlock, cachedMermaidRenderer } = await jiti.import("./MermaidBlock.tsx");
const { FileText } = await jiti.import("./CodeHighlight.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
afterEach(cleanup);

async function checkFenceWrapping(t) {
  const style = document.createElement("style");
  const css = postcss.parse(readFileSync(new URL("../app/globals.css", import.meta.url), "utf8"));
  css.walkRules(rule => {
    if (rule.selector.includes("markdown-code-")) style.append(rule.toString());
  });
  document.head.append(style);
  t.after(() => style.remove());
  const code = "CREATE TABLE t (column_0 VARCHAR(255) NOT NULL, column_1 VARCHAR(255) NOT NULL);\n" + "x".repeat(390);
  const check = (element) => {
    const computed = window.getComputedStyle(element);
    assert.equal(computed.whiteSpace, "pre-wrap");
    assert.equal(computed.overflowWrap, "anywhere");
  };
  const fence = (isStreaming, lang = "sql") => React.createElement(I18nProvider, null,
    React.createElement(CodeBlock, { code, lang, isStreaming }));
  const { container, rerender } = render(fence(true));
  check(container.querySelector("pre"));
  rerender(fence(false));
  check(container.querySelector("pre"));
  await waitFor(() => assert.equal(container.querySelectorAll(".markdown-code-line-text").length, 2));
  container.querySelectorAll(".markdown-code-line-text").forEach(check);
  rerender(fence(false, "text"));
  assert.equal(container.querySelector("pre").textContent, code);
  check(container.querySelector("pre"));
}

test("folding a finished fence keeps its header in place in the nearest scroller", () => {
  const fence = (isStreaming) => React.createElement(I18nProvider, null,
    React.createElement("div", { style: { overflowY: "auto" } },
      React.createElement(CodeBlock, { code: "const value = 1;", lang: "ts", isStreaming })));
  const { container, rerender } = render(fence(true));
  assert.equal(container.querySelector(".markdown-code-fold"), null);
  rerender(fence(false));
  const scroller = container.firstChild;
  const button = container.querySelector(".markdown-code-fold");
  const header = container.querySelector(".markdown-code-header");
  scroller.scrollTop = 850;
  header.getBoundingClientRect = () => ({ top: button.ariaExpanded === "true" ? 30 : -570 });
  fireEvent.click(button);
  assert.equal(button.ariaExpanded, "false");
  assert.equal(scroller.scrollTop, 250);
  assert.equal(container.querySelector("pre"), null);
  assert.ok(header.querySelector(".markdown-code-action"));
  fireEvent.click(button);
  assert.equal(button.ariaExpanded, "true");
  assert.match(container.textContent, /const value = 1;/);
});

test("file text uses the path's grammar, retaining plain output for large or unknown files", async () => {
  const file = (path, text) => React.createElement(FileText, { text, path });
  const code = "const value: number = 1;";
  const { container, rerender } = render(file("C:\\work\\index.ts", code));
  await waitFor(() => {
    const keyword = container.querySelector(".token");
    assert.equal(keyword?.textContent, "const");
    assert.ok(keyword.style.color);
    assert.equal(container.querySelector(".token.builtin")?.textContent, "number");
  });
  assert.equal(container.textContent, code);
  for (const [path, text] of [["index.unknown", code], ["index.ts", "const value = 1;\n".repeat(501)]]) {
    rerender(file(path, text));
    assert.equal(container.textContent, text);
    assert.equal(container.querySelector(".token"), null);
  }
});

test("dialog fences wrap SQL and unbroken tokens before and after highlighting", checkFenceWrapping);

test("Mermaid shares in-flight work, separates themes and retries errors", async () => {
  let calls = 0;
  const cache = cachedMermaidRenderer(async (code, dark) => {
    calls++;
    if (code === "bad") throw new Error("invalid");
    return `${code}-${dark}`;
  });
  const pending = cache.get("graph", false);
  assert.equal(cache.get("graph", false), pending);
  assert.equal(await pending, "graph-false");
  assert.equal(await cache.get("graph", false), "graph-false");
  assert.equal(await cache.get("graph", true), "graph-true");
  await assert.rejects(cache.get("bad", false));
  await assert.rejects(cache.get("bad", false));
  assert.equal(calls, 4);
});
