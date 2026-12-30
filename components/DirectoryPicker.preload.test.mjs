import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const picker = jiti.resolve("./DirectoryPicker.tsx");

for (const trigger of ["idle", "mouseover", "focus"]) {
  test(`目录选择器只预加载组件，不挂载或浏览目录 (${trigger})`, async (t) => {
    for (const name of [picker, jiti.resolve("./lazy.tsx"), jiti.resolve("./SessionSidebar.tsx")]) delete jiti.cache[name];
    const { SessionSidebar } = await jiti.import("./SessionSidebar.tsx");
    const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
    const { document } = window;
    Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
    const frames = new Map();
    const idle = new Map();
    let id = 0;
    window.requestAnimationFrame = fn => (frames.set(++id, fn), id);
    window.cancelAnimationFrame = key => frames.delete(key);
    window.requestIdleCallback = fn => (idle.set(++id, fn), id);
    window.cancelIdleCallback = key => idle.delete(key);
    const requests = [];
    const summary = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", url => {
      requests.push(String(url));
      if (String(url).startsWith("/api/sessions?summary=")) return summary.promise.then(() => Response.json({ sessions: [] }));
      if (url === "/api/sessions") return Promise.resolve(Response.json({ sessions: [] }));
      return new Promise(() => {});
    });
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.getElementById("root"));
    t.after(async () => {
      await React.act(() => root.unmount());
      window.close();
      delete globalThis.window;
      delete globalThis.document;
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    });
    await React.act(async () => root.render(React.createElement(React.StrictMode, null,
      React.createElement(I18nProvider, null, React.createElement(SessionSidebar, {
        selectedSessionId: null, runningSessionIds: new Set(), runningSessionTransitions: { revision: 0 },
        readAt: {}, getUnreadMarkTime: Date.now, getServerNow: Date.now, onSelectSession() {}, onSelectSideChat() {},
      })))));
    assert.ok(!jiti.cache[picker]);
    for (const frame of [...frames.values()]) frame();
    assert.equal(idle.size, 0, "列表未就绪时不安排预加载");
    if (trigger === "idle") await React.act(async () => summary.resolve());
    const button = document.querySelector('button[title="自定义路径…"]');
    assert.ok(button);
    await React.act(async () => {
      if (trigger === "idle") {
        for (const frame of [...frames.values()]) frame();
        assert.ok(!jiti.cache[picker]);
        assert.equal(idle.size, 1);
        for (const run of idle.values()) run();
      } else if (trigger === "mouseover") button.dispatchEvent(new window.MouseEvent(trigger, { bubbles: true }));
      else button.focus();
    });
    assert.ok(jiti.cache[picker], "加载动态模块");
    assert.equal(document.querySelector("#directory-path"), null);
    assert.deepEqual(requests.filter(url => url.startsWith("/api/cwd/")), []);
    if (trigger === "focus") assert.ok(document.activeElement === button);
    await React.act(async () => summary.resolve());
    React.act(() => button.click());
    assert.equal(requests.filter(url => url.startsWith('/api/cwd/browse')).length, 1,
      '模块已就绪，首次点击就要启动目录浏览，不能再次等待懒加载');
  });
}
