import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { fetchSessionDetails, fetchRuntimeState } = await createJiti(import.meta.url).import("./session-load-client.ts");
const originalFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = originalFetch; });

test("details 与 runtime state 使用独立请求端点和信号", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), signal: init?.signal });
    if (String(url).endsWith("/details")) {
      return new Response(JSON.stringify({ sessionId: "sid", filePath: "/tmp/s.jsonl", tree: [], leafId: null, version: "v1" }));
    }
    return new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  };
  const detailsController = new AbortController();
  const runtimeController = new AbortController();

  const details = fetchSessionDetails("sid", detailsController.signal);
  const runtime = fetchRuntimeState("sid", runtimeController.signal);
  assert.equal(calls[0].url, "/api/sessions/sid/details");
  assert.equal(calls[1].url, "/api/sessions/sid/state");

  // 两个请求都带独立超时。验证在途取消能传到对应请求，不能依赖信号对象的身份。
  assert.equal(calls[1].signal.aborted, false);
  runtimeController.abort();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(calls[0].signal.aborted, false);
  await assert.rejects(runtime, { name: "AbortError" });
  assert.equal((await details).sessionId, "sid");
});

test("取消 details 不会取消独立的 runtime state", async () => {
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/details")) {
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    return new Response(JSON.stringify({ alive: true, busy: false }));
  };
  const detailsController = new AbortController();
  const runtimeController = new AbortController();
  const details = fetchSessionDetails("sid", detailsController.signal);
  const runtime = fetchRuntimeState("sid", runtimeController.signal);
  detailsController.abort();

  await assert.rejects(details, { name: "AbortError" });
  assert.equal((await runtime).alive, true);
  assert.equal(runtimeController.signal.aborted, false);
});
