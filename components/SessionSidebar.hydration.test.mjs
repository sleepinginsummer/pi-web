import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToString } from "react-dom/server";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { SessionSidebar } = await jiti.import("./SessionSidebar.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

test("侧栏接管服务端首屏后恢复置顶，不用默认项目视图覆盖浏览器偏好", async (t) => {
  const sidebar = React.createElement(React.StrictMode, null, React.createElement(I18nProvider, null,
    React.createElement(SessionSidebar, {
      selectedSessionId: null, runningSessionIds: new Set(), runningSessionTransitions: { revision: 0 },
      readAt: {}, getUnreadMarkTime: Date.now, getServerNow: Date.now, onSelectSession() {}, onSelectSideChat() {},
    })));
  const html = renderToString(sidebar);
  const { window } = new JSDOM(`<div id="root">${html}</div>`, { url: "http://localhost", pretendToBeVisual: true });
  const container = window.document.querySelector("#root");
  const title = () => container.querySelector(".sidebar-panel-title h2");
  const heading = title();
  assert.equal(heading.textContent, "项目");
  const key = "pi-web:sidebar-view";
  window.localStorage.setItem(key, "pinned");
  const writes = [];
  const { setItem } = window.Storage.prototype;
  window.Storage.prototype.setItem = function (name, value) {
    if (name === key) writes.push(value);
    return setItem.call(this, name, value);
  };
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    // 模拟首屏仍在等列表和偏好请求，不依赖真实会话数据。
    fetch: () => new Promise(() => {}),
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  let root;
  t.after(async () => {
    if (root) await React.act(() => root.unmount());
    window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  const { hydrateRoot } = await import("react-dom/client");
  const errors = [];
  await React.act(async () => {
    root = hydrateRoot(container, sidebar, { onRecoverableError: (error) => errors.push(error.message) });
  });
  assert.deepEqual(errors, []);
  assert.ok(title() === heading, "保留服务端渲染的标题节点");
  assert.equal(title().textContent, "置顶");
  assert.equal(container.querySelector('[role="tab"][aria-selected="true"]').title, "置顶");
  assert.ok(!writes.includes("projects"));
  await React.act(() => container.querySelector('[role="tab"][title="项目"]').click());
  assert.equal(window.localStorage.getItem(key), "projects");
});
