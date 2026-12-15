import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { renderHook, useCallback, useLayoutEffect, useState } from "../hooks/__fixtures__/react-hook-shim.mjs";
import { agentOverlayTabId } from "./overlay-tabs.ts";

// 和搜索跳转测试一样直接执行 AppShell 的处理函数。延后应用状态更新，覆盖两个归档在同一次渲染前返回。
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const start = source.indexOf("  const handleTerminalClosed = ");
const end = source.indexOf("  // Side tabs follow", start);
assert.ok(start !== -1 && end > start);
const handlers = vm.runInNewContext(`(props) => {
  const {
    overlayTabs, setOverlayTabs, activeOverlayTabId, setActiveOverlayTabId, activeTerminalTabId,
    setActiveTerminalTabId, terminalTabs, fileTabs, closeFilePanel, activatePanelTab, deleteSideChat,
  } = props;
  ${stripTypeScriptTypes(source.slice(start, end))}
  return handleDeleteSideChat;
}`, {
  useCallback, useLayoutEffect, agentOverlayTabId, translate: (key) => key,
  activeFileTabId: null, rightPanelOpen: true, isActiveSession: () => false,
  clearDraft() {}, handleSessionDeleted() {}, clearFileTabs() {}, openFilePanel() {},
  closeFileTab: assert.fail, handleSelectSession: assert.fail,
});

function panel(t, ids) {
  const responses = new Map(ids.map((id) => [id, Promise.withResolvers()]));
  const actions = [];
  const hook = renderHook(({ terminalTabs, fileTabs }) => {
    const [overlayTabs, setOverlayTabs] = useState(() => ids.map((id) => ({ id: agentOverlayTabId(id) })));
    const [activeOverlayTabId, setActiveOverlayTabId] = useState(overlayTabs.at(-1)?.id ?? null);
    const [activeTerminalTabId, setActiveTerminalTabId] = useState(null);
    const archive = handlers({
      overlayTabs, setOverlayTabs, activeOverlayTabId, setActiveOverlayTabId, activeTerminalTabId,
      setActiveTerminalTabId, terminalTabs, fileTabs, deleteSideChat: (id) => responses.get(id).promise,
      activatePanelTab: (id) => actions.push(id), closeFilePanel: () => actions.push("close"),
    });
    return { overlayTabs, setOverlayTabs, activeOverlayTabId, setActiveOverlayTabId, archive };
  }, { terminalTabs: [], fileTabs: [] }, { deferStateUpdaters: true });
  t.after(() => hook.unmount());
  return { hook, responses, actions };
}

test("侧聊归档返回时保留等待期间打开并选中的新标签", async (t) => {
  const { hook, responses, actions } = panel(t, ["a"]);
  const archive = hook.result.archive("a");
  hook.result.setOverlayTabs((tabs) => [...tabs, { id: "server:new" }]);
  hook.result.setActiveOverlayTabId("server:new");
  hook.flush();
  responses.get("a").resolve(null);
  await archive;
  hook.flush();
  assert.deepEqual(Array.from(hook.result.overlayTabs, (tab) => tab.id), ["server:new"]);
  assert.equal(hook.result.activeOverlayTabId, "server:new");
  assert.deepEqual(actions, []);
});

test("两个归档逆序同时返回，不复活已关闭标签，按最新剩余标签切换", async (t) => {
  const { hook, responses, actions } = panel(t, ["keep", "a", "b"]);
  const pending = [hook.result.archive("a"), hook.result.archive("b")];
  responses.get("b").resolve(null);
  responses.get("a").resolve(null);
  await Promise.all(pending);
  hook.flush();
  assert.deepEqual(Array.from(hook.result.overlayTabs, (tab) => tab.id), ["agent:keep"]);
  assert.equal(hook.result.activeOverlayTabId, "agent:keep");
  assert.deepEqual(actions, []);
});

test("最后一个侧聊归档时按当前标签回到终端、保留文件或关闭面板", async (t) => {
  for (const [terminalTabs, fileTabs, expected] of [
    [[{ id: "term" }], [], ["term"]], [[], [{ id: "file" }], []], [[], [], ["close"]],
  ]) {
    const { hook, responses, actions } = panel(t, ["a"]);
    const pending = hook.result.archive("a");
    hook.rerender({ terminalTabs, fileTabs });
    responses.get("a").resolve(null);
    await pending;
    hook.flush();
    assert.equal(hook.result.activeOverlayTabId, null);
    assert.deepEqual(actions, expected);
  }
});
