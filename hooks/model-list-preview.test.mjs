import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import { act, cleanup, renderHook } from "@testing-library/react";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { useModelSelection } = await jiti.import("./useModelSelection.ts");

function response(id) {
  return Response.json({
    models: { [`p:${id}`]: id }, modelList: [{ id, provider: "p", name: id, fastAvailable: true }],
    defaultModel: { provider: "p", modelId: id }, defaultThinkingLevel: "high",
    thinkingLevels: { [`p:${id}`]: ["low", "high"] }, thinkingLevelMaps: {}, thinkingLevelPins: { [`p/${id}`]: "high" },
  });
}

function setup(t) {
  const dom = new JSDOM();
  const requests = [];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  t.after(() => { cleanup(); dom.window.close(); delete globalThis.window; delete globalThis.document; });
  t.mock.method(globalThis, "fetch", (url, { signal } = {}) => new Promise(resolve => requests.push({ url, signal, resolve })));
  function mount(cwd, refreshKey = 0) {
    const hook = renderHook(() => useModelSelection());
    const controller = new AbortController();
    let task;
    act(() => { task = hook.result.current.modelActions.load({ cwd, refreshKey, signal: controller.signal, initializeNewSession: true, applyPinnedThinking: true }); });
    return { ...hook, controller, task };
  }
  async function finish(index, value, ...consumers) {
    await act(async () => { requests[index].resolve(value); await Promise.all(consumers.map(c => c.task)); });
  }
  return { mount, requests, finish };
}

test("warm mount shows only a preview, validates again and respects a manual choice", async t => {
  const { mount, finish, requests } = setup(t);
  await finish(0, response("old"), mount("/warm"));
  const other = mount("/other");
  assert.equal(other.result.current.modelPreview ?? null, null);
  const warm = mount("/warm");
  assert.equal(requests.length, 3);
  const { modelPreview, modelState, modelActions } = warm.result.current;
  assert.equal(modelPreview?.list[0].id, "old");
  assert.equal(modelPreview.defaultModel.modelId, "old");
  assert.equal(modelState.newSessionDefaultModel, null);
  assert.deepEqual(modelState.list, []);
  assert.deepEqual(modelState.thinkingLevelPins, {});
  assert.deepEqual(modelState.thinkingLevels, {});
  await act(async () => {
    await modelActions.selectNewSessionModel({ provider: "p", modelId: "new" }, { preserveLevel: true });
    modelActions.setThinkingLevel("low");
  });
  await finish(2, response("new"), warm);
  assert.equal(await warm.task, undefined);
  assert.equal(warm.result.current.modelPreview, null);
  assert.equal(warm.result.current.modelState.list[0].id, "new");
  assert.equal(warm.result.current.modelState.newSessionModel.modelId, "new");
  assert.equal(warm.result.current.modelState.thinkingLevel, "low");
  await finish(1, response("other"), other);
});

test("same cwd shares validation until the last consumer leaves, ignored abort cannot refill cache", async t => {
  const { mount, finish, requests } = setup(t);
  const a = mount("/shared"), b = mount("/shared");
  assert.equal(requests.length, 1);
  a.controller.abort();
  assert.equal(requests[0].signal.aborted, false);
  await a.task;
  await finish(0, response("live"), b);
  assert.equal(b.result.current.modelState.list[0].id, "live");
  const c = mount("/shared");
  c.controller.abort();
  assert.equal(requests[1].signal.aborted, true);
  const d = mount("/shared");
  await finish(2, response("latest"), d);
  await finish(1, response("late"), c);
  const e = mount("/shared");
  assert.equal(e.result.current.modelPreview.list[0].id, "latest");
  await finish(3, response("done"), e);
});

test("refresh keys isolate auth changes including an older validation still in flight", async t => {
  const { mount, finish, requests } = setup(t);
  await finish(0, response("old"), mount("/auth"));
  const old = mount("/auth");
  const updated = mount("/auth", 1);
  assert.equal(requests.length, 3);
  assert.equal(updated.result.current.modelPreview, null);
  await finish(2, response("updated"), updated);
  await finish(1, response("late"), old);
  const again = mount("/auth", 1);
  assert.equal(again.result.current.modelPreview.list[0].id, "updated");
  await finish(3, response("ok"), again);
});

for (const status of [503, 401, 403, 400]) {
  test(`HTTP ${status} retains a preview only for transient failures`, async t => {
    const { mount, finish, requests } = setup(t);
    const cwd = `/error-${status}`;
    await finish(0, response("ok"), mount(cwd));
    const warm = mount(cwd);
    await act(async () => {
      requests[1].resolve(Response.json({ error: "failed" }, { status }));
      await assert.rejects(warm.task, /failed/);
    });
    assert.equal(warm.result.current.modelState.error, "failed");
    assert.equal(Boolean(warm.result.current.modelPreview), status === 503);
    const retry = mount(cwd);
    assert.equal(Boolean(retry.result.current.modelPreview), status === 503);
    await finish(2, response("recovered"), retry);
  });
}

test("preview expiry is measured from success, reads never extend it", async t => {
  const { mount, finish } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await finish(0, response("old"), mount("/ttl"));
  now += 29_999;
  const warm = mount("/ttl");
  assert.equal(warm.result.current.modelPreview.list[0].id, "old");
  now++;
  const expired = mount("/ttl");
  assert.equal(expired.result.current.modelPreview, null);
  await finish(1, response("fresh"), warm, expired);
});

test("runtime default arriving during validation remains displayed even on failure", async t => {
  const { mount, finish, requests } = setup(t);
  const view = mount("/runtime");
  const runtime = { provider: "p", modelId: "runtime" };
  act(() => view.result.current.modelActions.setNewSessionDefaultModel(runtime));
  await finish(0, response("settings"), view);
  assert.deepEqual(view.result.current.modelState.newSessionDefaultModel, runtime);
  assert.equal(await view.task, undefined);
  await act(async () => {
    const task = view.result.current.modelActions.load({ cwd: "/runtime", initializeNewSession: false, refreshKey: 1 });
    requests[1].resolve(new Response(null, { status: 503 }));
    await assert.rejects(task);
  });
  assert.deepEqual(view.result.current.modelState.newSessionDefaultModel, runtime);
});
