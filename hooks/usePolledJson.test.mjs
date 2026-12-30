import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { usePolledJson, resetPolledJsonCacheForTests } = await jiti.import("./usePolledJson.ts");

function Probe({ url, intervalMs = 60_000, autoPoll = true }) {
  const { data } = usePolledJson(url, intervalMs, autoPoll);
  return React.createElement("div", { "data-value": data?.value ?? "" }, data?.value ?? "empty");
}

async function setup(t) {
  resetPolledJsonCacheForTests();
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const requests = [];
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, init) => new Promise((resolve) => {
      requests.push({ url, signal: init?.signal, headers: init?.headers, resolve });
    }),
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.querySelector("#root");
  const root = createRoot(container);
  t.after(async () => {
    await React.act(() => root.unmount());
    resetPolledJsonCacheForTests();
    dom.window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  const respond = async (request, body) => React.act(async () => {
    request.resolve({ ok: true, status: 200, json: async () => body });
  });
  return { container, requests, root, respond };
}

test("已卸载组件的迟到响应不能覆盖新组件写入的共享缓存", async (t) => {
  const { container, requests, root, respond } = await setup(t);
  const url = "/api/servers?cwd=%2Frepo";

  // 1. 旧组件挂载并发出请求 #0
  await React.act(() => root.render(React.createElement(Probe, { key: "old", url })));
  assert.equal(requests.length, 1);

  // 2. 切换组件（旧组件卸载，新组件挂载并发出请求 #1）
  await React.act(() => root.render(React.createElement(Probe, { key: "new", url })));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal?.aborted, true, "旧组件卸载时应中止在途请求");

  // 3. 新组件先拿到最新响应 "new"
  await respond(requests[1], { value: "new" });
  assert.equal(container.textContent, "new");

  // 4. 旧组件的迟到响应 "old" 返回（即便 mock fetch 未因 signal 抛错）
  await respond(requests[0], { value: "old" });
  assert.equal(container.textContent, "new");

  // 5. 再次挂载新组件，读到的共享缓存仍是 "new" 而非被 "old" 覆盖
  await React.act(() => root.render(React.createElement(Probe, { key: "third", url })));
  assert.equal(container.textContent, "new");
  assert.equal(requests.length, 2, "新鲜缓存仍在周期内，复用最新值且不重复发请求");
});

test("同一 URL 跨实例并发请求乱序返回时，旧序号不能覆盖新序号缓存", async (t) => {
  const { container, requests, root, respond } = await setup(t);
  const url = "/api/scheduled-tasks?cwd=%2Frepo";

  // 两个实例同时挂载并分别发起请求 #0（早）和 #1（晚）
  await React.act(() => root.render(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(Probe, { key: "a", url }),
      React.createElement(Probe, { key: "b", url }),
    ),
  ));
  assert.equal(requests.length, 2);

  // 较晚发出的请求 #1 先返回 "newer"，写入共享缓存
  await respond(requests[1], { value: "newer" });
  // 较早发出的请求 #0 后返回 "older"，不得把共享缓存退回 "older"
  await respond(requests[0], { value: "older" });

  // 重新挂载单个实例，共享缓存必须保留 "newer"
  await React.act(() => root.render(React.createElement(Probe, { key: "c", url })));
  assert.equal(container.textContent, "newer");
});

test("等待首屏期间另一面板更新了共享缓存，启动时直接采用新快照", async (t) => {
  const { container, requests, root, respond } = await setup(t);
  const url = "/api/servers?cwd=shared";
  const render = (autoPoll) => React.act(() => root.render(React.createElement(React.Fragment, null,
    React.createElement(Probe, { key: "chat", url, autoPoll }),
    React.createElement(Probe, { key: "panel", url }),
  )));
  await render(false);
  assert.equal(requests.length, 1);
  await respond(requests[0], { value: "running" });
  await render(true);
  assert.equal(requests.length, 1);
  assert.equal(container.firstChild.textContent, "running");
});

test("轮询 ETag 命中 304 时保留快照，不解析空正文", async (t) => {
  const { container, requests, root } = await setup(t);
  await React.act(() => root.render(React.createElement(Probe, { url: "/api/teams?summary=1" })));
  await React.act(async () => {
    requests[0].resolve(new Response(JSON.stringify({ value: "team" }), { headers: { ETag: '"v1"', "Content-Type": "application/json" } }));
  });
  assert.equal(container.textContent, "team");
  await React.act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers["If-None-Match"], '"v1"');
  await React.act(async () => requests[1].resolve(new Response(null, { status: 304 })));
  assert.equal(container.textContent, "team");
});

test("弱网请求未完成时，重复可见事件复用同一轮读取", async (t) => {
  const { requests, root, respond } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await React.act(() => root.render(React.createElement(Probe, { url: "/api/teams?summary=1", intervalMs: 5_000 })));
  await React.act(async () => {
    for (let i = 0; i < 5; i++) document.dispatchEvent(new window.Event("visibilitychange"));
    t.mock.timers.tick(20_000);
  });
  assert.equal(requests.length, 1, "慢请求超过多个轮询周期仍不能叠加请求");
  assert.equal(requests[0].signal.aborted, false);
  await respond(requests[0], { value: "done" });
  await React.act(async () => t.mock.timers.tick(5_000));
  assert.equal(requests.length, 2, "完成后再等待完整间隔开始下一轮");
});

test("退避间隔使用刚返回的快照，回到前台仍立即刷新", async (t) => {
  const { requests, root, respond } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await React.act(() => root.render(React.createElement(Probe, {
    url: "/api/test-idle", intervalMs: (snapshot) => snapshot?.value === "idle" ? 30_000 : 1_000,
  })));
  await respond(requests[0], { value: "idle" });
  await React.act(async () => t.mock.timers.tick(29_999));
  assert.equal(requests.length, 1);
  await React.act(async () => t.mock.timers.tick(1));
  assert.equal(requests.length, 2);
  await respond(requests[1], { value: "running" });
  await React.act(async () => t.mock.timers.tick(1_000));
  assert.equal(requests.length, 3);
  await respond(requests[2], { value: "idle" });
  await React.act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
  assert.equal(requests.length, 4);
});
