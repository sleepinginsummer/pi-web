import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const {
  emptySidebarPreferences,
  orderProjectsByPreference,
  parseSidebarPreferences,
  reconcileSessionPreferenceOrder,
  rebaseSidebarPreferenceAction,
  reduceSidebarPreferences,
} = await createJiti(import.meta.url).import("./sidebar-preference-state.ts");
const {
  SidebarPreferencesConflictError,
  readSidebarPreferences,
  removeSidebarPreferenceIds,
  updateSidebarPreferences,
} = await createJiti(import.meta.url).import("./sidebar-preferences.ts");

test("旧目录 Pin 字段被忽略且不影响排序和会话 Pin", () => {
  const state = parseSidebarPreferences({
    ...emptySidebarPreferences(),
    revision: 3,
    projectOrder: ["/b", "/a"],
    pinnedProjectPaths: ["/a"],
    pinnedSessionIds: ["s1"],
  });
  assert.equal(Object.hasOwn(state, "pinnedProjectPaths"), false);
  assert.equal(state.revision, 3);
  assert.deepEqual(state.projectOrder, ["/b", "/a"]);
  assert.deepEqual(state.pinnedSessionIds, ["s1"]);
});

test("目录和会话顺序使用同一动作归约器", () => {
  let state = emptySidebarPreferences();
  state = reduceSidebarPreferences(state, {
    type: "move_project",
    source: "/b",
    target: "/a",
    visibleIds: ["/a", "/b", "/c"],
  }, true);
  state = reduceSidebarPreferences(state, {
    type: "move_session",
    source: "s3",
    target: "s1",
    visibleIds: ["s1", "s2", "s3"],
  }, true);

  assert.deepEqual(state.projectOrder, ["/b", "/a", "/c"]);
  assert.deepEqual(state.sessionOrder, ["s3", "s1", "s2"]);
  assert.equal(state.revision, 2);
});

test("Pin 动作与一次性旧偏好迁移不会复活已取消标记", () => {
  const migrated = reduceSidebarPreferences(emptySidebarPreferences(), {
    type: "merge_legacy",
    sessionOrder: ["s2", "s1"],
    pinnedSessionIds: ["s1"],
  }, true);
  const unpinned = reduceSidebarPreferences(migrated, {
    type: "set_session_pinned",
    sessionId: "s1",
    pinned: false,
  }, true);
  const repeatedMigration = reduceSidebarPreferences(unpinned, {
    type: "merge_legacy",
    sessionOrder: ["s1", "s2"],
    pinnedSessionIds: ["s1"],
  }, true);

  assert.equal(repeatedMigration, unpinned);
  assert.deepEqual(repeatedMigration.pinnedSessionIds, []);
  assert.equal(repeatedMigration.legacyMigrationCompleted, true);
});

test("删除增量只清理明确移除的顺序与 Pin 标识", () => {
  const current = {
    ...emptySidebarPreferences(),
    projectOrder: ["/a", "/b"],
    sessionOrder: ["s1", "s2"],
    pinnedSessionIds: ["s1", "s2"],
  };
  const withoutProject = reduceSidebarPreferences(current, { type: "remove_projects", ids: ["/a"] }, true);
  const next = reduceSidebarPreferences(withoutProject, { type: "remove_sessions", ids: ["s1"] }, true);

  assert.deepEqual(next.projectOrder, ["/b"]);
  assert.deepEqual(next.sessionOrder, ["s2"]);
  assert.deepEqual(next.pinnedSessionIds, ["s2"]);
});

test("排序补齐新对象并清理已不存在对象", () => {
  assert.deepEqual(orderProjectsByPreference(["/c", "/a", "/b"], ["/b", "/missing"]), ["/a", "/c", "/b"]);
  assert.deepEqual(reconcileSessionPreferenceOrder([
    { id: "new", created: "2026-02-02" },
    { id: "old", created: "2026-01-01" },
  ], ["missing", "old"]), ["new", "old"]);
});

test("新增目录置于顶部且刷新后保留已有目录的手动顺序", () => {
  const projects = ["/new", "/a", "/b", "/c", "/new"];
  const storedOrder = ["/c", "/a", "/b"];
  const expected = ["/new", "/c", "/a", "/b"];
  assert.deepEqual(orderProjectsByPreference(projects, storedOrder), expected);
  // 列表接口返回顺序改变时，仍使用相同的项目偏好投影。
  assert.deepEqual(orderProjectsByPreference([...projects].reverse(), storedOrder), expected);
});
test("冲突重放会使用服务端最新顺序作为拖拽基线", () => {
  const latest = {
    ...emptySidebarPreferences(),
    revision: 4,
    projectOrder: ["/c", "/a", "/b"],
  };
  const rebased = rebaseSidebarPreferenceAction(latest, {
    type: "move_project",
    source: "/b",
    target: "/c",
    visibleIds: ["/a", "/b", "/c"],
  });
  const next = reduceSidebarPreferences(latest, rebased, true);

  assert.deepEqual(next.projectOrder, ["/b", "/c", "/a"]);
});

test("服务端在文件锁内拒绝陈旧 revision", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-sidebar-preferences-"));
  const file = path.join(root, "preferences.json");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const first = await updateSidebarPreferences(0, {
    type: "move_project",
    source: "/workspace/b",
    target: "/workspace/a",
    visibleIds: ["/workspace/a", "/workspace/b"],
  }, file);
  assert.equal(first.revision, 1);
  assert.deepEqual(readSidebarPreferences(file).projectOrder, ["/workspace/b", "/workspace/a"]);
  await assert.rejects(
    updateSidebarPreferences(0, {
      type: "move_project",
      source: "/workspace/a",
      target: "/workspace/b",
      visibleIds: ["/workspace/b", "/workspace/a"],
    }, file),
    SidebarPreferencesConflictError,
  );
});

test("权威删除 helper 在同一锁内清理目录和会话偏好", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-sidebar-remove-"));
  const file = path.join(root, "preferences.json");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({
    ...emptySidebarPreferences(),
    revision: 7,
    projectOrder: ["/a", "/b"],
    sessionOrder: ["s1", "s2"],
    pinnedSessionIds: ["s1"],
  }));

  const next = await removeSidebarPreferenceIds({ projectPaths: ["/a"], sessionIds: ["s1"] }, file);
  assert.equal(next.revision, 8);
  assert.deepEqual(next.projectOrder, ["/b"]);
  assert.deepEqual(next.sessionOrder, ["s2"]);
  assert.deepEqual(next.pinnedSessionIds, []);
});

test("Pin 颜色只对已 Pin 会话生效，默认色不落盘，取消 Pin 或删除后清理", () => {
  const base = parseSidebarPreferences({ revision: 1, pinnedSessionIds: ["s1", "s2"] });
  assert.equal(reduceSidebarPreferences(base, { type: "set_session_pin_color", sessionId: "other", color: "red" }, true), base);
  assert.equal(reduceSidebarPreferences(base, { type: "set_session_pin_color", sessionId: "s1", color: "yellow" }, true), base);

  const colored = reduceSidebarPreferences(base, { type: "set_session_pin_color", sessionId: "s1", color: "red" }, true);
  assert.equal(colored.revision, 2);
  assert.deepEqual(colored.sessionPinColors, { s1: "red" });

  const reset = reduceSidebarPreferences(colored, { type: "set_session_pin_color", sessionId: "s1", color: "yellow" }, false);
  assert.deepEqual(reset.sessionPinColors, {});

  const unpinned = reduceSidebarPreferences(colored, { type: "set_session_pinned", sessionId: "s1", pinned: false }, false);
  assert.deepEqual(unpinned.sessionPinColors, {});

  const removed = reduceSidebarPreferences(colored, { type: "remove_sessions", ids: ["s1"] }, false);
  assert.deepEqual(removed.sessionPinColors, {});
});

test("解析 Pin 颜色时丢弃未知颜色、默认色和未 Pin 的会话", () => {
  const state = parseSidebarPreferences({
    pinnedSessionIds: ["s1", "s2", "s3"],
    sessionPinColors: { s1: "blue", s2: "#123456", s3: "yellow", gone: "red" },
  });
  assert.deepEqual(state.sessionPinColors, { s1: "blue" });
  assert.deepEqual(parseSidebarPreferences({ pinnedSessionIds: ["s1"] }).sessionPinColors, {});
});


test("顶部独立置顶与彩色标记相互独立，支持排序、冲突重放与删除清理", () => {
  const initial = parseSidebarPreferences({
    pinnedSessionIds: ["s1"],
    sessionPinColors: { s1: "blue" },
  });
  assert.deepEqual(initial.topPinnedSessionIds, []);

  const top1 = reduceSidebarPreferences(initial, { type: "set_session_top_pinned", sessionId: "s1", topPinned: true }, true);
  const top2 = reduceSidebarPreferences(top1, { type: "set_session_top_pinned", sessionId: "s2", topPinned: true }, true);
  assert.deepEqual(top2.topPinnedSessionIds, ["s2", "s1"]);
  assert.deepEqual(top2.pinnedSessionIds, ["s1"]);
  assert.deepEqual(top2.sessionPinColors, { s1: "blue" });

  const moved = reduceSidebarPreferences(top2, {
    type: "move_top_pinned_session",
    source: "s1",
    target: "s2",
    visibleIds: ["s2", "s1"],
  }, true);
  assert.deepEqual(moved.topPinnedSessionIds, ["s1", "s2"]);

  const unpinnedTop = reduceSidebarPreferences(moved, { type: "set_session_top_pinned", sessionId: "s1", topPinned: false }, true);
  assert.deepEqual(unpinnedTop.topPinnedSessionIds, ["s2"]);
  // 取消顶部置顶不影响彩色标记。
  assert.deepEqual(unpinnedTop.pinnedSessionIds, ["s1"]);
  assert.deepEqual(unpinnedTop.sessionPinColors, { s1: "blue" });

  const removed = reduceSidebarPreferences(moved, { type: "remove_sessions", ids: ["s2"] }, true);
  assert.deepEqual(removed.topPinnedSessionIds, ["s1"]);
});


test("置顶拖拽排序与冲突重放不会复活已取消的置顶，端点被移除时跳过", () => {
  // 两个标签页都看到 A、B、C；标签页 1 先取消 C 的置顶，服务端最新状态只剩 A、B。
  const serverCurrent = parseSidebarPreferences({
    revision: 5,
    topPinnedSessionIds: ["A", "B"],
  });
  const staleMove = {
    type: "move_top_pinned_session",
    source: "B",
    target: "A",
    visibleIds: ["A", "B", "C"],
  };

  // 直接归约陈旧请求也不会把 C 写回置顶列表。
  const reducedDirect = reduceSidebarPreferences(serverCurrent, staleMove, true);
  assert.deepEqual(reducedDirect.topPinnedSessionIds, ["B", "A"]);

  // 冲突重放后同样不会复活 C。
  const rebased = rebaseSidebarPreferenceAction(serverCurrent, staleMove);
  assert.deepEqual(rebased.visibleIds, ["A", "B"]);
  const reducedRebased = reduceSidebarPreferences(serverCurrent, rebased, true);
  assert.deepEqual(reducedRebased.topPinnedSessionIds, ["B", "A"]);

  // 拖动端点 C 已被移除时直接跳过，不改状态也不递增 revision。
  const staleEndpointMove = {
    type: "move_top_pinned_session",
    source: "C",
    target: "A",
    visibleIds: ["A", "B", "C"],
  };
  const skipped = reduceSidebarPreferences(serverCurrent, staleEndpointMove, true);
  assert.equal(skipped, serverCurrent);
  assert.equal(skipped.revision, 5);
});

test("置顶项目分组顺序独立持久化：删除单会话不改变组序，支持拖拽重排、同步与冲突重放", () => {
  let state = emptySidebarPreferences();
  state = reduceSidebarPreferences(state, { type: "set_session_top_pinned", sessionId: "t1", topPinned: true, projectId: "/work/test" }, true);
  state = reduceSidebarPreferences(state, { type: "set_session_top_pinned", sessionId: "a1", topPinned: true, projectId: "/work/alpha" }, true);
  state = reduceSidebarPreferences(state, { type: "set_session_top_pinned", sessionId: "b1", topPinned: true, projectId: "/work/beta" }, true);
  // 同项目再置顶第二个会话时，不顶乱已有的置顶项目顺序。
  state = reduceSidebarPreferences(state, { type: "set_session_top_pinned", sessionId: "t2", topPinned: true, projectId: "/work/test" }, true);
  assert.deepEqual(state.topPinnedProjectOrder, ["/work/beta", "/work/alpha", "/work/test"]);

  // 手动把 /work/test 拖到第一位。
  state = reduceSidebarPreferences(state, {
    type: "move_top_pinned_project",
    source: "/work/test",
    target: "/work/beta",
    visibleIds: ["/work/beta", "/work/alpha", "/work/test"],
  }, true);
  assert.deepEqual(state.topPinnedProjectOrder, ["/work/test", "/work/beta", "/work/alpha"]);

  // 删除 test 的其中一个置顶会话，项目分组顺序纹丝不动。
  const afterDeleteOne = reduceSidebarPreferences(state, { type: "remove_sessions", ids: ["t2"] }, true);
  assert.deepEqual(afterDeleteOne.topPinnedSessionIds, ["b1", "a1", "t1"]);
  assert.deepEqual(afterDeleteOne.topPinnedProjectOrder, ["/work/test", "/work/beta", "/work/alpha"]);

  // 幂等同步不会触发变更；较旧客户端传入不完整项目子集时，绝不删除服务端已有组序。
  const syncedSame = reduceSidebarPreferences(afterDeleteOne, {
    type: "sync_top_pinned_projects",
    projectIds: ["/work/beta", "/work/alpha", "/work/test"],
  }, true);
  assert.equal(syncedSame, afterDeleteOne);

  const syncedStaleSubset = reduceSidebarPreferences(afterDeleteOne, {
    type: "sync_top_pinned_projects",
    projectIds: ["/work/beta", "/work/alpha"],
  }, true);
  assert.equal(syncedStaleSubset, afterDeleteOne);
  assert.deepEqual(syncedStaleSubset.topPinnedProjectOrder, ["/work/test", "/work/beta", "/work/alpha"]);

  // 初始化同步只补齐缺失项，保留服务端已有项目顺序。
  const syncedMissing = reduceSidebarPreferences(afterDeleteOne, {
    type: "sync_top_pinned_projects",
    projectIds: ["/work/gamma", "/work/beta"],
  }, true);
  assert.deepEqual(syncedMissing.topPinnedProjectOrder, ["/work/gamma", "/work/test", "/work/beta", "/work/alpha"]);

  // 仅凭明确的删除会话或取消置顶动作清理空项目组序。
  const afterRemoveLastSession = reduceSidebarPreferences(afterDeleteOne, {
    type: "remove_sessions",
    ids: ["t1"],
    removedTopPinnedProjectIds: ["/work/test"],
  }, true);
  assert.deepEqual(afterRemoveLastSession.topPinnedProjectOrder, ["/work/beta", "/work/alpha"]);

  const afterUnpinLastSession = reduceSidebarPreferences(afterRemoveLastSession, {
    type: "set_session_top_pinned",
    sessionId: "a1",
    topPinned: false,
    removeProjectId: "/work/alpha",
  }, true);
  assert.deepEqual(afterUnpinLastSession.topPinnedProjectOrder, ["/work/beta"]);

  // 冲突重放基于服务端最新项目组顺序重建 visibleIds，并丢弃基于旧快照推导的同步/项目清理集合。
  const rebased = rebaseSidebarPreferenceAction(state, {
    type: "move_top_pinned_project",
    source: "/work/alpha",
    target: "/work/test",
    visibleIds: ["/work/beta", "/work/alpha", "/work/test"],
  });
  assert.deepEqual(rebased.visibleIds, ["/work/test", "/work/beta", "/work/alpha"]);
  assert.deepEqual(
    rebaseSidebarPreferenceAction(state, { type: "sync_top_pinned_projects", projectIds: ["/work/stale"] }),
    { type: "sync_top_pinned_projects", projectIds: [] },
  );
  assert.deepEqual(
    rebaseSidebarPreferenceAction(state, { type: "set_session_top_pinned", sessionId: "t1", topPinned: false, removeProjectId: "/work/test" }),
    { type: "set_session_top_pinned", sessionId: "t1", topPinned: false },
  );
  assert.deepEqual(
    rebaseSidebarPreferenceAction(state, { type: "remove_sessions", ids: ["t1"], removedTopPinnedProjectIds: ["/work/test"] }),
    { type: "remove_sessions", ids: ["t1"] },
  );
});

test("折叠状态按三类作用域持久化，显式目标值可回放", () => {
  let state = emptySidebarPreferences();
  state = reduceSidebarPreferences(state, {
    type: "set_collapsed_groups", group: "project", ids: ["/work/a/"], collapsed: true,
  }, true);
  assert.deepEqual(state.collapsedProjects, ["/work/a"]);
  assert.equal(state.revision, 1);

  // 重复折叠同一项目不产生写入。
  const repeated = reduceSidebarPreferences(state, {
    type: "set_collapsed_groups", group: "project", ids: ["/work/a"], collapsed: true,
  }, true);
  assert.equal(repeated, state);

  state = reduceSidebarPreferences(state, {
    type: "set_collapsed_groups", group: "top-pinned-project", ids: ["/work/a"], collapsed: true,
  }, true);
  state = reduceSidebarPreferences(state, {
    type: "set_collapsed_groups", group: "team", ids: ["team-1"], collapsed: true,
  }, true);
  assert.deepEqual(state.collapsedTopPinnedProjects, ["/work/a"]);
  assert.deepEqual(state.collapsedTeams, ["team-1"]);
  assert.deepEqual(state.collapsedProjects, ["/work/a"]);

  const expanded = reduceSidebarPreferences(state, {
    type: "set_collapsed_groups", group: "project", ids: ["/work/a"], collapsed: false,
  }, true);
  assert.deepEqual(expanded.collapsedProjects, []);
  assert.deepEqual(expanded.collapsedTopPinnedProjects, ["/work/a"]);

  // 折叠动作带显式目标值，冲突重放保持原样。
  const action = { type: "set_collapsed_groups", group: "team", ids: ["team-2"], collapsed: true };
  assert.deepEqual(rebaseSidebarPreferenceAction(expanded, action), action);
});

test("旧版浏览器折叠记录只补进服务端，不删除已有项", () => {
  const current = parseSidebarPreferences({ collapsedProjects: ["/work/a"] });
  const merged = reduceSidebarPreferences(current, {
    type: "merge_legacy_collapsed",
    projects: ["/work/b", "/work/a"],
    topPinnedProjects: ["/work/c"],
    teams: ["team-1"],
  }, true);
  assert.deepEqual(merged.collapsedProjects, ["/work/a", "/work/b"]);
  assert.deepEqual(merged.collapsedTopPinnedProjects, ["/work/c"]);
  assert.deepEqual(merged.collapsedTeams, ["team-1"]);

  const repeated = reduceSidebarPreferences(merged, {
    type: "merge_legacy_collapsed",
    projects: ["/work/a"],
    topPinnedProjects: [],
    teams: [],
  }, true);
  assert.equal(repeated, merged);
});

test("移除项目时清理对应折叠记录", () => {
  const state = parseSidebarPreferences({
    collapsedProjects: ["/work/a", "/work/b"],
    collapsedTopPinnedProjects: ["/work/a"],
    collapsedTeams: ["team-1"],
  });
  const removed = reduceSidebarPreferences(state, { type: "remove_projects", ids: ["/work/a/"] }, true);
  assert.deepEqual(removed.collapsedProjects, ["/work/b"]);
  assert.deepEqual(removed.collapsedTopPinnedProjects, []);
  assert.deepEqual(removed.collapsedTeams, ["team-1"]);
});

test("解析折叠键时归一化路径并丢弃无效项", () => {
  const state = parseSidebarPreferences({
    collapsedProjects: ["/work/a/", "/work/a", 42, ""],
    collapsedTeams: ["team-1", "team-1", ""],
  });
  assert.deepEqual(state.collapsedProjects, ["/work/a"]);
  assert.deepEqual(state.collapsedTeams, ["team-1"]);
  assert.deepEqual(parseSidebarPreferences({}).collapsedTopPinnedProjects, []);
});

test("折叠状态随侧边栏偏好文件一起持久化", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-sidebar-collapse-"));
  const file = path.join(root, "preferences.json");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const next = await updateSidebarPreferences(0, {
    type: "set_collapsed_groups",
    group: "project",
    ids: ["/workspace/a"],
    collapsed: true,
  }, file);
  assert.equal(next.revision, 1);
  assert.deepEqual(readSidebarPreferences(file).collapsedProjects, ["/workspace/a"]);
});
