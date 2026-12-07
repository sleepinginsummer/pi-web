import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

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

function renderTopBar(isMobile, outline = { available: false, open: false, onToggle() {} }, workspaceToolbarRef, sessionOverrides = {}) {
  return renderToStaticMarkup(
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
      })),
  );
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
  // 计时器也要清：否则过期的那次仍会在 15 秒后动状态。
  assert.match(topBarSource, /if \(refreshTimerRef\.current\) clearTimeout\(refreshTimerRef\.current\);/);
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
