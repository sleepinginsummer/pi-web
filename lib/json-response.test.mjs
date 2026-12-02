import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { jsonResponse } = await createJiti(import.meta.url).import("./json-response.ts");

test("大 JSON 即使接受 gzip 也保持路由正文可解析，由 Next.js 负责 HTTP 压缩", async () => {
  const data = { messages: ["会话正文".repeat(500)] };
  const response = jsonResponse(new Request("http://localhost/api/sessions", {
    headers: { "Accept-Encoding": "gzip, deflate" },
  }), data, { status: 202, headers: { "Cache-Control": "no-store" } });

  assert.equal(response.status, 202);
  assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.deepEqual(await response.json(), data);
});

test("普通 JSON 响应保留调用方的头且不修改原始 Headers", async () => {
  const headers = new Headers({ "X-Result": "fixture" });
  const response = jsonResponse(new Request("http://localhost/api/sessions"), { ok: true }, { headers });

  assert.equal(response.headers.get("X-Result"), "fixture");
  assert.equal(headers.has("Content-Type"), false);
  assert.deepEqual(await response.json(), { ok: true });
});
