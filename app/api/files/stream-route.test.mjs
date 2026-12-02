import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./[...path]/route.ts", import.meta.url), "utf8");
const start = source.indexOf("function streamFile");
const end = source.indexOf("function escapeHtml", start);
assert.notEqual(start, -1, "streamFile not found");
assert.notEqual(end, -1, "streamFile end not found");
const streamBlock = source.slice(start, end);

test("streamed responses are not content-type sniffable", () => {
  assert.match(streamBlock, /"X-Content-Type-Options": "nosniff"/);
});

test("inline SVG is served with a script-blocking content security policy", () => {
  // SVG is the only inline preview type a browser executes as a document, so
  // it must never be able to run script in the Pi Web origin.
  assert.match(streamBlock, /contentType === "image\/svg\+xml"/);
  assert.match(streamBlock, /Content-Security-Policy/);
  assert.match(streamBlock, /default-src 'none'/);
  assert.match(streamBlock, /style-src 'unsafe-inline'/);
  assert.ok(streamBlock.includes("frameAncestorsDirective()"), "预览应复用配置后的嵌入来源策略");
});

test("served HTML stays in a sandboxed opaque origin", () => {
  // HTML is the other inline preview type a browser executes as a document.
  // The sandbox has to hold even when the file is opened as a top-level tab,
  // so page script can never reach Pi Web's session.
  assert.match(streamBlock, /contentType\.startsWith\("text\/html"\)/);
  assert.match(streamBlock, /sandbox allow-scripts/);
  assert.ok(!/sandbox[^\r\n]*allow-same-origin/.test(streamBlock), "HTML 文档必须保留不透明来源");
});

test("the restrictive headers are applied to every streamFile response shape", () => {
  // The header object is shared by the full-body, 416, and 206 paths.
  const headerObject = streamBlock.indexOf("const headers");
  const firstReturn = streamBlock.indexOf("createFileBodyStream", headerObject);
  assert.ok(headerObject !== -1 && firstReturn > headerObject, "headers must be built before any response");
});
