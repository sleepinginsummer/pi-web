import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { AppTopBar } = await jiti.import("./AppTopBar.tsx");
const topBarSource = await readFile(new URL("./AppTopBar.tsx", import.meta.url), "utf8");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const labels = {
  "agentSwitcher.title": "Agents",
  "common.language": "Language",
  "debug.title": "Debug",
  "i18n.refresh": "Refresh",
  "tools.label": "Tools",
  "tools.settingsLabel": "Tool settings",
  "history.full": "Full history",
  "history.label": "Full history",
  "history.unsaved": "History unavailable",
  "i18n.branches": "Branches",
  "session.title": "Session info",
  "sidebar.hide": "Hide sidebar",
  "sidebar.show": "Show sidebar",
  "system.label": "System",
  "system.prompt": "System prompt",
  "theme.dark": "Dark theme",
  "theme.light": "Light theme",
  "title.generate": "Generate title",
  "trust.resourcesNotLoaded": "Resources unavailable",
};
const translate = (key) => labels[key] ?? key;

function topBarElement(isMobile, outline = { available: false, open: false, onToggle() {} }, workspaceToolbarRef, sessionOverrides = {}) {
  return (
    React.createElement(I18nProvider, null,
      React.createElement(AppTopBar, {
        activePanel: null,
        endAction: React.createElement("button", { type: "button", "aria-label": "File panel" }),
        locale: "en",
        navigation: {
          activeLeafId: null,
          branchTree: [],
          isMobile,
          onLeafChange() {},
          onSidebarToggle() {},
          sidebarOpen: false,
          topBarRef: React.createRef(),
        },
        onTogglePanel() {},
        outline,
        workspaceToolbarRef,
        session: {
          agentsBadge: null,
          autoNameStatus: { kind: "idle" },
          contextUsage: { percent: 62, contextWindow: 1000, tokens: 620 },
          hasPersistedSession: true,
          identityKey: "session-1",
          messageCount: 1,
          onAutoName() {},
          onHistory() {},
          shadowControl: {
            scopeKey: "session-1",
            sessionId: "session-1",
            enabled: true,
            pending: false,
            available: true,
            onToggle() {},
          },
          show: true,
          stats: null,
          systemPrompt: "prompt",
          ...sessionOverrides,
        },
        translate,
        trust: { needsTrust: false, onOpen() {} },
      }))
  );
}

function renderTopBar(isMobile, outline, workspaceToolbarRef, sessionOverrides = {}) {
  return renderToStaticMarkup(topBarElement(isMobile, outline, workspaceToolbarRef, sessionOverrides));
}

test("mobile toolbar shows More and keeps secondary controls collapsed", () => {
  const html = renderTopBar(true);
  assert.match(html, /class="mobile-top-bar-more" aria-expanded="false"/);
  assert.doesNotMatch(html, /Full history|Generate title|aria-label="System"|overflow-x:auto/);
});

test("file panel action is a non-scrolling end slot outside the top-bar action region", () => {
  const html = renderTopBar(true);
  assert.match(html, /class="app-top-bar-shell"/);
  assert.match(html, /<\/div><div class="app-top-bar-end"[^>]*><button type="button" aria-label="File panel"><\/button><\/div>/);
  assert.doesNotMatch(html, /padding-right:36px/);
});

test("desktop top bar keeps text labels", () => {
  const html = renderTopBar(false);

  assert.match(html, />Full history<\/button>/);
  assert.match(html, />Generate title<\/button>/);
  assert.match(html, />System<\/button>/);
  assert.doesNotMatch(html, /Language|theme/);
});

test("mobile outline button sits right before More and follows availability", () => {
  const html = renderTopBar(true, { available: true, open: false, onToggle() {} });
  const outlineAt = html.indexOf('data-mobile-outline-button');
  const moreAt = html.indexOf('class="mobile-top-bar-more"');
  assert.ok(outlineAt > 0, "有轮次时出现大纲按钮");
  assert.ok(outlineAt < moreAt, "大纲按钮排在「更多」前面");
  assert.match(html, /data-mobile-outline-button="" aria-pressed="false"/);

  // 没有轮次（新会话）时不出现，避免点开是空的。
  const none = renderTopBar(true, { available: false, open: false, onToggle() {} });
  assert.doesNotMatch(none, /data-mobile-outline-button/);
});

test("工作区槽位位于移动端顶栏内，与大纲和更多同一行", () => {
  const html = renderTopBar(true, { available: true, open: false, onToggle() {} }, () => {});
  const primary = html.slice(html.indexOf('class="mobile-top-bar-primary"'), html.indexOf('class="app-top-bar-end"'));
  const workspaceAt = primary.indexOf('class="mobile-workspace-slot"');
  const outlineAt = primary.indexOf("data-mobile-outline-button");
  assert.ok(workspaceAt > 0 && workspaceAt < outlineAt);
  assert.match(primary, /class="mobile-top-bar-more"/);
  assert.doesNotMatch(renderTopBar(false, undefined, () => {}), /mobile-workspace-slot/);
});

test("桌面顶栏每个控件都是「符号 + 文字」", () => {
  const html = renderTopBar(false);

  // 图标紧贴在同一按钮的文字前面：不会出现只有图标或只有文字的控件。
  for (const label of ["Full history", "Generate title", "System", "Tools", "Tool settings", "Debug"]) {
    assert.ok(html.includes(`</svg>${label}</button>`), `${label} 前面是图标`);
  }
  const controls = html.slice(html.indexOf('class="top-bar-controls-row"'), html.indexOf('class="app-top-bar-end"'));
  assert.doesNotMatch(controls, /top-bar-icon-btn/, "会话区不再有只有图标的按钮");
});

test("智能体入口在桌面和移动端都带文字与计数", () => {
  const html = renderTopBar(false, undefined, undefined, { agentsBadge: { count: 2, running: true } });
  assert.match(html, /<\/svg><span>Agents<\/span><span aria-hidden="true"/, "图标 + 名称");
  assert.match(html, /<\/span><\/button>/, "数量角标收在按钮里");
});

test("顶栏「刷新」重读当前会话，没有已存会话时不出现", () => {
  const desktop = renderTopBar(false);
  assert.match(desktop, /aria-label="Refresh"[^>]*class="top-bar-btn top-bar-text-btn"><svg[\s\S]*?<\/svg>Refresh<\/button>/);

  // 全新、尚未写盘的会话没有可读的历史。
  const unsaved = renderTopBar(false, undefined, undefined, { hasPersistedSession: false });
  assert.doesNotMatch(unsaved, /aria-label="Refresh"/);
});

test("移动端顶栏把刷新放在原来智能体的位置，智能体收进「更多」", () => {
  const html = renderTopBar(true, { available: true, open: false, onToggle() {} }, undefined, { agentsBadge: { count: 1, running: false } });
  const primary = html.slice(html.indexOf('class="mobile-top-bar-primary"'), html.indexOf('class="app-top-bar-end"'));
  assert.match(primary, /aria-label="Refresh"[^>]*class="mobile-top-bar-action"/);
  assert.doesNotMatch(primary, /Agents/, "智能体不在主行，和统计一样进「更多」");
});

test("刷新状态跟着会话走：切走时作废在途那一次", () => {
  // 顶栏跨会话常驻：不按会话重置的话，A 的刷新会让 B 的点击被忽略，A 迟到的收尾还会
  // 提前清掉 B 的转圈。
  assert.match(topBarSource, /const token = refreshTokenRef\.current \+ 1;/);
  assert.match(topBarSource, /if \(refreshTokenRef\.current !== token\) return;/);
  assert.match(
    topBarSource,
    /useEffect\(\(\) => \{\s*refreshTokenRef\.current \+= 1;\s*stopRefreshing\(\);\s*\}, \[session\.identityKey, stopRefreshing\]\)/,
    "换会话时推进代号并清掉转圈",
  );
  // 计时器也要清：否则过期的那次仍会在 15 秒后动状态。转圈、最短时长、对勾三只表一起收。
  assert.match(
    topBarSource,
    /for \(const timer of \[refreshTimerRef, minSpinTimerRef, doneTimerRef\]\) \{\s*if \(timer\.current\) clearTimeout\(timer\.current\);/,
  );
});

test("刷新读得太快也要看得见：转圈至少 500ms，完成后短暂显示对勾", () => {
  // 读接口在本机常常三四十毫秒就回来，转圈一闪而过等于没有反馈。
  assert.match(topBarSource, /const REFRESH_MIN_SPIN_MS = 500;/);
  assert.match(topBarSource, /const REFRESH_DONE_MS = 1_400;/);
  assert.match(topBarSource, /Math\.max\(0, REFRESH_MIN_SPIN_MS - \(Date\.now\(\) - startedAt\)\)/);
  assert.match(topBarSource, /setRefreshed\(true\);/);
  assert.match(topBarSource, /\{refreshed \? \(\s*<Check size=/);
  // 只有读完了才给对勾：15 秒上限那条走 stopRefreshing，不谎报成功。
  assert.match(
    topBarSource,
    /refreshTimerRef\.current = setTimeout\(\(\) => \{\s*if \(refreshTokenRef\.current !== token\) return;\s*stopRefreshing\(\);\s*\}, REFRESH_SPIN_TIMEOUT_MS\);/,
  );
  // 读取期间压暗但不 disabled：禁用一个正被点击的按钮会把键盘焦点丢给页面。
  assert.match(topBarSource, /aria-disabled=\{refreshing \|\| undefined\}/);
  assert.match(topBarSource, /const state = refreshing \? " is-busy" : refreshed \? " has-accent" : "";/);
});

test("桌面的行内智能体徽标自己当定位容器，圆环围着数量而不是整个按钮", () => {
  const html = renderTopBar(false, undefined, undefined, { agentsBadge: { count: 2, running: true } });
  const label = "</svg><span>Agents</span>";
  const afterLabel = html.slice(html.indexOf(label) + label.length);
  const badgeStyle = afterLabel.match(/^<span aria-hidden="true" style="([^"]*)"/)?.[1] ?? "";
  assert.ok(badgeStyle, "找到数量徽标");
  assert.match(badgeStyle, /^position:relative/, "徽标自己成为动画的定位容器");
  assert.doesNotMatch(badgeStyle, /top:|right:/, "行内形态不再相对按钮偏移");
});

/** 真挂一次 DOM：转圈与对勾都是点过按钮之后才有的状态，静态渲染读不到。 */
async function mountTopBar(t, sessionOverrides) {
  const { window } = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const container = window.document.querySelector("#root");
  const root = createRoot(container);
  t.after(async () => {
    await React.act(() => root.unmount());
    window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  await React.act(async () => {
    root.render(topBarElement(false, undefined, undefined, sessionOverrides));
  });
  return { button: () => container.querySelector('button[aria-label="Refresh"]') };
}

const settle = (ms) => React.act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

/**
 * 点一次刷新，看按钮的最后落点。返回对勾出现的耗时（没出现为 null）。
 * 只断言「上限」会随机器卡顿变脆，所以时间戳只用来证明下限。
 */
async function clickRefreshAndWatch(btn, { tick }) {
  const startedAt = Date.now();
  await React.act(async () => { btn.click(); });
  // 失败会立刻收尾（读接口本地就三十几毫秒），成功则要先转够最短时长——只在前者之外看这个。
  if (tick) {
    assert.equal(btn.getAttribute("aria-busy"), "true", "点下去先转起来");
    assert.equal(btn.querySelector(".lucide-check"), null, "转圈期间不显示对勾");
  }
  let appearedAfter = null;
  for (let waited = 0; waited < (tick ? 3_000 : 800); waited += 25) {
    await settle(25);
    if (btn.querySelector(".lucide-check")) { appearedAfter = Date.now() - startedAt; break; }
  }
  if (!tick) {
    assert.equal(appearedAfter, null, "没刷新成就不许给对勾");
    assert.equal(btn.getAttribute("aria-busy"), null, "转圈收掉了");
    assert.doesNotMatch(btn.className, /has-accent|is-busy/);
    return null;
  }
  assert.ok(appearedAfter !== null, "刷新成功后要出现对勾");
  assert.match(btn.className, /has-accent/);
  for (let waited = 0; waited < 3_000; waited += 25) {
    await settle(25);
    if (!btn.querySelector(".lucide-check")) break;
  }
  assert.equal(btn.querySelector(".lucide-check"), null, "对勾会自己收回");
  return appearedAfter;
}

// 失败时不许谎报成功：外部写入冲突重试后仍失败、`/context` 500 都会让 `refreshSession()`
// 回答 false。顶栏必须只看这个结果，不能按「Promise 结算了」就给对勾。
test("刷新没成功时只收掉转圈，不显示完成对勾", async (t) => {
  const { button } = await mountTopBar(t, { onRefresh: async () => false });
  await clickRefreshAndWatch(button(), { tick: false });
});

test("刷新抛错时同样不给完成对勾", async (t) => {
  t.mock.method(console, "error", () => {});
  const { button } = await mountTopBar(t, {
    onRefresh: async () => { throw new Error("HTTP 500"); },
  });
  await clickRefreshAndWatch(button(), { tick: false });
});

// 成功才给对勾，而且读接口再快也要把转圈留够 500ms——否则本机三十多毫秒就读完，
// 反馈等于没有。
test("刷新成功才出现完成对勾，并且转圈至少留 500ms", async (t) => {
  const { button } = await mountTopBar(t, { onRefresh: async () => true });
  const appearedAfter = await clickRefreshAndWatch(button(), { tick: true });
  assert.ok(appearedAfter >= 450, `转圈至少留 500ms，实测 ${appearedAfter}ms`);
});
