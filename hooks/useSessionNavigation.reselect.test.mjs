import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./useSessionNavigation.ts", import.meta.url), "utf8");

function applySessionSelectionBody() {
  const start = source.indexOf("  const applySessionSelection = useCallback");
  const end = source.indexOf("  const isActiveSession = useCallback", start);
  assert.notEqual(start, -1, "applySessionSelection callback not found");
  assert.notEqual(end, -1, "isActiveSession callback not found after applySessionSelection");
  return source.slice(start, end);
}

// 点会话的统一入口：同一会话只做「收起抽屉 + 定位」，不同会话才重建视图。
function runApplySessionSelection({ active, isMobile = false, isRestore = false }) {
  const state = { selected: [], cwd: [], keyBumps: 0, resets: 0, located: [], drawerClosed: 0, urls: [] };
  const context = vm.createContext({
    activeSessionIdRef: { current: active },
    performance: { clearMarks() {}, mark() {} },
    setNewSessionCwd: (value) => { state.cwd.push(value); },
    setSelectedSession: (value) => { state.selected.push(value); },
    requestSidebarLocate: (sessionId) => { state.located.push(sessionId); },
    bumpSessionKey: () => { state.keyBumps += 1; },
    resetSessionViews: () => { state.resets += 1; },
    setInitialSessionRestored() {},
    isMobile,
    onMobileSelect: () => { state.drawerClosed += 1; },
    suppressCwdBumpRef: { current: false },
    replaceSessionUrl: (sessionId) => { state.urls.push(sessionId); },
    URLSearchParams,
    window: { location: { search: "" } },
    useCallback: (callback) => callback,
  });
  vm.runInContext(stripTypeScriptTypes(`${applySessionSelectionBody()}
    applySessionSelection({ id: "s1", cwd: "/a" }, ${isRestore ? "true" : "false"});
  `), context);
  return state;
}

test("点当前会话不重开会话，只把侧栏定位过去", () => {
  const state = runApplySessionSelection({ active: "s1" });
  assert.deepEqual(state.selected, [], "不重新设置选中的会话");
  assert.deepEqual(state.cwd, [], "不重建新会话视图");
  assert.equal(state.keyBumps, 0, "不重挂聊天子树");
  assert.equal(state.resets, 0, "不重置页面视图");
  assert.deepEqual(state.urls, [], "不改写 URL");
  assert.deepEqual(state.located, ["s1"], "定位到该会话，点击才有回应");
});

test("移动端点当前会话收起抽屉", () => {
  assert.equal(runApplySessionSelection({ active: "s1", isMobile: true }).drawerClosed, 1);
  assert.equal(runApplySessionSelection({ active: "s1", isMobile: false }).drawerClosed, 0);
});

test("不同会话照常重开", () => {
  const state = runApplySessionSelection({ active: "other" });
  assert.equal(state.selected.length, 1);
  assert.equal(state.keyBumps, 1);
  assert.equal(state.resets, 1);
  assert.deepEqual(state.located, ["s1"]);
  assert.deepEqual(state.urls, ["s1"]);
});

test("恢复选择即使落在同一会话也走完整路径", () => {
  const state = runApplySessionSelection({ active: "s1", isRestore: true });
  assert.equal(state.selected.length, 1);
  assert.equal(state.keyBumps, 1);
});
