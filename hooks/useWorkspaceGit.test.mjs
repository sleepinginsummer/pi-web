import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const { useWorkspaceGit, resetWorkspaceGitCacheForTests } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./useWorkspaceGit.ts");

async function setup(t) {
  resetWorkspaceGitCacheForTests();
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const requests = [];
  let branch = "main";
  let state;
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url) => {
      requests.push(String(url));
      const snapshot = String(url).includes("/branches")
        ? { isGit: true, currentBranch: branch, branches: ["main", "feature"], projectRoot: "/repo", isWorktree: false }
        : { isGit: true, files: branch === "main" ? [] : [{ path: "changed.txt" }] };
      return { ok: true, json: async () => snapshot };
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.querySelector("#root"));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  t.after(async () => {
    await React.act(() => root.unmount());
    resetWorkspaceGitCacheForTests();
    dom.window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  function Probe({ cwd }) {
    state = useWorkspaceGit(cwd);
    return null;
  }
  return {
    requests,
    state: () => state,
    setBranch(value) { branch = value; },
    render: (key, cwd = "/repo") => React.act(() => root.render(React.createElement(Probe, { key, cwd }))),
    tick: (ms) => React.act(() => t.mock.timers.tick(ms)),
  };
}

test("重新挂载先复用 Git 缓存，到期自动补读一次分支和变更", async t => {
  const env = await setup(t);
  await env.render("first");
  assert.equal(env.requests.length, 2);
  assert.equal(env.state().branches.currentBranch, "main");

  await env.tick(1000);
  env.setBranch("feature");
  await env.render("second");
  assert.equal(env.requests.length, 2, "首屏复用未过期缓存");
  assert.equal(env.state().branches.currentBranch, "main");
  await env.tick(13_999);
  assert.equal(env.requests.length, 2, "等缓存剩余期限，不能从重挂载重新计 15 秒");
  await env.tick(1);
  assert.equal(env.requests.length, 4, "到期同时刷新 branch 和 status");
  assert.equal(env.state().branches.currentBranch, "feature");
  assert.equal(env.state().status.files[0].path, "changed.txt");
  await env.tick(30_000);
  assert.equal(env.requests.length, 4, "补读后不变成持续轮询");
});

test("缓存到期前手动刷新会取消旧定时器", async t => {
  const env = await setup(t);
  await env.render("first");
  await env.tick(1000);
  await env.render("second");
  await env.tick(2000);
  env.setBranch("feature");
  await React.act(() => env.state().refresh());
  assert.equal(env.requests.length, 4);
  assert.equal(env.state().branches.currentBranch, "feature");
  await env.tick(15_000);
  assert.equal(env.requests.length, 4, "旧缓存的到期任务不能再重复扫描");
});

test("切换目录会取消旧目录缓存的到期刷新", async t => {
  const env = await setup(t);
  await env.render("first");
  await env.tick(1000);
  await env.render("second");
  await env.render("second", "/other");
  assert.equal(env.requests.length, 4);
  assert.ok(env.requests[2].includes("cwd=%2Fother"));
  await env.tick(15_000);
  assert.equal(env.requests.length, 4, "旧目录的计时器不能触发当前目录刷新");
});
