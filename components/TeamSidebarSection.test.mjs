import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
afterEach(cleanup);
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { SidebarSelection } = await jiti.import("./SidebarSelection.tsx");
const { TeamSidebarSection } = await jiti.import("./TeamSidebarSection.tsx");

function child(id, parentSessionId) {
  return { id, relation: { kind: "subagent", parentSessionId, description: id } };
}

function mount(options = {}) {
  const toggles = [];
  const opened = [];
  const props = {
    teams: [{ id: "team", name: "Team", members: [
      { id: "m", role: "member", sessionId: "dev", name: "Dev", cwd: "/dev" },
      { id: "l", role: "leader", sessionId: "lead", name: "Leader", cwd: "/lead" },
    ] }],
    sessions: [child("nested", "one"), child("one", "lead"), child("two", "dev"),
      child("one", "nested"), child("lead", "nested"), child("dev", "lead"),
      child("orphan", "unknown"), { id: "side", relation: { kind: "side", parentSessionId: "lead" } },
      { id: "fork", parentSessionId: "lead", relation: { kind: "fork" } }],
    selectedSessionId: "dev", runningSessionIds: new Set(), awaitingInputSessionIds: new Set(), unreadSessionIds: new Set(),
    onSelectMemberSession: (...args) => opened.push(args),
  };
  const view = (state) => React.createElement(I18nProvider, null, React.createElement(SidebarSelection.Provider, {
    value: typeof state === "function" ? state : state && { selected: new Set(), inherited: new Set(), locked: false, toggle: id => toggles.push(id), ...state },
  }, React.createElement(TeamSidebarSection, props)));
  const result = render(view(options));
  return { toggles, opened, update: state => result.rerender(view(state)) };
}

test("团队成员修饰键点击进入多选，普通点击仍打开", () => {
  const ids = [];
  const { opened } = mount(id => ids.push(id));
  for (const key of ["ctrlKey", "shiftKey", "metaKey"]) fireEvent.click(screen.getByText("Dev"), { [key]: true });
  assert.deepEqual(ids, ["dev", "dev", "dev"]);
  assert.deepEqual(opened, []);
  fireEvent.click(screen.getByText("Dev"));
  assert.deepEqual(opened, [["dev", "/dev"]]);
});
test("多选按成员展开嵌套子代理，过滤侧聊和分叉，环与重复记录只显示一次", () => {
  const { toggles, opened, update } = mount({ selected: new Set(["one"]) });
  const boxes = screen.getAllByRole("checkbox");
  assert.deepEqual(boxes.map(box => box.labels[0].textContent.replace("★", "").trim()), ["Leader", "one", "nested", "Dev", "two"]);
  assert.deepEqual(boxes.map(box => box.checked), [false, true, false, false, false]);
  assert.deepEqual(screen.getAllByRole("button").map(button => button.textContent), ["Team", "lead"]);
  fireEvent.click(screen.getByText("Leader"));
  fireEvent.click(boxes[1]);
  fireEvent.click(screen.getByText("nested"));
  fireEvent.click(screen.getByText("Dev"));
  assert.deepEqual(toggles, ["lead", "one", "nested", "dev"]);
  assert.deepEqual(opened, []);
  fireEvent.click(screen.getByText("Team"));
  assert.equal(screen.queryByRole("checkbox"), null);
  fireEvent.click(screen.getByText("Team"));
  update(null);
  assert.equal(screen.queryByRole("checkbox"), null);
  assert.equal(screen.queryByText("nested"), null);
  fireEvent.click(screen.getByText("Dev"));
  assert.deepEqual(opened, [["dev", "/dev"]]);
  assert.ok(screen.getAllByRole("button").length > 3);
});

test("继承行勾选禁用，锁定时所有行保留勾选状态且不可切换", () => {
  const state = { inherited: new Set(["lead", "nested"]), selected: new Set(["dev"]) };
  const { toggles, opened, update } = mount(state);
  for (const locked of [false, true]) {
    update({ ...state, locked });
    const boxes = screen.getAllByRole("checkbox");
    assert.deepEqual(boxes.map(box => box.checked), [true, false, true, true, false]);
    assert.deepEqual(boxes.map(box => box.disabled), [true, locked, true, locked, locked]);
    for (const box of boxes.filter(box => box.disabled)) {
      fireEvent.click(box.labels[0]);
      box.click();
    }
  }
  assert.deepEqual(toggles, []);
  assert.deepEqual(opened, []);
});
