import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// React hooks 替身：每次 hook 调用占一个槽位，effect 在调度它的那次渲染里执行，
// 下一次运行前先执行上一次的清理函数。
const react = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-debounced-"))), "react.mjs");
fs.writeFileSync(react, `
  const slots = [];
  let cursor = 0;
  export function resetForRender() { cursor = 0; }
  export function resetAll() { slots.length = 0; }
  export function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (value) => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
  }
  export function useEffect(effect, deps) {
    const i = cursor++;
    const previous = slots[i];
    const changed = !previous || deps.some((dep, k) => dep !== previous.deps[k]);
    if (changed) {
      previous?.cleanup?.();
      slots[i] = { deps, cleanup: effect() };
    }
  }
`);
test.after(() => fs.rmSync(path.dirname(react), { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { react }, interopDefault: true, moduleCache: false });
const { useDebouncedQuery } = await jiti.import("./useDebouncedQuery.ts");
const React = await import(react);
test.beforeEach(() => React.resetAll());

/** 模拟一次渲染调用 hook，返回输入框读取的状态。 */
function useHook(url) {
  React.resetForRender();
  return useDebouncedQuery(url, 5);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 记录调用并按需决定响应的 fetch 替身。 */
function fetchStub(response = () => ({ ok: true, json: async () => ({ value: 1 }) })) {
  const calls = [];
  globalThis.fetch = (url, { signal }) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    calls.push({ url, signal, resolve: () => resolve(response()) });
    return promise;
  };
  test.after(() => { delete globalThis.fetch; });
  return calls;
}

test("null 时禁用：不加载、不发请求", async () => {
  const calls = fetchStub();
  assert.deepEqual(useHook(null), { data: null, failed: false, loading: false });
  await sleep(20);
  assert.equal(calls.length, 0);
});

test("每个停顿后的 URL 只发一次请求；回答只属于对应 URL", async () => {
  const calls = fetchStub();
  assert.equal(useHook("/a").loading, true);
  assert.equal(useHook("/a").loading, true, "停顿前重渲染不会再次请求");
  await sleep(15);
  assert.deepEqual(calls.map((call) => call.url), ["/a"]);
  assert.equal(useHook("/a").loading, true, "在途期间保持 loading");
  calls[0].resolve();
  await sleep(0);
  assert.deepEqual(useHook("/a"), { data: { value: 1 }, failed: false, loading: false });
  // 新 URL 不展示旧 URL 的回答，并开始自己的请求。
  assert.deepEqual(useHook("/b"), { data: null, failed: false, loading: true });
  await sleep(15);
  assert.deepEqual(calls.map((call) => call.url), ["/a", "/b"]);
  // 切回已有回答的 URL：立即展示旧回答，同时新请求会替换它（URL 变化会重跑 effect）。
  assert.deepEqual(useHook("/a"), { data: { value: 1 }, failed: false, loading: false });
  await sleep(15);
  assert.deepEqual(calls.map((call) => call.url), ["/a", "/b", "/a"]);
});

test("被替换 URL 的请求会中止，迟到的回答被忽略", async () => {
  const calls = fetchStub();
  useHook("/a");
  await sleep(15);
  assert.equal(calls.length, 1);
  useHook("/b");
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve();
  await sleep(15);
  assert.equal(calls.length, 2);
  assert.equal(useHook("/b").loading, true, "/a 的回答没有结算 /b");
  calls[1].resolve();
  await sleep(0);
  assert.equal(useHook("/b").loading, false);
});

test("失败的请求结算为 failed，而不是一直加载中", async () => {
  const calls = fetchStub(() => ({ ok: false, status: 500 }));
  useHook("/a");
  await sleep(15);
  calls[0].resolve();
  await sleep(0);
  assert.deepEqual(useHook("/a"), { data: null, failed: true, loading: false });
});
