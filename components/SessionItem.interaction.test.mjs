import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: dom.window },
  document: { configurable: true, value: dom.window.document },
  navigator: { configurable: true, value: dom.window.navigator },
  HTMLElement: { configurable: true, value: dom.window.HTMLElement },
  Node: { configurable: true, value: dom.window.Node },
});

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { SessionItem } = await jiti.import("./SessionItem.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

afterEach(cleanup);

const session = {
  path: "/sessions/hover.jsonl",
  id: "hover-session",
  cwd: "/repo",
  name: "Stable hover title",
  created: "2026-03-01T00:00:00.000Z",
  modified: "2026-03-01T00:00:00.000Z",
  messageCount: 12,
  firstMessage: "Stable hover title",
};

test("桌面操作层垂直居中且悬浮前后几何稳定", () => {
  render(React.createElement(
    I18nProvider,
    null,
    React.createElement(SessionItem, {
      session,
      status: { isSelected: false, isRunning: false, isUnread: false, isPinned: true },
      mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() {}, onTogglePinned() {} },
      tree: { hasChildren: true, collapsed: false, onToggleCollapse() {} },
    }),
  ));

  const row = document.querySelector("[data-session-row]");
  const slot = document.querySelector("[data-session-actions]");
  assert.ok(row);
  assert.ok(slot);
  const stableGeometry = `${slot.style.top}|${slot.style.right}|${slot.style.width}|${slot.style.height}|${slot.style.transform}`;
  assert.notEqual(stableGeometry, "||||");
  assert.equal(slot.parentElement === row, false);
  assert.ok(row.querySelector('button[title="Collapse forks"]'));
  assert.ok(row.querySelector("[data-session-pin-marker]"));
  assert.equal(slot.querySelectorAll("button").length, 0);
  assert.equal(slot.style.pointerEvents, "none");

  fireEvent.mouseEnter(row);
  assert.equal(document.querySelector("[data-session-actions]"), slot);
  assert.equal(`${slot.style.top}|${slot.style.right}|${slot.style.width}|${slot.style.height}|${slot.style.transform}`, stableGeometry);
  assert.equal(slot.querySelectorAll("button").length, 3);
  // 容器只做底衬：命中交给按钮，否则 hover 时它会把标题右半边一起吃掉。
  assert.equal(slot.style.pointerEvents, "none");
  assert.equal(slot.querySelector("button").style.pointerEvents, "auto");
  assert.ok(row.querySelector("[data-session-pin-marker]"));

  fireEvent.mouseLeave(row);
  assert.equal(`${slot.style.top}|${slot.style.right}|${slot.style.width}|${slot.style.height}|${slot.style.transform}`, stableGeometry);
  assert.equal(slot.querySelectorAll("button").length, 0);
  assert.equal(slot.style.pointerEvents, "none");
  assert.ok(row.querySelector("[data-session-pin-marker]"));
});

test("移动端选中会话在 Pin 后仍显示角标", () => {
  render(React.createElement(
    I18nProvider,
    null,
    React.createElement(SessionItem, {
      session,
      status: { isSelected: true, isRunning: false, isUnread: false, isPinned: true },
      mobile: { enabled: true, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() {}, onTogglePinned() {} },
    }),
  ));

  const row = document.querySelector("[data-session-row]");
  assert.ok(row);
  assert.ok(row.querySelector("[data-session-pin-marker]"));
});


test("独立置顶按钮与项目目录元数据行正确渲染", () => {
  const toggledTop = [];
  render(React.createElement(
    I18nProvider,
    null,
    React.createElement(SessionItem, {
      session,
      status: { isSelected: true, isRunning: true, isUnread: false, isPinned: false, isTopPinned: true },
      mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
      actions: {
        onClick() {},
        onTogglePinned() {},
        onToggleTopPinned: () => toggledTop.push("toggle"),
      },
      project: { name: "pi-web", path: "/Volumes/syy2t/project/pi-web" },
    }),
  ));

  const row = document.querySelector("[data-session-row]");
  const slot = document.querySelector("[data-session-actions]");
  assert.ok(row);
  assert.ok(slot);
  assert.equal(slot.querySelectorAll("button").length, 4);

  const topPinButton = slot.querySelector('button[aria-pressed="true"]');
  assert.ok(topPinButton);
  fireEvent.click(topPinButton);
  assert.deepEqual(toggledTop, ["toggle"]);

  const projectTag = row.querySelector("[data-session-project]");
  assert.ok(projectTag);
  assert.equal(projectTag.textContent, "pi-web");
  assert.equal(projectTag.getAttribute("title"), "/Volumes/syy2t/project/pi-web");
  // 运行状态指示器排在项目目录前面
  const runningIndicator = row.querySelector(".session-running-indicator");
  assert.ok(runningIndicator);
  assert.ok(runningIndicator.compareDocumentPosition(projectTag) & Node.DOCUMENT_POSITION_FOLLOWING);
});


test("会话记录了模型时在标题最前面渲染品牌图标，未记录时不占位", () => {
  const { rerender } = render(React.createElement(
    I18nProvider,
    null,
    React.createElement(SessionItem, {
      session: { ...session, model: { provider: "deepseek", modelId: "deepseek-reasoner" } },
      status: { isSelected: false, isRunning: false, isUnread: false, isPinned: false },
      mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() {}, onTogglePinned() {} },
    }),
  ));

  const row = document.querySelector("[data-session-row]");
  assert.ok(row);
  const icon = row.querySelector('[data-model-brand-icon="deepseek"]');
  assert.ok(icon);
  assert.match(icon.getAttribute("title") ?? "", /DeepSeek/);

  rerender(React.createElement(
    I18nProvider,
    null,
    React.createElement(SessionItem, {
      session,
      status: { isSelected: false, isRunning: false, isUnread: false, isPinned: false },
      mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() {}, onTogglePinned() {} },
    }),
  ));

  assert.equal(document.querySelector("[data-model-brand-icon]"), null);
});

test("品牌图标精灵表加载完成后，新挂载的会话行直接同步复用页内 symbol，不再重复请求", async () => {
  const {
    PROVIDER_ICON_SYMBOL_PREFIX,
    ensureProviderIconSpriteLoaded,
    resetProviderIconSpriteForTests,
  } = await jiti.import("@/lib/provider-icon-sprite");
  const originalFetch = globalThis.fetch;
  const originalDOMParser = globalThis.DOMParser;
  Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: dom.window.DOMParser });
  resetProviderIconSpriteForTests();

  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/provider-icons.svg")) {
      fetchCount += 1;
      return new Response(
        '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="openai" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></symbol></svg>',
        { status: 200, headers: { "Content-Type": "image/svg+xml" } },
      );
    }
    return new Response("{}", { status: 404 });
  };

  try {
    await ensureProviderIconSpriteLoaded();
    assert.equal(fetchCount, 1);

    // 模拟虚拟滚动先后挂载两行 OpenAI 会话
    const first = render(React.createElement(
      I18nProvider,
      null,
      React.createElement(SessionItem, {
        session: { ...session, id: "openai-1", model: { provider: "openai", modelId: "gpt-5.2" } },
        status: { isSelected: false, isRunning: false, isUnread: false, isPinned: false },
        mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
        actions: { onClick() {}, onTogglePinned() {} },
      }),
    ));
    assert.equal(
      first.container.querySelector('[data-model-brand-icon="openai"] use')?.getAttribute("href"),
      `#${PROVIDER_ICON_SYMBOL_PREFIX}openai`,
    );

    const second = render(React.createElement(
      I18nProvider,
      null,
      React.createElement(SessionItem, {
        session: { ...session, id: "openai-2", model: { provider: "openai", modelId: "gpt-5.2-codex" } },
        status: { isSelected: false, isRunning: false, isUnread: false, isPinned: false },
        mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
        actions: { onClick() {}, onTogglePinned() {} },
      }),
    ));
    assert.equal(
      second.container.querySelector('[data-model-brand-icon="openai"] use')?.getAttribute("href"),
      `#${PROVIDER_ICON_SYMBOL_PREFIX}openai`,
    );
    assert.equal(fetchCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDOMParser === undefined) delete globalThis.DOMParser;
    else Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: originalDOMParser });
    resetProviderIconSpriteForTests();
  }
});
