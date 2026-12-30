import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { fetchSessionContext, invalidateSessionContext, peekSessionContextCache, prefetchSessionContext, pruneSessionContextCache, resetSessionContextCacheForTests } = await createJiti(import.meta.url).import("./session-load-client.ts");
const { isSessionExternalWriteError } = await createJiti(import.meta.url).import("./session-external-write.ts");

const originalFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = originalFetch; });
test.afterEach(() => resetSessionContextCacheForTests());

test("context 客户端统一传递 leaf 与 defer 参数", async () => {
  let requestedUrl = "";
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({
      context: {
        messages: [{ role: "user", content: "hi" }], entryIds: ["u1"], branchTailEntryIds: ["u1", "leaf-1"],
        oldestEntryId: "u1", hasMore: false, thinkingLevel: "off", model: null,
      },
      leafId: "leaf-1",
      version: "v1",
      shadowMindEnabled: false,
      stats: { cost: 10 },
    }));
  };

  const result = await fetchSessionContext("session/1", new AbortController().signal, { leafId: "leaf-1" });
  assert.equal(result.kind, "loaded");
  assert.equal(result.snapshot.shadowMindEnabled, false);
  assert.equal(result.snapshot.stats.cost, 10);
  assert.deepEqual(result.snapshot.branchTailEntryIds, ["u1", "leaf-1"]);
  assert.match(requestedUrl, /session%2F1\/context/);
  assert.match(requestedUrl, /leafId=leaf-1/);
  assert.match(requestedUrl, /deferThinking=1/);
  assert.match(requestedUrl, /deferMedia=1/);
});

test("through never uses or replaces a cached tail, and a branch miss is distinct from a missing session", async () => {
  const signal = new AbortController().signal;
  const calls = [];
  globalThis.fetch = async (url) => {
    const target = new URL(url, "http://localhost").searchParams.get("through");
    calls.push(target);
    const id = target ?? "latest";
    return Response.json({ version: "v1", leafId: "latest", newerEntryId: target ? "next" : undefined,
      context: target === "absent" ? null : { messages: [{ role: "user", content: id }], entryIds: [id], oldestEntryId: id, hasMore: true } });
  };
  await fetchSessionContext("s", signal);
  const hit = await fetchSessionContext("s", signal, { through: "hit & one" });
  assert.deepEqual(hit.snapshot.entryIds, ["hit & one"]);
  assert.equal(hit.snapshot.newerEntryId, "next");
  await assert.rejects(fetchSessionContext("s", signal, { through: "absent" }), (error) => error.constructor.name === "SessionTargetOffBranchError");
  assert.deepEqual((await fetchSessionContext("s", signal)).snapshot.entryIds, ["latest"]);
  assert.deepEqual(calls, [null, "hit & one", "absent"]);
});

test("context 客户端传递 tail 与 before 分页参数并绕过缓存", async () => {
  let requestedUrl = "";
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: "v1",
    }));
  };

  await fetchSessionContext("sid", new AbortController().signal, {
    before: "entry-50",
    tail: 25,
    skipCache: true,
  });
  assert.match(requestedUrl, /before=entry-50/);
  assert.match(requestedUrl, /tail=25/);
  assert.doesNotMatch(requestedUrl, /messageLimit=/);
});

test("context 客户端拒绝 messages 与 entryIds 错位", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    context: { messages: [{ role: "user", content: "hi" }], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
    leafId: null,
    version: "v1",
  }));
  await assert.rejects(
    fetchSessionContext("sid", new AbortController().signal),
    /messages 与 entryIds 长度不一致/,
  );
});

test("普通上下文加载会写入缓存，并在失效后重新请求", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: `v${requests}`,
    }));
  };

  const first = await fetchSessionContext("cached", new AbortController().signal);
  const second = await fetchSessionContext("cached", new AbortController().signal);
  assert.equal(requests, 1);
  assert.equal(first.kind === "loaded" && first.cached, false);
  assert.equal(second.kind === "loaded" && second.cached, true);

  invalidateSessionContext("cached");
  const third = await fetchSessionContext("cached", new AbortController().signal);
  assert.equal(requests, 2);
  assert.equal(third.kind === "loaded" && third.snapshot.version, "v2");
});

test("同一会话的并发普通读取共享一次网络请求", async () => {
  let requests = 0;
  let release;
  globalThis.fetch = async () => {
    requests += 1;
    await new Promise((resolve) => { release = resolve; });
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: "shared-v1",
    }));
  };

  const first = fetchSessionContext("shared", new AbortController().signal);
  const second = fetchSessionContext("shared", new AbortController().signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  release();
  await Promise.all([first, second]);
});

test("列表清理使尚未完成的已删除会话请求失效", async () => {
  let requests = 0;
  let release;
  globalThis.fetch = async () => {
    requests += 1;
    if (requests === 1) await new Promise((resolve) => { release = resolve; });
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: `pruned-v${requests}`,
    }));
  };

  const stale = fetchSessionContext("removed", new AbortController().signal);
  await new Promise((resolve) => setImmediate(resolve));
  pruneSessionContextCache([]);
  release();
  await stale;

  const fresh = await fetchSessionContext("removed", new AbortController().signal);
  assert.equal(requests, 2);
  assert.equal(fresh.kind === "loaded" && fresh.snapshot.version, "pruned-v2");
});

test("缓存复验使用 ETag，版本未变化时不重新传输上下文", async () => {
  let requests = 0;
  let revalidateHeaders;
  globalThis.fetch = async (_url, init) => {
    requests += 1;
    if (requests === 2) {
      revalidateHeaders = init?.headers;
      return new Response(null, { status: 304 });
    }
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: "etag-v1",
    }));
  };

  await fetchSessionContext("etag", new AbortController().signal);
  const revalidated = await fetchSessionContext("etag", new AbortController().signal, { skipCache: true });
  assert.equal(revalidated.kind === "loaded" && revalidated.snapshot.version, "etag-v1");
  assert.equal(revalidated.kind === "loaded" && revalidated.cached, false);
  assert.deepEqual(revalidateHeaders, { "If-None-Match": '"etag-v1"' });
});

test("会话文件写入冲突自动重试一次，成功则正常返回", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    if (requests === 1) {
      return new Response(
        JSON.stringify({ error: "会话文件正在被外部修改，请等待写入完成后刷新", code: "session_external_write" }),
        { status: 409 },
      );
    }
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: "retry-v1",
    }));
  };

  const result = await fetchSessionContext("conflict-retry", new AbortController().signal, { skipCache: true });
  assert.equal(requests, 2);
  assert.equal(result.kind === "loaded" && result.snapshot.version, "retry-v1");
});

test("重试后仍冲突时抛出可恢复错误，而不是内容错误", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(
      JSON.stringify({ error: "会话文件正在被外部修改，请等待写入完成后刷新", code: "session_external_write" }),
      { status: 409 },
    );
  };

  await assert.rejects(
    fetchSessionContext("conflict-fatal", new AbortController().signal, { skipCache: true }),
    (error) => {
      assert.ok(isSessionExternalWriteError(error));
      assert.match(error.message, /正在被外部修改/);
      return true;
    },
  );
  assert.equal(requests, 2);
});

test("共享请求的重试不被单个调用方的取消打断", async () => {
  // 可缓存读取由多个调用方共用一次请求：一个人切走不能把别人的重试一起取消。
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    if (requests === 1) {
      return new Response(
        JSON.stringify({ error: "会话文件正在被外部修改，请等待写入完成后刷新", code: "session_external_write" }),
        { status: 409 },
      );
    }
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: null,
      version: "shared-v2",
    }));
  };

  const first = new AbortController();
  const second = new AbortController();
  const consumers = Promise.allSettled([
    fetchSessionContext("shared-conflict", first.signal),
    fetchSessionContext("shared-conflict", second.signal),
  ]);
  // 首个请求已经发出，此时取消第一个调用方（模拟会话切换/组件卸载）。
  await new Promise((resolve) => setTimeout(resolve, 10));
  first.abort();

  const [cancelled, survivor] = await consumers;
  assert.equal(cancelled.status, "rejected");
  assert.equal(cancelled.reason?.name, "AbortError");
  assert.equal(survivor.status, "fulfilled", `第二个调用方收到 ${survivor.status}`);
  assert.equal(survivor.value.kind === "loaded" && survivor.value.snapshot.version, "shared-v2");
  assert.equal(requests, 2, "重试必须真的发生");
});


test("peekSessionContextCache 读取未过期缓存且不触发网络请求", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({
      context: { messages: [{ role: "user", content: "hello" }], entryIds: ["e1"], oldestEntryId: "e1", hasMore: false, thinkingLevel: "off", model: null },
      leafId: "e1",
      version: "peek-v1",
    }));
  };

  assert.equal(peekSessionContextCache("peek-sid"), null);
  await fetchSessionContext("peek-sid", new AbortController().signal);
  assert.equal(requests, 1);

  const peeked = peekSessionContextCache("peek-sid");
  assert.equal(peeked?.snapshot.version, "peek-v1");
  assert.equal(peeked?.leafId, "e1");
  assert.equal(requests, 1, "peek 不应触发额外网络请求");
});

test("skipCache 配合 reuseFreshMs 时仅一次性复用在途或刚落盘的预取，普通缓存仍向服务端复验", async () => {
  let requests = 0;
  let releaseFirst;
  globalThis.fetch = async () => {
    requests += 1;
    if (requests === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
    }
    return new Response(JSON.stringify({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, thinkingLevel: "off", model: null },
      leafId: "leaf-1",
      version: `v-${requests}`,
    }));
  };

  // 1. 悬停/按下触发预取，尚未返回时立刻点进会话应复用在途请求。
  prefetchSessionContext("prefetch-inflight");
  const joined = fetchSessionContext("prefetch-inflight", new AbortController().signal, { skipCache: true, reuseFreshMs: 5_000 });
  releaseFirst();
  const firstResult = await joined;
  assert.equal(requests, 1, "应复用预取在途请求，不重复发第二次");
  assert.equal(firstResult.kind === "loaded" && firstResult.snapshot.version, "v-1");

  // 2. 预取已完成落盘后，在窗口内首次打开应一次性复用，不重复发请求；再次打开则向服务端复验。
  prefetchSessionContext("prefetch-done");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requests, 2);
  const reusedDone = await fetchSessionContext("prefetch-done", new AbortController().signal, { skipCache: true, reuseFreshMs: 5_000 });
  assert.equal(requests, 2, "刚完成的预取在窗口内应复用");
  assert.equal(reusedDone.kind === "loaded" && reusedDone.snapshot.version, "v-2");
  assert.equal(reusedDone.kind === "loaded" && reusedDone.cached, true, "已完成的预取应标记 cached 以触发后台复验");

  await fetchSessionContext("prefetch-done", new AbortController().signal, { skipCache: true, reuseFreshMs: 5_000 });
  assert.equal(requests, 3, "预取消耗后再次打开必须向服务端复验");

  // 3. 普通读取写入的缓存不属于预取，即使带 reuseFreshMs 也必须向服务端复验。
  await fetchSessionContext("normal-sid", new AbortController().signal);
  assert.equal(requests, 4);
  await fetchSessionContext("normal-sid", new AbortController().signal, { skipCache: true, reuseFreshMs: 5_000 });
  assert.equal(requests, 5, "普通缓存不能绕过服务端复验");
});

test("旧预取失败不会抹掉随后主动读取成功的首屏", async () => {
  const old = Promise.withResolvers();
  let calls = 0;
  globalThis.fetch = () => {
    if (++calls === 1) return old.promise;
    return Promise.resolve(Response.json({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false },
      leafId: null, version: "fresh",
    }));
  };
  prefetchSessionContext("A");
  await fetchSessionContext("A", new AbortController().signal, { skipCache: true });
  old.reject(new TypeError("offline"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peekSessionContextCache("A")?.snapshot.version, "fresh");
});
test("预取与首屏共用的请求卡住时释放等待和占用的预取名额，重试可以读到新内容", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [];
  globalThis.fetch = (url, { signal }) => {
    requests.push(url);
    if (requests.length <= 4) {
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return Promise.resolve(Response.json({
      context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false },
      leafId: null, version: "fresh",
    }));
  };
  for (const id of ["A", "B", "C", "D", "E"]) prefetchSessionContext(id);
  const opening = fetchSessionContext("A", new AbortController().signal, { skipCache: true, reuseFreshMs: 5000 });
  assert.equal(requests.length, 4);
  const timedOut = assert.rejects(opening, { name: "TimeoutError" });
  t.mock.timers.tick(30_000);
  await timedOut;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 5);
  assert.match(requests[4], /\/E\/context/);
  const retried = await fetchSessionContext("A", new AbortController().signal);
  assert.equal(retried.snapshot.version, "fresh");
});

test("请求已收到响应头但正文卡住也能超时，切换会话仍按主动取消处理", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = async (_url, { signal }) => ({
    ok: true, status: 200,
    json: () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  });
  const leaving = new AbortController();
  const slow = fetchSessionContext("slow", new AbortController().signal, { skipCache: true });
  const switched = fetchSessionContext("switched", leaving.signal, { skipCache: true });
  await new Promise((resolve) => setImmediate(resolve));
  leaving.abort();
  t.mock.timers.tick(30_000);
  await Promise.all([assert.rejects(slow, { name: "TimeoutError" }), assert.rejects(switched, { name: "AbortError" })]);
});
