import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { samePortablePath } from "../lib/path-equality.ts";
import { resolveSessionLocateView } from "../lib/session-locate.ts";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");

function sliceEffect() {
  const start = source.indexOf("  const handledProjectLocateRevisionRef = useRef<number | null>(null);");
  const end = source.indexOf("  // 双击导轨红点", start);
  assert.notEqual(start, -1, "locate effect start not found");
  assert.notEqual(end, -1, "locate effect end not found");
  return source.slice(start, end);
}

/**
 * 直接执行 SessionSidebar 的定位 effect 本体（连同 refs），用可变上下文模拟
 * 「偏好稍后返回」与视图切换。返回的 run() 相当于一次渲染后的 effect 执行。
 */
function createHarness({ railView = "projects" } = {}) {
  const effects = [];
  const railChanges = [];
  const openedProjects = [];
  const context = vm.createContext({
    resolveSessionLocateView,
    samePortablePath,
    useRef: (value) => ({ current: value }),
    useEffect: (callback) => { effects.push(callback); },
    sidebarProjectPath: (session) => session.cwd,
    openProject: (path) => { openedProjects.push(path); },
    effectiveLocateRequest: { sessionId: "s1", revision: 7 },
    manualLocate: null,
    visibleSessions: [{ id: "s1", cwd: "/repo", path: "/s1.jsonl", created: "", modified: "", messageCount: 1, firstMessage: "hi" }],
    preferencesReady: false,
    projectGroups: [{ path: "/repo", worktrees: [] }],
    topPinnedIds: new Set(),
    teamMemberSessionIds: new Set(),
    railView,
    setRailView: (view) => {
      context.railView = view;
      railChanges.push(view);
    },
  });

  const { handledProjectLocateRevisionRef } = vm.runInContext(
    stripTypeScriptTypes(`${sliceEffect()}
      ({ handledProjectLocateRevisionRef });
    `),
    context,
  );
  return {
    context,
    handledProjectLocateRevisionRef,
    run: () => effects[0](),
    railChanges,
    openedProjects,
  };
}

test("首份偏好未返回时不按空置顶集合消费定位请求，偏好到达后才切到置顶", () => {
  const harness = createHarness();
  harness.run();
  assert.equal(harness.context.railView, "projects", "不能先误判为项目视图");
  assert.deepEqual(harness.railChanges, [], "不改视图");
  assert.equal(harness.handledProjectLocateRevisionRef.current, null, "revision 不能被永久消费");

  // 模拟偏好 GET 返回：目标在顶部置顶里。
  harness.context.topPinnedIds.add("s1");
  harness.run();
  assert.deepEqual(harness.railChanges, ["pinned"]);
  assert.equal(harness.handledProjectLocateRevisionRef.current, 7);
});

test("手动定位遇到偏好加载中时保留点击，加载结束后再展开项目", () => {
  const harness = createHarness({ railView: "pinned" });
  harness.context.manualLocate = harness.context.effectiveLocateRequest = { sessionId: "s1", revision: 9 };
  harness.run();
  assert.deepEqual(harness.railChanges, []);
  harness.context.preferencesReady = true;
  harness.run();
  harness.run();
  assert.deepEqual(harness.railChanges, ["projects"]);
  assert.deepEqual(harness.openedProjects, ["/repo"]);
});
test("已知待置顶的会话不等偏好，直接定位到置顶树", () => {
  const harness = createHarness();
  harness.context.topPinnedIds.add("s1");
  harness.run();
  assert.deepEqual(harness.railChanges, ["pinned"]);
  assert.equal(harness.handledProjectLocateRevisionRef.current, 7);
});

test("偏好明确失败后按当前真实集合定位，不再卡住请求", () => {
  const harness = createHarness();
  harness.context.preferencesReady = true;
  harness.run();
  assert.deepEqual(harness.railChanges, [], "已在项目视图，不需要重复切换");
  assert.deepEqual(harness.openedProjects, ["/repo"]);
  assert.equal(harness.handledProjectLocateRevisionRef.current, 7);
});

test("顶部置顶优先于团队，避免定位到错误的互斥视图", () => {
  const harness = createHarness();
  harness.context.preferencesReady = true;
  harness.context.teamMemberSessionIds.add("s1");
  harness.context.topPinnedIds.add("s1");
  harness.run();
  assert.deepEqual(harness.railChanges, ["pinned"]);
});

test("偏好就绪后团队会话仍定位到团队视图", () => {
  const harness = createHarness();
  harness.context.preferencesReady = true;
  harness.context.teamMemberSessionIds.add("s1");
  harness.run();
  assert.deepEqual(harness.railChanges, ["teams"]);
  assert.equal(harness.handledProjectLocateRevisionRef.current, 7);
});
