import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { JSDOM } from 'jsdom';
import { createJiti } from 'jiti';

const { useWorkspaceData } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('./useWorkspaceData.ts');

async function setup(t) {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const requests = [];
  const frames = new Map(), idle = new Map();
  let id = 0, state;
  window.requestAnimationFrame = fn => (frames.set(++id, fn), id);
  window.cancelAnimationFrame = key => frames.delete(key);
  window.requestIdleCallback = fn => (idle.set(++id, fn), id);
  window.cancelIdleCallback = key => idle.delete(key);
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true, fetch: async url => {
    requests.push(url);
    return Response.json({ servers: [], errors: [], tasks: [], commands: [], branches: [], files: [] });
  } };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value, writable: true });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.querySelector('main'));
  t.after(async () => {
    await React.act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  });
  function Probe({ cwd, ready, panel }) {
    state = useWorkspaceData(cwd, ready, panel, 0);
    return null;
  }
  const flush = queue => React.act(async () => {
    const batch = [...queue.values()];
    queue.clear();
    for (const fn of batch) fn();
  });
  return { requests, window, state: () => state, frames, idle,
    render: (cwd, ready = true, panel = false) => React.act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { cwd, ready, panel })))),
    frame: () => flush(frames), background: () => flush(idle),
    visible: value => React.act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'visible' : 'hidden' });
      document.dispatchEvent(new window.Event('visibilitychange'));
    }),
  };
}

for (const kind of ['existing', 'new', 'side']) test(`${kind} chat yields to paint before automatic workspace requests`, async t => {
  const env = await setup(t);
  const panel = kind === 'side';
  if (kind !== 'new') {
    await env.render(kind, false, panel);
    await env.frame(); await env.background();
    assert.deepEqual(env.requests, []);
  }
  await env.render(kind, true, panel);
  await env.frame();
  assert.deepEqual(env.requests, []);
  await env.background();
  const expected = ['/api/servers', '/api/scheduled-tasks', '/api/background-commands'];
  if (!panel) expected.push('/api/git/branches', '/api/git/status');
  assert.deepEqual(env.requests.map(url => url.split('?')[0]).sort(), expected.sort());
});

test('workspace intent starts immediately and cancels the pending idle pass', async t => {
  const env = await setup(t);
  await env.render('intent');
  await env.frame();
  assert.equal(env.idle.size, 1);
  await React.act(async () => env.state().start());
  assert.equal(env.requests.length, 5);
  assert.equal(env.idle.size, 0);
  await React.act(async () => env.state().start());
  await env.frame(); await env.background();
  assert.equal(env.requests.length, 5);
});

test('switching, hidden tabs and failed context cancel stale work, retry starts once', async t => {
  const env = await setup(t);
  await env.render('old'); await env.frame();
  const stale = [...env.idle.values()][0];
  await env.render('retry', false);
  await React.act(async () => stale());
  assert.equal(env.idle.size, 0);
  await env.render('retry'); await env.frame();
  await env.visible(false);
  assert.equal(env.idle.size, 0);
  await env.background();
  assert.equal(env.requests.length, 0);
  await env.visible(true); await env.frame(); await env.background();
  assert.equal(env.requests.length, 5);
  assert.ok(env.requests.every(url => url.endsWith('cwd=retry')));
  await env.visible(false); await env.visible(true);
  assert.equal(env.requests.length, 8, 'the three existing pollers resume without another startup');
  assert.equal(env.frames.size, 0);
});

test('a tool refresh before idle is neither delayed nor aborted by automatic startup', async t => {
  const env = await setup(t);
  const fetch = globalThis.fetch;
  const response = Promise.withResolvers();
  let signal;
  globalThis.fetch = (url, init) => {
    if (!url.startsWith('/api/servers?')) return fetch(url, init);
    env.requests.push(url);
    signal = init.signal;
    return response.promise;
  };
  await env.render('tool');
  const pending = env.state().sharedDevServers.refresh();
  assert.deepEqual(env.requests, ['/api/servers?cwd=tool']);
  await env.frame(); await env.background();
  assert.equal(env.requests.length, 5);
  assert.equal(signal.aborted, false);
  await React.act(async () => {
    response.resolve(Response.json({ servers: [], errors: ['invalid config'] }));
    await pending;
  });
  assert.deepEqual(env.state().sharedDevServers.data.errors, ['invalid config']);
});

test('without idle callbacks the next task starts work and a failed endpoint can recover', async t => {
  const env = await setup(t);
  delete env.window.requestIdleCallback;
  const fetch = globalThis.fetch;
  globalThis.fetch = (url, init) => url.startsWith('/api/git/branches') ? Promise.reject(new Error('offline')) : fetch(url, init);
  await env.render('fallback'); await env.frame();
  await React.act(async () => new Promise(resolve => env.window.setTimeout(resolve, 0)));
  assert.equal(env.state().workspaceGit.error, 'offline');
  assert.ok(env.state().sharedScheduled.data);
  globalThis.fetch = fetch;
  await React.act(async () => env.state().workspaceGit.refresh());
  assert.equal(env.state().workspaceGit.error, null);
  assert.ok(env.state().workspaceGit.branches);
});
