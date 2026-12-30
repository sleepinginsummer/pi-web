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
      initialSessionId: "00000000-0000-4000-8000-000000000101",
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
  const requests = [];
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    // 模拟首屏仍在等列表和偏好请求，不依赖真实会话数据。
    fetch: (url) => {
      requests.push(String(url));
      // 正文可先于侧栏返回。让预取真正结束，避免留下 30 秒的请求期限计时器。
      if (String(url).includes("/context?")) return Promise.resolve(new Response(null, { status: 404 }));
      return new Promise(() => {});
    },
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
  assert.ok(requests.some(url => url.includes("/api/sessions?summary=1")));
  assert.equal(requests.filter(url => url.includes("/00000000-0000-4000-8000-000000000101/context?")).length, 1,
    "直达链接与摘要并行，严格模式重新挂载不会重复预取");
  assert.ok(title() === heading, "保留服务端渲染的标题节点");
  assert.equal(title().textContent, "置顶");
  assert.equal(container.querySelector('[role="tab"][aria-selected="true"]').title, "置顶");
  assert.ok(!writes.includes("projects"));
  const select = () => container.querySelector('.sidebar-panel-actions > button:first-child[aria-label="多选"]');
  assert.ok(select());
  await React.act(() => select().click());
  assert.equal(select().getAttribute("aria-pressed"), "true");
  assert.equal(container.querySelector(".sidebar-batch-actions button").disabled, true);
  assert.equal(container.querySelectorAll(".sidebar-panel-actions button").length, 4);
  assert.equal(select().nextElementSibling.getAttribute("aria-label"), "定位到当前会话");
  await React.act(() => container.querySelector('[role="tab"][title="项目"]').click());
  assert.equal(window.localStorage.getItem(key), "projects");
  assert.equal(container.querySelector(".sidebar-batch"), null);
  assert.equal(select().getAttribute("aria-pressed"), "false");
  for (const view of ["团队", "消息"]) {
    await React.act(() => container.querySelector(`[role="tab"][title="${view}"]`).click());
    assert.equal(Boolean(select()), view === "团队");
  }
});
