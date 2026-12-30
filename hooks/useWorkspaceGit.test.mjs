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

// 让状态请求一直不返回，单独观察分支是否可用。
test("文件树与工作区共享扫描，分支先显示，单方卸载不打断另一方", async t => {
  const env = await setup(t);
  const original = globalThis.fetch;
  const slow = Promise.withResolvers();
  const scans = [];
  globalThis.fetch = (url, init) => {
    if (!url.startsWith('/api/git/status')) return original(url, init);
    scans.push(init.signal);
    return slow.promise;
  };
  await env.render('chat');
  assert.equal(env.state().branches?.currentBranch, 'main');
  assert.equal(env.state().loading, true);
  const { fetchGitStatus } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('../lib/git-status-client.ts');
  const tree = new AbortController();
  const result = fetchGitStatus('/repo', tree.signal);
  assert.equal(scans.length, 1);
  await env.render('chat', null);
  assert.equal(scans[0].aborted, false);
  slow.resolve(Response.json({ files: [] }));
  assert.deepEqual(await result, { files: [] });
  assert.equal(env.state().branches, null);
});

test("慢状态不能拖住分支，状态失败也不撤回分支", async t => {
  const env = await setup(t);
  const original = globalThis.fetch;
  const slow = Promise.withResolvers();
  globalThis.fetch = (url, init) => url.startsWith('/api/git/status') ? slow.promise : original(url, init);
  await env.render('chat');
  assert.equal(env.state().branches?.currentBranch, 'main');
  await React.act(() => { slow.resolve(new Response(null, { status: 500 })); });
  assert.equal(env.state().branches.currentBranch, 'main');
  assert.equal(env.state().status, null);
  assert.equal(env.state().loading, false);
});

test("切目录后先到的分支不能搭配上一目录的文件变更", async t => {
  const env = await setup(t);
  env.setBranch('feature');
  await env.render('chat');
  assert.equal(env.state().status.files.length, 1);
  const original = globalThis.fetch;
  const slow = Promise.withResolvers();
  globalThis.fetch = (url, init) => url.startsWith('/api/git/status') ? slow.promise : original(url, init);
  env.setBranch('main');
  await env.render('chat', '/other');
  assert.equal(env.state().branches.currentBranch, 'main');
  assert.equal(env.state().status, null);
  await React.act(() => { slow.resolve(Response.json({ files: [] })); });
  assert.deepEqual(env.state().status.files, []);
});

test("刷新绕过旧扫描，旧请求结束不清掉新扫描，最后一个读者退出才取消", async t => {
  const { fetchGitStatus } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('../lib/git-status-client.ts');
  const scans = [];
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    const result = Promise.withResolvers();
    scans.push({ url, signal, ...result });
    return result.promise;
  });
  const first = fetchGitStatus('/a', new AbortController().signal);
  const b = new AbortController();
  const second = fetchGitStatus('/a', b.signal, true);
  const other = fetchGitStatus('/b', new AbortController().signal);
  assert.equal(scans.length, 3);
  scans[0].resolve(Response.json({ files: ['old'] }));
  scans[2].resolve(Response.json({ files: ['other'] }));
  assert.deepEqual((await first).files, ['old']);
  assert.deepEqual((await other).files, ['other']);
  const c = new AbortController();
  const third = fetchGitStatus('/a', c.signal);
  assert.equal(scans.length, 3);
  b.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(scans[1].signal.aborted, false);
  c.abort();
  await assert.rejects(third, { name: 'AbortError' });
  assert.equal(scans[1].signal.aborted, true);
});

test("切分支完成时已离开，返回项目也要重新校验旧缓存", async t => {
  const env = await setup(t);
  await env.render('chat');
  const original = globalThis.fetch;
  const switching = Promise.withResolvers();
  globalThis.fetch = (url, init) => init?.method === 'POST' ? switching.promise : original(url, init);
  let done;
  await React.act(() => { done = env.state().switchBranch('feature'); });
  await env.render('chat', '/other');
  env.setBranch('feature');
  await React.act(async () => {
    switching.resolve(Response.json({ currentBranch: 'feature' }));
    assert.deepEqual(await done, { ok: true });
  });
  assert.equal(env.state().branches.currentBranch, 'main');
  await env.render('chat');
  assert.equal(env.state().branches.currentBranch, 'feature');
});
