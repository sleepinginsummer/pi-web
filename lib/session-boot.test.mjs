import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { SESSION_BOOT_SCRIPT } = await jiti.import("./session-boot-script.ts");
const { fetchInitialSessionResource } = await jiti.import("./session-boot-client.ts");
const { fetchSessionContext, invalidateSessionContext } = await jiti.import("./session-load-client.ts");
const sid = "00000000-0000-4000-8000-000000000101";
const summary = "/api/sessions?summary=1";
const context = `/api/sessions/${sid}/context?deferThinking=1&deferMedia=1&tail=50`;

function boot(t, search, path = "/") {
  const calls = [];
  const window = {};
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return Response.json({ leafId: "a", version: "v", context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false } });
  });
  globalThis.window = window;
  t.after(() => { invalidateSessionContext(sid); delete globalThis.window; });
  runInNewContext(SESSION_BOOT_SCRIPT, { window, location: { pathname: path, search }, URLSearchParams, fetch, AbortController, setTimeout: () => 1, clearTimeout });
  return calls;
}

test("首屏在 React 挂载前并行读取，列表与真实正文入口各消费一次", async (t) => {
  const calls = boot(t, `?session=${sid}`);
  assert.deepEqual(calls, [summary, context]);
  await fetchInitialSessionResource(summary, { cache: "no-store" });
  const result = await fetchSessionContext(sid, new AbortController().signal, { tail: 50 });
  assert.equal(result.snapshot.version, "v");
  assert.deepEqual(calls, [summary, context]);
  await fetchInitialSessionResource(summary, {});
  assert.deepEqual(calls, [summary, context, summary]);
});

test("严格模式第一次挂载撤销后，第二次仍接收同一份摘要", async (t) => {
  const calls = boot(t, "");
  const controller = new AbortController();
  const first = fetchInitialSessionResource(summary, { signal: controller.signal });
  controller.abort();
  const second = fetchInitialSessionResource(summary, {});
  await assert.rejects(first, { name: "AbortError" });
  assert.equal((await second).status, 200);
  assert.deepEqual(calls, [summary]);
});

test("校验版本的请求不能复用无条件响应", async (t) => {
  const calls = boot(t, `?session=${sid}`);
  await fetchInitialSessionResource(context, { headers: { "If-None-Match": '"v"' } });
  assert.deepEqual(calls, [summary, context, context]);
});

test("正文失效后不接收启动时的旧响应", async (t) => {
  const calls = boot(t, `?session=${sid}`);
  invalidateSessionContext(sid);
  await fetchSessionContext(sid, new AbortController().signal, { tail: 50 });
  assert.deepEqual(calls, [summary, context, context]);
});

for (const [path, query, expected] of [["/login", `?session=${sid}`, []], ["/", `?cwd=p&session=${sid}`, [summary]], ["/", "?session=../bad", [summary]]]) {
  test(`启动请求尊重路由和目录选择 ${path}${query}`, (t) => {
    assert.deepEqual(boot(t, query, path), expected);
  });
}
