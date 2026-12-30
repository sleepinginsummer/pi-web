import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import React from "react";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "localStorage", "getComputedStyle"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: window[name] });
}
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith(".css") ? { format: "module", shortCircuit: true, source: "" } : nextLoad(url, context);
  },
});
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { MarkdownBody } = await jiti.import("./MarkdownBody.tsx");
const { FileViewer } = await jiti.import("./FileViewer.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

test("Markdown fixture opens in preview with heading, HTML and math", async (t) => {
  t.after(cleanup);
  const content = "# 文件预览夹具\n\n<kbd>File Enter</kbd>\n\n$x^2$\n";
  t.mock.method(globalThis, "fetch", async url => {
    if (url.startsWith("/api/git/")) return Response.json({ supported: false });
    if (url !== "/api/files/C%3A/project/preview.md?type=read") return Response.json({ error: `Unexpected URL ${url}` }, { status: 404 });
    return Response.json({ content, language: "markdown", size: Buffer.byteLength(content), truncated: false });
  });
  function Chat() {
    const cwd = "C:\\project";
    const [filePath, openFile] = React.useState(null);
    const [initialState, onStateChange] = React.useState();
    return React.createElement(React.Fragment, null,
      React.createElement(MarkdownBody, { cwd, onOpenFile: openFile }, "公式性能夹具 $x^2$\n\n```math\ny^2\n```\n\n\\(z^2\\)\n\n<kbd>Enter</kbd>\n\n[性能文件](preview.md)"),
      filePath && React.createElement(FileViewer, { filePath, cwd, initialState, onStateChange, watchEnabled: false }));
  }
  const { container, getByRole } = render(React.createElement(React.StrictMode, null, React.createElement(I18nProvider, null,
    React.createElement(Chat))));
  await waitFor(() => assert.equal(container.querySelector("kbd")?.textContent, "Enter"));
  fireEvent.click(getByRole("link", { name: "性能文件" }));
  await waitFor(() => {
    const preview = container.querySelector(".markdown-file-preview");
    assert.equal(preview?.querySelector("h1")?.textContent, "文件预览夹具");
    assert.equal(preview.querySelector("kbd")?.textContent, "File Enter");
    assert.ok(preview.querySelector(".katex"));
  });
});
