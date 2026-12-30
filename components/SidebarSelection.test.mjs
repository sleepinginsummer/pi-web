import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { selectionPlan, useSidebarBatch } = await jiti.import("./SidebarSelection.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const child = (id, parentSessionId) => ({ id, relation: { kind: "subagent", parentSessionId } });
const sessions = [{ id: "a" }, child("b", "a"), child("c", "b"), { id: "fork", parentSession: "a" }];

test("子代理级联与勾选顺序无关，单选子代理不删除父会话或普通分叉", () => {
  for (const ids of [["a"], ["b", "a"], ["a", "c"], ["c", "b", "a"]]) {
    const plan = selectionPlan(new Set(ids), sessions);
    assert.deepEqual(plan.roots, ["a"]);
    assert.deepEqual(plan.inherited, new Set(["b", "c"]));
    assert.equal(plan.count, 3);
  }
  assert.deepEqual(selectionPlan(new Set(["b"]), sessions).inherited, new Set(["c"]));
});

test("取消确认不提交，父子去重，失败保留勾选，团队请求带原会话身份", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const requests = [], results = [];
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, init) => {
      assert.equal(init.method, "DELETE");
      requests.push(url);
      return requests.length === 2 ? Response.json({ error: "busy" }, { status: 409 }) : Response.json({ ok: true });
    } };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import("react-dom/client");
  const container = window.document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await React.act(() => root.unmount());
    window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  const teams = [{ id: "t", members: [{ id: "m", name: "L", role: "leader", sessionId: "l" }] }];
  let batch;
  function App() {
    batch = useSidebarBatch("pinned", sessions, [...teams], (...result) => results.push(result));
    return batch.controls;
  }
  const click = label => React.act(async () => [...container.querySelectorAll("button")].find(el => el.textContent === label).click());
  await React.act(() => root.render(React.createElement(I18nProvider, null, React.createElement(App))));
  await React.act(() => batch.toggleMode());
  await React.act(() => { for (const id of ["c", "a", "l"]) batch.selection.toggle(id); });
  assert.match(container.textContent, /已选 4 项/);
  await click("删除");
  assert.match(container.textContent, /无法恢复/);
  assert.match(container.textContent, /Leader/);
  await click("取消");
  assert.deepEqual(requests, []);
  await click("归档");
  await click("确认归档");
  assert.deepEqual(requests, ["/api/sessions/a", "/api/teams/t/members/m?mode=archive&sessionId=l"]);
  assert.deepEqual(results[0][0], ["a", "b", "c"]);
  assert.match(results[0][1], /busy/);
  assert.deepEqual(batch.selection.selected, new Set(["l"]));
  await click("删除");
  // 轮询发现 Leader 已换会话，仍须向旧成员接口提交原会话身份，避免误删。
  teams[0].members[0].sessionId = "replacement";
  await React.act(() => root.render(React.createElement(I18nProvider, null, React.createElement(App))));
  await click("确认删除");
  assert.equal(requests[2], "/api/teams/t/members/m?mode=permanent&sessionId=l");
  assert.equal(batch.selection, null);
});
