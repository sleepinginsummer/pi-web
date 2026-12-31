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

const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { SessionItem } = await jiti.import("./SessionItem.tsx");
const { SidebarSelection, useSidebarBatch } = await jiti.import("./SidebarSelection.tsx");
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

for (const key of ["ctrlKey", "shiftKey", "metaKey"]) {
  test(`桌面 ${key} 点击直接勾选，继续点选不打开会话`, t => {
    const open = t.mock.method(window, "open", () => {});
    const rows = [session, { ...session, id: "other", name: "另一条" }];
    const opened = [];
    function List() {
      const batch = useSidebarBatch("projects", rows, [], () => {});
      return React.createElement(SidebarSelection.Provider, { value: batch.selection ?? batch.toggleMode },
        rows.map(row => React.createElement(SessionItem, {
          key: row.id, session: row, status: {}, mobile: { enabled: false },
          actions: { onClick: () => opened.push(row.id) },
        })));
    }
    render(React.createElement(I18nProvider, null, React.createElement(List)));
    const click = (index, options) => fireEvent.click(screen.getByText(rows[index].name), options);
    click(0, { altKey: true });
    assert.equal(open.mock.callCount(), 1);
    assert.equal(open.mock.calls[0].arguments[0], "http://localhost/?session=hover-session");
    fireEvent(screen.getByText(session.name), new window.MouseEvent("auxclick", { bubbles: true, button: 1 }));
    assert.equal(open.mock.callCount(), 1);
    click(0, { [key]: true });
    const checked = () => screen.getAllByRole("checkbox").map(box => box.checked);
    assert.deepEqual(checked(), [true, false]);
    click(1, { [key]: true });
    assert.deepEqual(checked(), [true, true]);
    click(0);
    assert.deepEqual(checked(), [false, true]);
    assert.deepEqual(opened, []);
    assert.equal(open.mock.callCount(), 1);
  });
}
for (const enabled of [false, true]) {
  test(`${enabled ? "手机" : "桌面"}选择模式下整行与复选框各切换一次，子代理独立展开`, (t) => {
    const calls = [];
    const open = t.mock.method(window, "open", () => {});
    const selection = { selected: new Set(), inherited: new Set(), locked: false, toggle: id => calls.push(id) };
    const element = value => React.createElement(I18nProvider, null,
      React.createElement(SidebarSelection.Provider, { value }, React.createElement(SessionItem, {
        session, status: { isSelected: false, isPinned: true, isRunning: true },
        mobile: { enabled, swipeOpen: enabled, onSwipeOpenChange: () => calls.push("swipe") },
        actions: { onClick: () => calls.push("open") },
        tree: { subagentCount: 2, onToggleCollapse: () => calls.push("collapse") },
      })));
    const { rerender, container } = render(element(selection));
    const row = container.querySelector("[data-session-row]");
    const checkbox = screen.getByRole("checkbox", { name: session.name });
    assert.equal(row.firstElementChild, checkbox);
    assert.equal(checkbox.checked, false);
    assert.equal(row.parentElement.draggable, false);
    assert.equal(fireEvent.dragStart(row), false);
    for (const [type, clientX] of [["pointerdown", 260], ["pointermove", 30], ["pointerup", 30]]) {
      fireEvent(row, new window.MouseEvent(type, { bubbles: true, clientX }));
    }
    assert.equal(row.style.transform, "none");
    fireEvent.click(container.querySelector(".session-running-indicator"));
    assert.deepEqual(calls.splice(0), [session.id]);
    fireEvent.mouseEnter(row);
    fireEvent.contextMenu(row);
    assert.equal(container.querySelector("[data-session-actions], [data-session-swipe-actions], [data-session-pin-marker]"), null);
    assert.equal(screen.queryByRole("menu"), null);
    fireEvent.click(screen.getByText(session.name), { ctrlKey: true });
    fireEvent(row, new window.MouseEvent("auxclick", { bubbles: true, button: 1 }));
    assert.equal(open.mock.callCount(), 0);
    assert.deepEqual(calls, [session.id]);
    rerender(element({ ...selection, selected: new Set([session.id]) }));
    assert.equal(checkbox.checked, true);
    fireEvent.click(checkbox);
    assert.deepEqual(calls, [session.id, session.id]);
    for (const [options, checked] of [[{ inherited: new Set([session.id]) }, true], [{ locked: true }, false], [{ locked: true, selected: new Set([session.id]) }, true]]) {
      rerender(element({ ...selection, ...options }));
      assert.equal(checkbox.checked, checked);
      assert.equal(checkbox.disabled, true);
      fireEvent.click(row);
      checkbox.click();
    }
    fireEvent.click(row.querySelector("[data-session-subagent-toggle]"));
    assert.deepEqual(calls, [session.id, session.id, "collapse"]);
    rerender(element(null));
    assert.equal(screen.queryByRole("checkbox"), null);
    assert.ok(container.querySelector("[data-session-pin-marker]"));
  });
}

test("桌面操作层与时间并排且悬浮前后几何稳定", () => {
  const collapseCalls = [];
  render(React.createElement(
    I18nProvider,
    null,
    React.createElement(SessionItem, {
      session,
      status: { isSelected: false, isRunning: false, isUnread: false, isPinned: true },
      mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() {}, onTogglePinned() {} },
      tree: { hasChildren: true, collapsed: false, subagentCount: 2, onToggleCollapse: () => collapseCalls.push(true) },
    }),
  ));

  const row = document.querySelector("[data-session-row]");
  const slot = document.querySelector("[data-session-actions]");
  assert.ok(row);
  assert.ok(slot);
  const stableGeometry = `${slot.style.top}|${slot.style.right}|${slot.style.width}|${slot.style.height}|${slot.style.transform}`;
  assert.notEqual(stableGeometry, "||||");
  assert.equal(slot.parentElement === row, false);
  const subagentToggle = row.querySelector("[data-session-subagent-toggle]");
  assert.ok(subagentToggle, "模型图标下方有子代理数量按钮");
  assert.equal(subagentToggle.querySelector("[data-session-subagent-count]").textContent, "2");
  assert.equal(row.querySelector('button[title="Collapse forks"]'), null, "行尾不再保留展开箭头");
  fireEvent.click(subagentToggle);
  assert.deepEqual(collapseCalls, [true], "点数量只切换子代理列表，不打开会话");
  assert.ok(row.querySelector("[data-session-pin-marker]"));
  assert.equal(slot.querySelectorAll("button").length, 0);
  assert.equal(slot.style.pointerEvents, "none");

  fireEvent.mouseEnter(row);
  assert.equal(document.querySelector("[data-session-actions]"), slot);
  assert.equal(`${slot.style.top}|${slot.style.right}|${slot.style.width}|${slot.style.height}|${slot.style.transform}`, stableGeometry);
  assert.equal(slot.querySelectorAll("button").length, 3);
  assert.ok(slot.querySelector('button[aria-label="删除"]'));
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
test("状态图标位于会话行最前面的空白处，标题保持原字号且最多两行", () => {
  for (const enabled of [false, true]) {
    const { unmount } = render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
      session: { ...session, name: "超长会话标题".repeat(12) },
      status: { isSelected: true, isRunning: true, isUnread: true, backgroundCommands: 1 },
      mobile: { enabled, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() {} },
    })));
    const row = document.querySelector("[data-session-row]");
    const status = document.querySelector("[data-session-status]");
    const title = row.querySelector("[data-session-title]");
    assert.ok(status.querySelector(".session-running-indicator"));
    // 状态槽在卡片外侧那段空白里，不占行内布局，也在标题之前。
    assert.equal(row.contains(status), false, "状态不能挤占卡片内部布局");
    assert.ok(status.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING, "状态要排在标题前面");
    assert.equal(row.querySelector("[data-session-meta] .session-running-indicator"), null, "右侧元数据不再重复显示运行状态");
    const titleFlow = row.querySelector("[data-session-title-flow]");
    assert.equal(titleFlow.style.fontSize, enabled ? "14px" : "13px");
    assert.equal(title.style.whiteSpace, "normal");
    assert.equal(title.style.display, "-webkit-box");
    assert.equal(title.style.webkitLineClamp, "2");
    assert.equal(title.style.overflow, "hidden");
    assert.equal(title.style.overflowWrap, "anywhere");
    unmount();
  }
});

test("移动端选中 Pin 会话时保留色条和图钉", () => {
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
  assert.ok(row.querySelector("[data-session-pin-marker] svg"));
  assert.ok(row.querySelector("[data-session-pin-stripe]"));
  assert.equal(row.querySelector("[data-session-pin-stripe]").style.right, "0px");
  assert.match(row.style.background, /--session-selected-bg/);
});


test("子代理在模型图标下方显示无框机器人和数量，点击只切换展开折叠", () => {
  for (const enabled of [false, true]) {
    let opened = 0;
    let toggles = 0;
    const { unmount } = render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
      session: { ...session, model: { provider: "deepseek", modelId: "deepseek-reasoner" } },
      status: { isSelected: false, isRunning: false, isUnread: false, isPinned: false },
      mobile: { enabled, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() { opened += 1; }, onTogglePinned() {} },
      tree: { hasChildren: true, collapsed: false, subagentCount: 2, onToggleCollapse: () => { toggles += 1; } },
    })));
    const row = document.querySelector("[data-session-row]");
    const leading = row.querySelector("[data-session-leading]");
    const brand = leading.querySelector('[data-model-brand-icon="deepseek"]');
    const toggle = leading.querySelector("[data-session-subagent-toggle]");
    assert.ok(brand);
    assert.ok(toggle);
    assert.ok(brand.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING, "子代理入口排在模型图标下方");
    assert.equal(toggle.style.display, "grid");
    assert.equal(toggle.style.gridTemplateColumns, "minmax(0, 1fr) 14px minmax(0, 1fr)", "图标固定中列，数量变化不挤动图标");
    assert.match(toggle.getAttribute("style"), /border-radius: 4px/); // 无外框，仅保留键盘聚焦时的圆角描边容器
    assert.equal(toggle.style.height, enabled ? "26px" : "20px");
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(toggle.querySelector("[data-session-subagent-count]").textContent, "2");
    const glyph = toggle.querySelector("svg");
    assert.equal(glyph.parentElement.style.gridColumn, "2");
    assert.equal(toggle.querySelector("[data-session-subagent-count]").style.gridColumn, "3");
    fireEvent.click(glyph);
    assert.equal(toggles, 1);
    assert.equal(opened, 0);
    unmount();
  }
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
  // 选中行仍只在悬停时显示置顶、删除和更多。
  assert.equal(slot.querySelectorAll("button").length, 0);
  fireEvent.mouseEnter(row);
  assert.equal(slot.querySelectorAll("button").length, 3);

  const topPinButton = slot.querySelector('button[aria-pressed="true"]');
  assert.ok(topPinButton);
  fireEvent.click(topPinButton);
  assert.deepEqual(toggledTop, ["toggle"]);

  const projectTag = row.querySelector("[data-session-project]");
  assert.ok(projectTag);
  assert.equal(projectTag.textContent, "pi-web");
  assert.equal(projectTag.getAttribute("title"), "/Volumes/syy2t/project/pi-web");
  // 运行状态指示器排在项目目录前面
  const runningIndicator = document.querySelector(".session-running-indicator");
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

test("桌面右键会话行保留删除入口；宿主认领时让给宿主", async (t) => {
  const { SESSION_ROW_CONTEXT_MENU_EVENT } = await jiti.import("@/lib/session-row-context-menu");
  // 行的右键处理器在 window 上派发 CustomEvent：要用 jsdom 自己的构造函数，Node 的那个派发不到 jsdom 的 window。
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = dom.window.CustomEvent;
  // 改名会在下一帧聚焦输入框。
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    globalThis.CustomEvent = originalCustomEvent;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCaf;
  });
  const renamed = [];
  const element = React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session,
    status: { isSelected: false, isRunning: false, isUnread: false, isPinned: false },
    mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
    actions: { onClick() {}, onTogglePinned() {}, onToggleTopPinned() {}, onRenamed: () => renamed.push("x") },
  }));
  const { unmount } = render(element);
  const row = document.querySelector("[data-session-row]");
  // fireEvent 包在 act 里：菜单经 portal 挂到 body，挂载点在 effect 里才就绪。
  const notPrevented = fireEvent.contextMenu(row, { clientX: 40, clientY: 50 });
  assert.equal(notPrevented, false, "不再弹出浏览器自带的右键菜单");
  const menu = document.querySelector('[role="menu"]');
  assert.ok(menu, "右键打开会话菜单");
  assert.deepEqual([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent.trim()), ["标记会话", "重命名", "复制会话 ID", "删除"]);
  // 右键菜单打开时，⋯ 按钮也显示为展开。
  assert.equal(document.querySelector('[data-session-actions] button[aria-haspopup="menu"]').getAttribute("aria-expanded"), "true");
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  assert.ok(row.querySelector("input"), "菜单里的重命名照常生效");
  unmount();

  // 宿主（桌面壳）认领了这次右键：不再叠一份自己的菜单。
  const claim = (claimed) => claimed.preventDefault();
  window.addEventListener(SESSION_ROW_CONTEXT_MENU_EVENT, claim);
  try {
    render(element);
    const claimedRow = document.querySelector("[data-session-row]");
    fireEvent.contextMenu(claimedRow, { clientX: 40, clientY: 50 });
    assert.equal(document.querySelector('[role="menu"]'), null);
  } finally {
    window.removeEventListener(SESSION_ROW_CONTEXT_MENU_EVENT, claim);
  }
});

test("桌面更多菜单不再列出删除，Shift 点击行内删除仍需确认归档", () => {
  render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session,
    status: { isSelected: false },
    mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
    actions: { onClick: () => assert.fail("不应打开会话"), onToggleTopPinned() {}, onTogglePinned() {} },
  })));
  fireEvent.mouseEnter(document.querySelector("[data-session-row]"));
  const more = document.querySelector('[data-session-actions] button[aria-haspopup="menu"]');
  fireEvent.click(more);
  assert.ok(screen.getByRole("menuitem", { name: "重命名" }));
  assert.equal(screen.queryByRole("menuitem", { name: "删除" }), null);
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("button", { name: "删除" }), { shiftKey: true });
  assert.ok(screen.getByRole("button", { name: "确认归档" }));
});
test("确认后显示处理状态，删除失败保留会话，重试归档成功后才通知移除", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [];
  const deleted = [];
  const errors = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    const { promise, resolve } = Promise.withResolvers();
    requests.push({ url, method: init.method, resolve });
    return promise;
  });
  render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session,
    status: { isSelected: false },
    mobile: { enabled: false, swipeOpen: false, onSwipeOpenChange() {} },
    actions: { onClick: () => assert.fail("确认时不应打开会话"), onDeleted: (id) => deleted.push(id), onDeleteError: (message) => errors.push(message) },
  })));
  const choose = (name) => {
    fireEvent.mouseEnter(document.querySelector("[data-session-row]"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(screen.getByRole("button", { name }));
  };
  choose("删除");
  t.mock.timers.tick(150);
  assert.equal(requests.length, 0, "进入删除确认后不应再执行悬停预取");
  const confirm = screen.getByRole("button", { name: "确认删除" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  assert.match(screen.getByRole("status").textContent, /正在删除/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "DELETE");
  assert.equal(requests[0].url, "/api/sessions/hover-session?mode=permanent");
  await act(async () => requests[0].resolve(Response.json({ error: "任务尚未停止" }, { status: 409 })));
  assert.deepEqual(deleted, []);
  assert.match(errors[0], /任务尚未停止/);
  assert.equal(screen.queryByRole("status"), null);
  choose("归档");
  fireEvent.click(screen.getByRole("button", { name: "确认归档" }));
  assert.match(screen.getByRole("status").textContent, /正在归档/);
  assert.equal(requests[1].url, "/api/sessions/hover-session");
  await act(async () => requests[1].resolve(Response.json({ success: true })));
  assert.deepEqual(deleted, [session.id]);
});

test("手机左滑菜单已展开时点击 Pin 只收起菜单", () => {
  const changes = [];
  render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session,
    status: { isSelected: false, isPinned: true },
    mobile: { enabled: true, swipeOpen: true, onSwipeOpenChange: (open) => changes.push(open) },
    actions: { onClick: () => assert.fail("不应打开会话") },
  })));
  fireEvent.click(document.querySelector("[data-session-pin-marker]"));
  assert.deepEqual(changes, [false]);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("手机换色面板可取消，保留标题且不触发切换会话或左滑操作", () => {
  const calls = [];
  render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session,
    status: { isSelected: true, isPinned: true, isRunning: true },
    mobile: { enabled: true, swipeOpen: false, onSwipeOpenChange: (open) => calls.push(open) },
    actions: { onClick: () => calls.push("open"), onSetPinColor: (color) => calls.push(color) },
  })));
  const row = document.querySelector("[data-session-row]");
  const marker = row.querySelector("[data-session-pin-marker]");
  for (const close of [".sidebar-sheet-cancel", ".sidebar-sheet-backdrop"]) {
    fireEvent.pointerDown(marker, { button: 0 });
    fireEvent.click(marker);
    const sheet = screen.getByRole("dialog");
    assert.equal(row.querySelector("[data-session-title]").textContent, session.name);
    assert.equal(sheet.querySelector("[data-session-pin-colors]").style.gridTemplateColumns, "repeat(3, 1fr)");
    assert.equal(sheet.querySelector("[data-session-pin-color]").style.height, "56px");
    fireEvent.click(document.querySelector(close));
    assert.equal(screen.queryByRole("dialog"), null);
    assert.deepEqual(calls, []);
  }
  fireEvent.click(row);
  assert.deepEqual(calls, ["open"]);
});

test("桌面和手机选色面板的 × 只取消彩色标记，保留独立置顶", () => {
  for (const enabled of [false, true]) {
    const calls = [];
    const { unmount } = render(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
      session,
      status: { isSelected: false, isPinned: true, isTopPinned: true },
      mobile: { enabled, swipeOpen: false, onSwipeOpenChange() {} },
      actions: {
        onClick: () => calls.push("open"),
        onTogglePinned: () => calls.push("unpin"),
        onToggleTopPinned: () => calls.push("top"),
        onSetPinColor: (color) => calls.push(color),
      },
    })));
    fireEvent.click(document.querySelector("[data-session-pin-marker]"));
    const unpin = screen.getByRole("button", { name: "取消标记会话" });
    const circle = unpin.querySelector("span");
    const swatch = document.querySelector("[data-session-pin-color] span");
    assert.ok(circle.querySelector("svg"));
    assert.equal(circle.style.borderRadius, "50%");
    assert.equal(circle.style.width, swatch.style.width);
    assert.equal(circle.style.height, swatch.style.height);
    fireEvent.click(unpin);
    assert.deepEqual(calls, ["unpin"]);
    assert.equal(document.querySelector("[data-session-pin-colors]"), null);
    unmount();
  }
});
test("两端的 Pin 图钉与右侧色条跟随颜色，底色与普通会话一致，点击时间选色不打开会话", () => {
  for (const enabled of [false, true]) {
    let opened = 0;
    const colors = [];
    const element = (isPinned, pinColor = "orange") => React.createElement(I18nProvider, null, React.createElement(SessionItem, {
      session,
      status: { isSelected: false, isPinned, pinColor },
      mobile: { enabled, swipeOpen: false, onSwipeOpenChange() {} },
      actions: { onClick() { opened += 1; }, onSetPinColor(color) { colors.push(color); } },
    }));
    const mounted = render(element(true));
    const row = document.querySelector("[data-session-row]");
    const capsule = row.querySelector("[data-session-pin-marker]");
    assert.ok(capsule.matches("[data-session-time]"));
    assert.doesNotMatch(capsule.textContent, /·/);
    const stripe = row.querySelector("[data-session-pin-stripe]");
    const icon = capsule.querySelector("svg");
    assert.ok(icon);
    assert.equal(stripe.style.background, "rgb(249, 115, 22)");
    assert.equal(icon.style.color, stripe.style.background);
    assert.equal(stripe.style.right, "0px");
    assert.equal(stripe.style.left, "");
    assert.equal(row.style.background, enabled ? "var(--bg)" : "transparent");
    assert.equal(capsule.style.flexShrink, "0");
    assert.equal(capsule.style.height, enabled ? "44px" : "28px");
    if (enabled) {
      assert.equal(capsule.style.width, "44px");
      assert.equal(capsule.style.flexDirection, "column");
      assert.equal(capsule.getAttribute("aria-haspopup"), "dialog");
    }
    const timeGeometry = [capsule.style.width, capsule.style.padding, capsule.style.boxSizing, capsule.style.marginLeft];
    assert.equal(capsule.style.justifyContent, enabled ? "center" : "flex-end");
    assert.equal(row.querySelectorAll("[data-session-time]").length, 1);
    fireEvent.mouseEnter(row);
    assert.equal(row.style.background, enabled ? "var(--bg)" : "var(--bg-hover)");
    assert.notEqual(capsule.style.visibility, "hidden");
    fireEvent.click(capsule);
    assert.equal(opened, 0);
    const picker = enabled ? screen.getByRole("dialog") : row;
    assert.equal(picker.querySelectorAll("[data-session-pin-color]").length, 8);
    assert.equal(picker.querySelector('[data-session-pin-color="orange"]').getAttribute("aria-pressed"), "true");
    fireEvent.click(picker.querySelector('[data-session-pin-color="blue"]'));
    assert.equal(document.querySelector("[data-session-pin-colors]"), null);
    assert.deepEqual(colors, ["blue"]);
    assert.equal(opened, 0);
    assert.ok(row.querySelector("[data-session-title]"));
    mounted.rerender(element(true, "blue"));
    assert.equal(stripe.style.background, "rgb(59, 130, 246)");
    assert.equal(row.querySelector("[data-session-pin-marker] svg").style.color, stripe.style.background);
    fireEvent.mouseLeave(row);
    mounted.rerender(element(false));
    assert.equal(row.querySelector("[data-session-pin-stripe]"), null);
    assert.equal(row.style.background, enabled ? "var(--bg)" : "transparent");
    assert.equal(row.querySelector("[data-session-pin-marker]"), null);
    assert.ok(row.querySelector("[data-session-time]").textContent.trim());
    const plainTime = row.querySelector("[data-session-time]");
    assert.deepEqual([plainTime.style.width, plainTime.style.padding, plainTime.style.boxSizing, plainTime.style.marginLeft], timeGeometry);
    assert.equal(plainTime.style.textAlign, enabled ? "center" : "right");
    mounted.unmount();
  }
});

test("Pin 行在桌面和手机的悬停、选中态都与普通会话使用同一底色", () => {
  for (const enabled of [false, true]) {
    for (const isSelected of [false, true]) {
      const element = (isPinned) => React.createElement(I18nProvider, null, React.createElement(SessionItem, {
        session,
        status: { isSelected, isPinned, pinColor: "orange" },
        mobile: { enabled, swipeOpen: false, onSwipeOpenChange() {} },
        actions: { onClick() {} },
      }));
      const mounted = render(element(false));
      const row = () => document.querySelector("[data-session-row]");
      const slot = () => document.querySelector("[data-session-actions]");
      const plainBackground = row().style.background;
      const plainSlotBackground = slot()?.style.background;
      fireEvent.mouseEnter(row());
      const plainHoverBackground = row().style.background;
      const plainHoverSlotBackground = slot()?.style.background;
      fireEvent.mouseLeave(row());

      mounted.rerender(element(true));
      assert.equal(row().style.background, plainBackground);
      assert.equal(slot()?.style.background, plainSlotBackground);
      if (!enabled) assert.equal(slot().style.background, "var(--bg-panel)");
      const stripe = row().querySelector("[data-session-pin-stripe]");
      assert.equal(stripe.style.right, "0px");
      assert.equal(stripe.style.left, "");
      assert.equal(stripe.style.background, "rgb(249, 115, 22)");
      assert.equal(row().querySelector("[data-session-pin-marker] svg").style.color, "rgb(249, 115, 22)");
      assert.doesNotMatch(row().style.background, /color-mix|--pin/);

      fireEvent.mouseEnter(row());
      assert.equal(row().style.background, plainHoverBackground);
      assert.equal(slot()?.style.background, plainHoverSlotBackground);
      mounted.unmount();
    }
  }
});
