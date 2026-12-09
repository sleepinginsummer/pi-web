import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";
import { chromium } from "playwright";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom.window : dom.window[name] });
}
dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { TeamSidebarSection } = await jiti.import("../components/TeamSidebarSection.tsx");
const { I18nContext } = await jiti.import("../hooks/useI18n.tsx");
const { createEnglishTestProvider } = await import("../components/__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);

// 使用真实 React 表单检查确认流程；真实 Chromium 检查侧栏 transform 下的模态布局。
test("团队编辑回填、二次确认、取消保留草稿、错误可见及目录展示", async (t) => {
  const team = { id: "team-1", name: "原团队", prompt: "原目标", createdAt: 1, updatedAt: 10, cards: [], members: [
    { id: "l", sessionId: "leader-session", role: "leader", name: "leader", title: "负责人", prompt: "拆分任务", cwd: "/repo", createdAt: 1 },
    { id: "d", sessionId: "dev-session", role: "member", name: "dev", title: "开发", prompt: "开发", cwd: "/other", createdAt: 2 },
  ] };
  const writes = [];
  const changes = [];
  let fail = true;
  t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
    if (init.method === "POST") {
      writes.push(JSON.parse(init.body));
      if (fail) return Response.json({ error: "团队已发生变化，请重新打开" }, { status: 409 });
      return Response.json({ team: { ...team, name: "新团队", members: [{ ...team.members[0], sessionId: "new-session", cwd: "/new" }] } });
    }
    return Response.json({ modelList: [] });
  });
  let browser;
  try {
    render(React.createElement(I18nProvider, null, React.createElement("div", { style: { transform: "translateX(0)", width: 280 } },
      React.createElement(TeamSidebarSection, { teams: [team], selectedSessionId: null, runningSessionIds: new Set(),
        awaitingInputSessionIds: new Set(), unreadSessionIds: new Set(), defaultCwd: "/tmp", onSelectMemberSession() {},
        onOpenBoard() {}, onTeamsChanged(value) { changes.push(value); } }))));
    const directory = screen.getByRole("button", { name: "Working directory：/repo" });
    assert.equal(directory.textContent, "repo");
    fireEvent.pointerEnter(directory, { pointerType: "mouse" });
    assert.equal(screen.getByRole("tooltip").textContent, "/repo");
    fireEvent.pointerLeave(directory, { pointerType: "mouse" });
    assert.equal(screen.queryByRole("tooltip"), null);
    fireEvent.click(directory);
    assert.equal(screen.getByRole("tooltip").textContent, "/repo");
    fireEvent.click(directory);
    assert.equal(screen.queryByRole("tooltip"), null);
    assert.ok(screen.getByRole("button", { name: /dev 开发/ }), "点按目录不应收起团队成员");
    assert.ok(screen.getAllByTitle("/other").length > 0);
    fireEvent.click(screen.getByRole("button", { name: "原团队 Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Edit team" });
    assert.equal(dialog.open, true);
    const inputs = dialog.querySelectorAll("input");
    assert.deepEqual([...inputs].map((input) => input.value), ["原团队", "leader", "/repo"]);
    assert.deepEqual([...dialog.querySelectorAll("textarea")].map((input) => input.value), ["原目标", "拆分任务"]);
    fireEvent.change(inputs[0], { target: { value: "新团队" } });
    fireEvent.change(inputs[2], { target: { value: "/new" } });
    fireEvent.submit(dialog.querySelector("form"));
    assert.equal(writes.length, 0, "首次保存只能进入确认");
    assert.match(screen.getByRole("alert").textContent, /all 2 current members/);
    assert.equal(dialog.querySelector("fieldset").disabled, true);
    fireEvent.click(screen.getByRole("button", { name: "Back to editing" }));
    assert.equal(writes.length, 0);
    assert.equal(inputs[0].value, "新团队");
    assert.equal(dialog.querySelector("fieldset").disabled, false);

    browser = await chromium.launch();
    const page = await browser.newPage();
    for (const width of [320, 1024]) {
      await page.setViewportSize({ width, height: 500 });
      await page.setContent('<style>*{box-sizing:border-box}body{margin:0;--bg:white;--text:black;--border:#ddd}</style>' + document.body.innerHTML);
      await page.evaluate(() => { const d = document.querySelector("dialog"); d.removeAttribute("open"); d.showModal(); });
      const bounds = await page.locator("dialog").boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, `原生模态不能被侧栏裁切: ${width}, ${JSON.stringify(bounds)}`);
      assert.ok(bounds.width > 280, "窄侧栏不能限制编辑表单宽度");
      const save = page.getByRole("button", { name: "Save", exact: true });
      await save.scrollIntoViewIfNeeded();
      assert.equal(await save.isVisible(), true);
    }

    fireEvent.submit(dialog.querySelector("form"));
    fireEvent.submit(dialog.querySelector("form"));
    await waitFor(() => assert.ok(screen.getByText("团队已发生变化，请重新打开")));
    assert.equal(changes.length, 0);
    assert.equal(inputs[0].value, "新团队");
    fail = false;
    await waitFor(() => assert.equal(screen.getByRole("button", { name: "Confirm rebuild" }).disabled, false));
    fireEvent.submit(dialog.querySelector("form"));
    await waitFor(() => assert.equal(changes.length, 1));
    assert.deepEqual(writes[1], { name: "新团队", prompt: "原目标", leaderName: "leader", leaderPrompt: "拆分任务",
      confirmRebuild: true, expectedUpdatedAt: 10, cwd: "/new" });
    assert.deepEqual(changes[0], { sessionId: "new-session", cwd: "/new" });
    assert.equal(screen.queryByRole("dialog"), null);
  } finally {
    await browser?.close();
    cleanup();
  }
});

test("创建团队预填可修改的 Leader 提示词，不显示职位字段，允许清空默认提示词", async (t) => {
  const { DEFAULT_TEAM_LEADER_PROMPT } = await jiti.import("../lib/team-types.ts");
  const writes = [];
  t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
    if (init.method === "POST") {
      writes.push(JSON.parse(init.body));
      return Response.json({ team: { id: "new-team", members: [] } });
    }
    return Response.json({ modelList: [] });
  });
  try {
    render(React.createElement(I18nProvider, null, React.createElement(TeamSidebarSection, {
      teams: [], selectedSessionId: null, runningSessionIds: new Set(), awaitingInputSessionIds: new Set(),
      unreadSessionIds: new Set(), defaultCwd: "/repo", onSelectMemberSession() {}, onOpenBoard() {}, onTeamsChanged() {},
    })));
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const dialog = screen.getByRole("dialog", { name: "Create team" });
    assert.equal(screen.queryByText("Leader title"), null);
    const fields = dialog.querySelectorAll("textarea");
    assert.equal(fields[1].value, DEFAULT_TEAM_LEADER_PROMPT);
    assert.match(fields[1].value, /验收标准/);
    fireEvent.change(fields[1], { target: { value: "" } });
    fireEvent.change(dialog.querySelector("input"), { target: { value: "测试团队" } });
    fireEvent.submit(dialog.querySelector("form"));
    await waitFor(() => assert.equal(writes.length, 1));
    assert.equal(writes[0].leaderPrompt, "");
    assert.equal(Object.hasOwn(writes[0], "leaderTitle"), false);
  } finally {
    cleanup();
  }
});

test("成员编辑入口：回填并 PATCH，工作目录只读，工具档位回填", async (t) => {
  const team = { id: "team-edit-member", name: "编辑组", prompt: "目标", createdAt: 1, updatedAt: 5, members: [
    { id: "l", sessionId: "leader-session", role: "leader", name: "leader", title: "负责人", prompt: "拆任务", cwd: "/repo", createdAt: 1 },
    { id: "d", sessionId: "dev-session", role: "member", name: "dev", title: "开发", prompt: "写代码", cwd: "/repo", createdAt: 2, tools: "read-only" },
  ] };
  const requests = [];
  const changes = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if (init.method === "PATCH") {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return Response.json({ member: { ...team.members[1], title: "高级开发" } });
    }
    return Response.json({ modelList: [], thinkingLevels: {} });
  });
  try {
    render(React.createElement(I18nProvider, null, React.createElement(TeamSidebarSection, {
      teams: [team], selectedSessionId: null, runningSessionIds: new Set(), awaitingInputSessionIds: new Set(),
      unreadSessionIds: new Set(), defaultCwd: "/repo", onSelectMemberSession() {}, onOpenBoard() {},
      onTeamsChanged(value) { changes.push(value); },
    })));
    fireEvent.click(screen.getByRole("button", { name: "Edit member dev" }));
    const dialog = screen.getByRole("dialog");
    assert.match(dialog.textContent, /Edit member/);
    const inputs = dialog.querySelectorAll("input");
    assert.deepEqual([...inputs].map((input) => input.value), ["dev", "开发", "/repo"]);
    assert.equal(inputs[2].disabled, true, "工作目录随会话固定，编辑时只读");
    const selects = dialog.querySelectorAll("select");
    assert.equal(selects[3].value, "read-only", "工具档位回填成员当前值");

    fireEvent.change(inputs[1], { target: { value: "高级开发" } });
    fireEvent.submit(dialog.querySelector("form"));
    await waitFor(() => assert.equal(requests.length, 1));
    assert.equal(requests[0].url, "/api/teams/team-edit-member/members/d");
    assert.deepEqual(requests[0].body, { name: "dev", title: "高级开发", prompt: "写代码" });
    await waitFor(() => assert.equal(changes.length, 1));
    assert.equal(changes[0], undefined, "保存后只刷新团队，不切换会话");
    assert.equal(screen.queryByRole("dialog"), null);
  } finally {
    cleanup();
  }
});

test("思考强度按所选模型过滤并在切模时收回，工具档位默认 configured", async (t) => {
  const team = { id: "team-filter", name: "过滤组", prompt: "", createdAt: 1, updatedAt: 2, members: [
    { id: "l", sessionId: "leader-session", role: "leader", name: "leader", title: "负责人", prompt: "", cwd: "/repo", createdAt: 1 },
  ] };
  const modelList = [
    { id: "qwen3-max", name: "Qwen3 Max", provider: "qwen", providerName: "Qwen" },
    { id: "gpt-5.5", name: "GPT-5.5", provider: "openai", providerName: "OpenAI" },
  ];
  const thinkingLevels = {
    "qwen:qwen3-max": ["off", "minimal", "low", "medium", "high", "xhigh"],
    "openai:gpt-5.5": ["off", "low", "high"],
  };
  const writes = [];
  t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
    if (init.method === "POST") {
      writes.push(JSON.parse(init.body));
      return Response.json({ member: { id: "m-new", sessionId: "s-new", name: "dev", role: "member", title: "", prompt: "", cwd: "/repo", createdAt: 3 } });
    }
    return Response.json({ modelList, thinkingLevels });
  });
  try {
    render(React.createElement(I18nProvider, null, React.createElement(TeamSidebarSection, {
      teams: [team], selectedSessionId: null, runningSessionIds: new Set(), awaitingInputSessionIds: new Set(),
      unreadSessionIds: new Set(), defaultCwd: "/repo", onSelectMemberSession() {}, onOpenBoard() {}, onTeamsChanged() {},
    })));
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog");
    const selects = () => dialog.querySelectorAll("select");
    await waitFor(() => assert.equal(selects()[1].querySelectorAll("option").length, 3), { timeout: 2000 });
    assert.equal(selects()[3].value, "configured", "工具档位默认跟随设置");

    fireEvent.change(selects()[1], { target: { value: "qwen:qwen3-max" } });
    await waitFor(() => assert.equal(selects()[2].querySelectorAll("option").length, 7));
    const qwenLevels = [...selects()[2].querySelectorAll("option")].map((option) => option.value);
    assert.equal(qwenLevels.includes("max"), false, "qwen 最高只到 xhigh，不该出现 max");
    assert.equal(qwenLevels.includes("xhigh"), true);

    fireEvent.change(selects()[2], { target: { value: "xhigh" } });
    fireEvent.change(selects()[1], { target: { value: "openai:gpt-5.5" } });
    await waitFor(() => assert.equal(selects()[2].value, "high"), { timeout: 2000 });
    assert.deepEqual([...selects()[2].querySelectorAll("option")].map((option) => option.value), ["auto", "off", "low", "high"]);

    fireEvent.change(selects()[3], { target: { value: "read-only" } });
    fireEvent.change(dialog.querySelectorAll("input")[0], { target: { value: "dev" } });
    fireEvent.submit(dialog.querySelector("form"));
    await waitFor(() => assert.equal(writes.length, 1));
    assert.deepEqual(writes[0], {
      name: "dev", title: "", prompt: "",
      provider: "openai", modelId: "gpt-5.5", thinkingLevel: "high", tools: "read-only",
    });
  } finally {
    cleanup();
  }
});

test("成员行显示当前在做什么：运行中显示本轮任务，空闲显示上一轮结论，暂停显示原因", async (t) => {
  const member = { role: "member", prompt: "", cwd: "/repo", createdAt: 2 };
  const team = { id: "team-activity", name: "活动组", prompt: "", createdAt: 1, updatedAt: 3, members: [
    { ...member, id: "l", sessionId: "leader-session", name: "leader", title: "负责人", createdAt: 1, lastActivity: { at: 2, summary: "拆分任务完成" } },
    { ...member, id: "d1", sessionId: "dev-1", name: "dev-1", title: "开发", lastActivity: { at: 3, summary: "修复登录超时" } },
    { ...member, id: "d2", sessionId: "dev-2", name: "dev-2", title: "审核", lastActivity: { at: 4, summary: "补充回归测试" } },
    { ...member, id: "d3", sessionId: "dev-3", name: "dev-3", title: "开发", paused: true, pausedReason: "等模型切换", createdAt: 5 },
    { ...member, id: "d4", sessionId: "dev-4", name: "dev-4", title: "开发", createdAt: 6 },
  ] };
  t.mock.method(globalThis, "fetch", async () => Response.json({ modelList: [], thinkingLevels: {} }));
  try {
    render(React.createElement(I18nProvider, null, React.createElement(TeamSidebarSection, {
      teams: [team], selectedSessionId: null,
      runningSessionIds: new Set(["leader-session", "dev-1"]),
      awaitingInputSessionIds: new Set(), unreadSessionIds: new Set(),
      defaultCwd: "/repo", onSelectMemberSession() {}, onOpenBoard() {}, onTeamsChanged() {},
    })));
    // 测试用的 I18nProvider 固定英文，所以这里断言的是 en 词条。
    assert.ok(screen.getByTitle("Working: 修复登录超时"), "运行中的成员显示本轮任务");
    assert.ok(screen.getByTitle("Working: 拆分任务完成"), "Leader 运行中同样显示任务");
    assert.ok(screen.getByTitle("补充回归测试"), "空闲成员显示上一轮结论，不加 Working 前缀");
    // 暂停图标本身也带这个 title，这里只认显示文字的那个节点。
    assert.ok(
      screen.getAllByTitle("Paused: 等模型切换").some((node) => node.textContent === "Paused: 等模型切换"),
      "暂停的成员显示暂停原因",
    );
    assert.equal(screen.queryByText("修复登录超时"), null, "不重复渲染同一段文字");
  } finally {
    cleanup();
  }
});
