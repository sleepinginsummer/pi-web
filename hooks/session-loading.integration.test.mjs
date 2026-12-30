import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "./__fixtures__/react-hook-shim.mjs";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { useSessionList } = await jiti.import("./useSessionList.ts");
const { useRunningSessions } = await jiti.import("./useRunningSessions.ts");
const settle = () => new Promise((resolve) => setImmediate(resolve));

function captureRequests(t) {
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => new Promise((resolve, reject) => {
    requests.push({ url, signal, answer: (data) => resolve(Response.json(data)) });
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  return requests;
}

test("首屏摘要不被刷新挤掉，完整扫描期间多次刷新只合并补读一次", async (t) => {
  const requests = captureRequests(t);
  const commits = [];
  const hook = renderHook(useSessionList, { onSessionsChange: (rows) => commits.push(rows) });
  t.after(() => hook.unmount());
  void hook.result.loadSessions();
  assert.deepEqual(requests.map((r) => r.url), ["/api/sessions?summary=1"]);
  requests[0].answer({ sessions: [{ id: "A", detailsPending: true }] });
  await settle();
  hook.flush();
  assert.equal(hook.result.loading, false);
  assert.equal(hook.result.sessions[0].id, "A");
  assert.equal(requests[1].url, "/api/sessions");
  for (let i = 0; i < 4; i++) void hook.result.loadSessions();
  assert.equal(requests.length, 2);
  requests[1].answer({ sessions: [{ id: "A", name: "完整标题" }], sessionDirectoryVersion: 1 });
  await settle();
  assert.equal(requests[2].url, "/api/sessions?since=1");
  requests[2].answer({ upserts: [], removed: [], sessionDirectoryVersion: 1 });
  await settle();
  hook.flush();
  assert.equal(requests.length, 3);
  assert.equal(commits.length, 2, "空增量不应触发会话树重建");
  assert.equal(hook.result.sessions[0].name, "完整标题");
});

test("删除时取消在途列表读取，旧快照不能把已删除行加回来", async (t) => {
  const requests = captureRequests(t);
  const hook = renderHook(useSessionList, {});
  t.after(() => hook.unmount());
  requests[0].answer({ sessions: [{ id: "A" }, { id: "B" }] });
  await settle();
  hook.flush();
  // 旧响应已返回，解析和提交要到下一次微任务，取消请求本身挡不住它。
  requests[1].answer({ sessions: [{ id: "A" }, { id: "B" }] });
  hook.result.removeSessions(["A"]);
  assert.equal(requests[1].signal.aborted, true);
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.sessions, [{ id: "B" }]);
  assert.equal(hook.result.error, null);
});

test("归档后在其他窗口立刻还原，下一次读取仍能找回那一行", async (t) => {
  const requests = captureRequests(t);
  const hook = renderHook(useSessionList, {});
  t.after(() => hook.unmount());
  const original = { sessions: [{ id: "A" }], sessionDirectoryVersion: 7 };
  requests[0].answer(original);
  await settle();
  requests[1].answer(original);
  await settle();
  hook.result.removeSessions(["A"]);
  hook.flush();
  assert.deepEqual(hook.result.sessions, []);
  const refresh = hook.result.loadSessions();
  // 服务端前后目录完全相同，按版本请求增量会得到空结果。
  requests[2].answer(requests[2].url.includes("since=") ? { upserts: [], removed: [] } : original);
  await refresh;
  hook.flush();
  assert.deepEqual(hook.result.sessions, original.sessions);
});

test("摘要超时后继续保留首次加载状态，完整列表到达前不能清掉原有未读标记", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = captureRequests(t);
  const hook = renderHook(useSessionList, {});
  t.after(() => hook.unmount());
  t.mock.timers.tick(15_000);
  await settle();
  hook.flush();
  assert.equal(requests[1].url, "/api/sessions");
  assert.equal(hook.result.loading, true);
  assert.equal(hook.result.error, null);
  requests[1].answer({ sessions: [{ id: "unread" }] });
  await settle();
  hook.flush();
  assert.equal(hook.result.loading, false);
  assert.deepEqual(hook.result.sessions, [{ id: "unread" }]);
});
test("列表超时后可以原地刷新，运行轮询丢一次响应也会自动恢复", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = captureRequests(t);
  const original = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const running = renderHook(useRunningSessions, {});
  const list = renderHook(useSessionList, {});
  t.after(() => {
    running.unmount();
    list.unmount();
    globalThis.document = original;
  });
  t.mock.timers.tick(15_000);
  await settle();
  assert.equal(requests[2].url, "/api/sessions", "摘要超时后仍请求完整列表");
  list.flush();
  assert.equal(list.result.loading, true);
  t.mock.timers.tick(2500);
  assert.equal(requests[3].url, "/api/agent/running");
  requests[3].answer({ runningSessionIds: ["A"] });
  await settle();
  running.flush();
  assert.ok(running.result.runningSessionIds.has("A"));
  t.mock.timers.tick(30_000);
  await settle();
  list.flush();
  assert.equal(list.result.loading, false);
  assert.match(list.result.error, /TimeoutError/);
  const refreshed = list.result.loadSessions();
  requests.at(-1).answer({ sessions: [{ id: "A" }] });
  await refreshed;
  list.flush();
  assert.equal(list.result.error, null);
  assert.equal(list.result.sessions[0].id, "A");
});

test("子代理先被回收，完成记录直接已读，父会话收齐回报后仍正常提醒", async (t) => {
  const { useRunningSessionTransitions } = await jiti.import("./useRunningSessionTransitions.ts");
  const { useBackgroundCompletionNotifications } = await jiti.import("./useBackgroundCompletionNotifications.ts");
  const { useSidebarMessages } = await jiti.import("./useSidebarMessages.ts");
  const notifications = [];
  const empty = new Set();
  const original = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const requests = captureRequests(t);
  const hook = renderHook(() => {
    const poll = useRunningSessions();
    const transition = useRunningSessionTransitions(poll.runningSessionIds, null, poll.subagentsActiveSessionIds);
    useBackgroundCompletionNotifications(
      transition, async (_title, _body, id) => notifications.push(id), "完成", "",
      () => undefined, poll.getCompletionSummary, poll.suppressedCompletionSessionIds, poll.recentSubagentSessionIds,
    );
    return useSidebarMessages({
      ...poll, sessions: [], subagentSessionIds: poll.recentSubagentSessionIds,
      completedTransitions: transition, unreadSessionIds: empty, unreadMarks: new Map(), teamMemberSessionIds: empty,
      leaderSessionIds: empty, teamsReady: true, selectedSessionId: null,
      describeSession: () => ({ title: "", project: "" }), resolveBucket: () => "projects",
    });
  }, {});
  t.after(() => {
    hook.unmount();
    globalThis.document = original;
  });
  const snapshot = async (data) => {
    requests.at(-1).answer(data);
    await settle();
    hook.flush();
  };
  await snapshot({
    runningSessionIds: ["child"], subagentSessionIds: ["child"], awaitingInputSessionIds: ["child"],
    subagentsActiveSessionIds: ["parent"], completionNotificationSuppressedSessionIds: ["child"],
  });
  assert.deepEqual(hook.result.messages.map((m) => [m.kind, m.read]), [["ask", true]]);
  document.dispatchEvent(new Event("visibilitychange"));
  await snapshot({ subagentsActiveSessionIds: ["parent"] });
  assert.deepEqual(notifications, []);
  assert.equal(hook.result.unreadCount, 0);
  assert.ok(hook.result.messages.some((m) => m.kind === "done" && m.sessionId === "child" && m.read));
  document.dispatchEvent(new Event("visibilitychange"));
  await snapshot({});
  assert.deepEqual(notifications, ["parent"]);
  assert.deepEqual(hook.result.messages.filter((m) => !m.read).map((m) => m.sessionId), ["parent"]);
});

test("侧栏按持久化时间合并同轮镜像，轮询过期后仍显示下一轮跨页未读", async (t) => {
  const { useSidebarMessages } = await jiti.import("./useSidebarMessages.ts");
  let now = 10000;
  const props = {
    sessions: [], subagentSessionIds: new Set(), unreadSessionIds: new Set(), unreadMarks: new Map(),
    getUnreadMarkTime: () => 1000, getServerNow: () => ++now, awaitingInputSessionIds: new Set(),
    completedTransitions: { revision: 1, completedInBackground: ["a"] },
    teamMemberSessionIds: new Set(), leaderSessionIds: new Set(), teamsReady: true,
    selectedSessionId: null, readAt: { a: 1100 },
    describeSession: () => ({ title: "", project: "" }), resolveBucket: () => "projects",
  };
  const hook = renderHook(useSidebarMessages, props);
  t.after(() => hook.unmount());
  const mark = (time) => hook.rerender({ ...props, getUnreadMarkTime: () => 0,
    unreadSessionIds: new Set(["a"]), unreadMarks: new Map([["a", time]]) });
  mark(1000);
  assert.equal(hook.result.messages.length, 1);
  mark(9000);
  assert.deepEqual(hook.result.messages.map((m) => [m.kind, m.createdAt, m.read]),
    [["unread", 9000, false], ["done", 1000, true]]);
  assert.equal(hook.result.unreadCount, 1);
});

test("列表后到时，旧消息只补标子代理已读，归档后也不恢复红点", async (t) => {
  const { useSidebarMessages } = await jiti.import("./useSidebarMessages.ts");
  const props = {
    sessions: [], subagentSessionIds: new Set(), unreadSessionIds: new Set(["child", "main"]),
    unreadMarks: new Map([["child", 1], ["main", 1]]),
    getUnreadMarkTime: () => 1, getServerNow: () => 2, awaitingInputSessionIds: new Set(),
    completedTransitions: null, teamMemberSessionIds: new Set(), leaderSessionIds: new Set(),
    teamsReady: true, selectedSessionId: null, readAt: {},
    describeSession: () => ({ title: "", project: "" }), resolveBucket: () => "projects",
  };
  const hook = renderHook(useSidebarMessages, props);
  t.after(() => hook.unmount());
  assert.equal(hook.result.unreadCount, 2);
  hook.rerender({ ...props, subagentSessionIds: new Set(["child"]) });
  assert.equal(hook.result.unreadCount, 1);
  hook.rerender({ ...props, unreadSessionIds: new Set() });
  assert.deepEqual(Object.fromEntries(hook.result.messages.map((m) => [m.sessionId, m.read])), { child: true, main: false });
});
