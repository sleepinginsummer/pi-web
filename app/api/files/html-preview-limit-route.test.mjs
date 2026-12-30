import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-html-preview-")));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const { GET } = await jiti.import("./[...path]/route.ts");
const { HTML_PREVIEW_MAX_BYTES } = await jiti.import("../../../lib/file-types.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");
allowFileRoot(root);

function rawRequest(file) {
  return GET(new NextRequest("http://localhost/api/files/x?type=raw"), {
    params: Promise.resolve({ path: file.split(path.sep).filter(Boolean) }),
  });
}

test("a small HTML preview gets the storage polyfill injected", async () => {
  const file = path.join(root, "small.html");
  fs.writeFileSync(file, "<!doctype html><html><head><title>x</title></head><body>ok</body></html>");

  const response = await rawRequest(file);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /data-pi-web-polyfill="storage"/);
  assert.match(body, /data-pi-web-polyfill="pick"/);
  assert.match(body, /<body data-pi-l="1">ok/);
  assert.match(response.headers.get("content-security-policy"), /sandbox allow-scripts/);
  assert.doesNotMatch(response.headers.get("content-security-policy"), /allow-same-origin/);
  assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(body));
});

test("an HTML document past the preview limit streams through untouched", async () => {
  // 注入要把整份文档读进内存再拼接：超过上限的文件必须原样流式返回，
  // 否则几十 MB 的页面会同步占住事件循环。CSP 沙箱保持不变。
  const file = path.join(root, "huge.html");
  const head = Buffer.from("<!doctype html><html><head><title>big</title></head><body>");
  const padding = Buffer.alloc(HTML_PREVIEW_MAX_BYTES + 1, 0x61);
  fs.writeFileSync(file, Buffer.concat([head, padding, Buffer.from("</body></html>")]));
  const size = fs.statSync(file).size;

  const response = await rawRequest(file);
  assert.equal(response.status, 200);
  assert.equal(Number(response.headers.get("content-length")), size, "no polyfill may be injected");
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(response.headers.get("content-security-policy"), /sandbox allow-scripts/);
  await response.body.cancel();
});
