import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { WorkspaceMcpSection } = await jiti.import("./WorkspaceMcpSection.tsx");
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);
const { resetPolledJsonCacheForTests } = await jiti.import("@/hooks/usePolledJson");

async function setup(t) {
  resetPolledJsonCacheForTests();
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const requests = [];
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url) => new Promise((resolve) => requests.push({ url, resolve })),
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.querySelector("#root");
  const root = createRoot(container);
  t.after(async () => {
    await React.act(() => root.unmount());
    resetPolledJsonCacheForTests();
    dom.window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  const render = async (sessionId, autoPoll = true) => React.act(() => root.render(
    React.createElement(I18nProvider, null, React.createElement(WorkspaceMcpSection, { key: sessionId ?? "new", sessionId, autoPoll })),
  ));
  const respond = async (request, body, ok = true) => React.act(async () => {
    request.resolve({ ok, status: ok ? 200 : 500, json: async () => body });
  });
  const expand = async () => React.act(() => container.querySelector(".workspace-hud-sec-header").click());
  return { container, requests, render, respond, expand };
}

test("工作区启动前不查 MCP，切换后只读当前会话", async (t) => {
  const { requests, render } = await setup(t);
  await render("first", false);
  await render("second", false);
  assert.equal(requests.length, 0);
  await render("second", true);
  assert.deepEqual(requests.map(({ url }) => url), ["/api/agent/second?view=mcp"]);
});

test("已启用但未连接时显示数量与未连接状态", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("session-a");
  await respond(requests[0], { sessionId: "session-a", live: true, servers: [
    { name: "docs", scope: "global", state: "not-connected" },
  ] });
  assert.equal(container.querySelector(".workspace-hud-count").textContent, "0/1");
  await expand();
  assert.match(container.textContent, /docsNot connected/);
  assert.equal(requests.length, 1, "展开菜单只展示只读快照");
});

test("MCP 栏目展开显示当前会话连接和各自状态", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("session-a");
  assert.equal(requests[0].url, "/api/agent/session-a?view=mcp");
  await respond(requests[0], { sessionId: "session-a", live: true, servers: [
    { name: "docs", scope: "global", state: "ready" },
    { name: "search", scope: "project", state: "connecting" },
    { name: "auth", scope: "global", state: "needs-auth" },
    { name: "broken", scope: "global", state: "failed" },
  ] });
  assert.equal(container.querySelector(".workspace-hud-count").textContent, "1/4");
  const header = container.querySelector(".workspace-hud-sec-header");
  assert.equal(header.textContent.includes("MCP"), true, "保留 MCP 文字标题");
  assert.equal(header.getAttribute("aria-label"), "MCP 1/4");
  assert.equal(container.querySelector(".workspace-hud-sec-list"), null);
  await expand();
  assert.equal(container.querySelector("[aria-expanded]").getAttribute("aria-expanded"), "true");
  assert.equal(container.querySelectorAll(".workspace-hud-row").length, 4);
  assert.match(container.textContent, /docsConnected/);
  assert.match(container.textContent, /searchConnecting/);
  assert.match(container.textContent, /authNeeds sign-in/);
  assert.match(container.textContent, /brokenDid not connect/);
});

test("切换会话立即清空旧列表，迟到响应不覆盖新会话", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("session-a");
  await render("session-b");
  await respond(requests[1], { sessionId: "session-b", live: true, servers: [{ name: "only-b", scope: "project", state: "ready" }] });
  await expand();
  await respond(requests[0], { sessionId: "session-a", live: true, servers: [{ name: "only-a", scope: "global", state: "ready" }] });
  assert.match(container.textContent, /only-b/);
  assert.doesNotMatch(container.textContent, /only-a/);
  await render(null);
  // 栏目开合已保存在前端缓存：切到无会话的新实例仍保持展开，无需再次点击。
  assert.ok(container.querySelector(".workspace-hud-sec-list"));
  assert.equal(requests.length, 2);
  assert.doesNotMatch(container.textContent, /only-b/);
  assert.match(container.textContent, /No MCP connections/);
});

test("读取失败可重试，已回收会话显示无连接且不重启", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("session-a");
  await respond(requests[0], { error: "read failed" }, false);
  await expand();
  assert.match(container.textContent, /Could not read MCP status/);
  await React.act(() => container.querySelector(".workspace-hud-mini-btn").click());
  await respond(requests[1], { sessionId: "session-a", live: false, servers: [] });
  assert.match(container.textContent, /Session is not running/);
  assert.equal(container.querySelector("[role=alert]"), null);
});

test("适配器未连接显示 0/1，连接后显示 1/1；空的内置列表不覆盖适配器计数", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("adapter");
  await respond(requests[0], { sessionId: "adapter", live: true, counts: { connected: 0, total: 1 }, servers: [] });
  const count = () => container.querySelector(".workspace-hud-count").textContent;
  assert.equal(count(), "0/1");
  assert.equal(container.querySelector(".workspace-hud-sec-header").title, "0 connected / 1 enabled");
  await expand();
  assert.match(container.textContent, /0 connected \/ 1 enabled/);
  assert.doesNotMatch(container.textContent, /No MCP connections/);
  assert.equal(requests.length, 1, "展开不触发连接或额外请求");
  await React.act(() => document.dispatchEvent(new window.Event("visibilitychange")));
  await respond(requests[1], { sessionId: "adapter", live: true, counts: { connected: 1, total: 1 }, servers: [] });
  assert.equal(count(), "1/1");
  assert.match(container.textContent, /1 connected \/ 1 enabled/);
});

test("适配器未提供计数时显示未知，不误报成 0/0", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("adapter");
  await respond(requests[0], { sessionId: "adapter", live: true, counts: null, servers: [] });
  assert.equal(container.querySelector(".workspace-hud-count").textContent, "—");
  await expand();
  assert.match(container.textContent, /MCP counts are unavailable/);
  assert.doesNotMatch(container.textContent, /No MCP connections/);
});

test("展示 MCP 启用与连接状态，点击可展开/收起工具名称列表", async (t) => {
  const { container, requests, render, respond, expand } = await setup(t);
  await render("session-tools");
  await respond(requests[0], {
    sessionId: "session-tools",
    live: true,
    servers: [
      {
        name: "magpie",
        scope: "global",
        state: "ready",
        enabled: true,
        tools: ["magpie-artifacts__publish_artifact", "magpie-image__generate_image"],
        toolCount: 2,
      },
      {
        name: "old-mcp",
        scope: "global",
        state: "disabled",
        enabled: false,
      },
    ],
  });
  assert.equal(container.querySelector(".workspace-hud-count").textContent, "1/1");
  await expand();
  const rows = container.querySelectorAll(".workspace-hud-mcp-item .workspace-hud-row");
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /magpie.*Connected · Enabled/);
  assert.match(rows[1].textContent, /old-mcp.*Disabled/);
  assert.equal(container.querySelector(".workspace-hud-mcp-tools"), null);

  await React.act(() => rows[0].click());
  const toolNodes = [...container.querySelectorAll(".workspace-hud-mcp-tool")];
  assert.deepEqual(toolNodes.map((node) => node.textContent), [
    "magpie-artifacts__publish_artifact",
    "magpie-image__generate_image",
  ]);

  // 再次点击收起
  await React.act(() => rows[0].click());
  assert.equal(container.querySelector(".workspace-hud-mcp-tools"), null);

  // 点击无工具的禁用服务器显示空提示
  await React.act(() => rows[1].click());
  assert.match(container.querySelector(".workspace-hud-mcp-tool-empty").textContent, /No tools available/);
});
