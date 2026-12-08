import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { brotliDecompressSync } from "node:zlib";
import { createJiti } from "jiti";
import { precompressStaticFiles } from "../scripts/precompress-static.mjs";

const jiti = createJiti(import.meta.url);
const { prefersBrotli, serveStaticBrotli } = await jiti.import("./static-brotli.ts");
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-brotli-"));
  mkdirSync(join(root, ".next", "static", "chunks"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("传输协商尊重禁用、权重与不明确的请求，常见浏览器编码选择 br", () => {
  for (const value of ["gzip, deflate, br, zstd", "br", "gzip;q=0.5, BR ; q=1.000", "*;q=0.5, gzip;q=0"]) assert.equal(prefersBrotli(value), true, value);
  for (const value of [null, "", "gzip", "br;q=0,gzip", "br;q=0.5,gzip;q=1", "br;q=0.5,deflate;q=1", "br;q=0.5,identity;q=1", "*;q=0,br;q=0", "br;q=2", "br;q=x", "br,br;q=0", "br;q=1;q=0"]) assert.equal(prefersBrotli(value), false, value);
});

test("预压缩只生成 JS/CSS 副本与当前构建清单，不改变原始文件", async (t) => {
  const root = fixture(t);
  const directory = join(root, ".next", "static", "chunks");
  const source = "console.log('中文资源');\n".repeat(200);
  writeFileSync(join(directory, "main.js"), source);
  writeFileSync(join(directory, "main.css"), ".page{color:red}\n".repeat(200));
  writeFileSync(join(directory, "tiny.js"), "1");
  writeFileSync(join(directory, "data.json"), source);
  const result = await precompressStaticFiles(root);
  assert.equal(result.assets, 2);
  assert.ok(result.compressedBytes < result.originalBytes);
  assert.equal(readFileSync(join(directory, "main.js"), "utf8"), source);
  assert.equal(brotliDecompressSync(readFileSync(join(directory, "main.js.br"))).toString(), source);
  assert.deepEqual(JSON.parse(readFileSync(join(root, ".next", "brotli-manifest.json"), "utf8")), { format: 1, files: ["/_next/static/chunks/main.css", "/_next/static/chunks/main.js"] });
});

test("真实 HTTP 保留编码、类型、缓存、HEAD 与304，仅接管清单里的生产资源", async (t) => {
  const root = fixture(t);
  const previousMode = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  t.after(() => { if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode; });
  const source = "console.log('原始内容');\n".repeat(200);
  const directory = join(root, ".next", "static", "chunks");
  writeFileSync(join(directory, "main.js"), source);
  writeFileSync(join(directory, "main.css"), ".page{color:red}\n".repeat(200));
  await precompressStaticFiles(root);
  const server = createServer(async (request, response) => {
    if (!await serveStaticBrotli(request, response, root)) { response.setHeader("x-fallback", "1"); response.end("original handler"); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const raw = (path, headers = {}, method = "GET") => new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port: server.address().port, path, headers: { "accept-encoding": "gzip, br", ...headers }, method }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }));
    });
    request.on("error", reject); request.end();
  });
  const asset = "/_next/static/chunks/main.js";
  const result = await raw(asset + "?v=123");
  assert.equal(result.status, 200);
  assert.equal(result.headers["content-encoding"], "br");
  assert.match(result.headers["content-type"], /javascript/);
  assert.match(result.headers["cache-control"], /immutable/);
  assert.match(result.headers.vary, /Accept-Encoding/);
  assert.equal(brotliDecompressSync(result.body).toString(), source);
  assert.match((await raw("/_next/static/chunks/main.css")).headers["content-type"], /text\/css/);
  const head = await raw(asset, {}, "HEAD");
  assert.equal(head.headers["content-encoding"], "br");
  assert.equal(head.body.length, 0);
  assert.equal((await raw(asset, { "if-none-match": result.headers.etag })).status, 304);
  for (const [path, headers, method] of [["/_next/static/chunks/missing.js", {}, "GET"], ["/api/sessions", {}, "GET"], [asset, {}, "POST"], [asset, { range: "bytes=0-10" }, "GET"], [asset, { "accept-encoding": "br;q=0,gzip" }, "GET"]]) {
    const response = await raw(path, headers, method);
    assert.equal(response.headers["x-fallback"], "1");
    assert.equal(response.headers["content-encoding"], undefined);
  }
  process.env.NODE_ENV = "development";
  assert.equal((await raw(asset)).headers["x-fallback"], "1");
});
