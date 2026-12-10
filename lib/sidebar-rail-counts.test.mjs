import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { buildRailCounts, resolveSessionBucket } = await createJiti(import.meta.url, { tsconfigPaths: true })
  .import("./sidebar-rail-counts.ts");

const none = new Set();
const input = (overrides = {}) => ({
  messages: [],
  pinnedSessionIds: none,
  topPinnedSessionIds: none,
  teamSessionIds: none,
  awaitingInputSessionIds: none,
  runningSessionIds: none,
  ...overrides,
});
const unread = (sessionId, kind = "unread") => ({ sessionId, read: false, kind });

test("置顶会话只计入置顶，不在项目或团队里重复出现", () => {
  const counts = buildRailCounts(input({
    messages: [unread("s1")],
    pinnedSessionIds: new Set(["s1"]),
    teamSessionIds: new Set(["s1"]),
  }));
  assert.equal(counts.pinned.unread, 1);
  assert.equal(counts.projects.unread, 0);
  assert.equal(counts.teams.unread, 0);
});

test("顶部置顶区与项目内 Pin 都算置顶", () => {
  const counts = buildRailCounts(input({
    messages: [unread("top"), unread("pinned")],
    topPinnedSessionIds: new Set(["top"]),
    pinnedSessionIds: new Set(["pinned"]),
  }));
  assert.equal(counts.pinned.unread, 2);
  assert.equal(counts.projects.unread, 0);
});

test("分组红点是未读会话数，消息红点是未读消息条数", () => {
  const counts = buildRailCounts(input({
    messages: [unread("s1"), unread("s1"), unread("s1"), unread("s2")],
  }));
  assert.equal(counts.projects.unread, 2, "同一会话的 3 条未读只算 1 个会话");
  assert.equal(counts.messages.unread, 4, "消息视图按条数算");
  assert.ok(counts.messages.unread >= counts.projects.unread + counts.pinned.unread + counts.teams.unread);
});

test("已读消息与 ask 不计入红点，ask 只算黄点", () => {
  const counts = buildRailCounts(input({
    messages: [
      { sessionId: "s1", read: true, kind: "unread" },
      unread("s2", "ask"),
    ],
    awaitingInputSessionIds: new Set(["s2"]),
  }));
  assert.equal(counts.messages.unread, 0);
  assert.equal(counts.projects.unread, 0);
  assert.equal(counts.projects.ask, 1);
});

test("黄点按会话归属分组，置顶会话的回答提醒也在置顶", () => {
  const counts = buildRailCounts(input({
    awaitingInputSessionIds: new Set(["pinned", "team", "plain"]),
    pinnedSessionIds: new Set(["pinned"]),
    teamSessionIds: new Set(["team"]),
  }));
  assert.equal(counts.pinned.ask, 1);
  assert.equal(counts.teams.ask, 1);
  assert.equal(counts.projects.ask, 1);
});

test("运行中转圈按归属点亮，消息视图不显示", () => {
  const counts = buildRailCounts(input({
    runningSessionIds: new Set(["team"]),
    teamSessionIds: new Set(["team"]),
  }));
  assert.equal(counts.teams.running, true);
  assert.equal(counts.pinned.running, false);
  assert.equal(counts.messages.running, false);
});

test("归属优先级：置顶 > 团队 > 项目", () => {
  const sets = {
    pinnedSessionIds: new Set(["both"]),
    topPinnedSessionIds: none,
    teamSessionIds: new Set(["both", "team"]),
  };
  assert.equal(resolveSessionBucket("both", sets), "pinned");
  assert.equal(resolveSessionBucket("team", sets), "teams");
  assert.equal(resolveSessionBucket("plain", sets), "projects");
});

test("双击红点的候选会话按视图过滤，消息视图看全部", async () => {
  const { unreadSessionsForView } = await createJiti(import.meta.url, { tsconfigPaths: true })
    .import("./sidebar-rail-counts.ts");
  const sessionIds = ["a", "b", "c", "d"];
  const unreadSessionIds = new Set(["a", "b", "c"]);
  const bucketOf = (id) => (id === "a" ? "pinned" : id === "b" ? "teams" : "projects");
  assert.deepEqual(unreadSessionsForView({ sessionIds, unreadSessionIds, view: "messages", bucketOf }), ["a", "b", "c"]);
  assert.deepEqual(unreadSessionsForView({ sessionIds, unreadSessionIds, view: "pinned", bucketOf }), ["a"]);
  assert.deepEqual(unreadSessionsForView({ sessionIds, unreadSessionIds, view: "projects", bucketOf }), ["c"]);
  assert.deepEqual(unreadSessionsForView({ sessionIds, unreadSessionIds, view: "teams", bucketOf }), ["b"]);
});

test("依次定位会循环，游标失效时回到第一个", async () => {
  const { nextInCycle } = await createJiti(import.meta.url, { tsconfigPaths: true })
    .import("./sidebar-rail-counts.ts");
  const candidates = ["a", "b", "c"];
  assert.equal(nextInCycle(candidates, null), "a");
  assert.equal(nextInCycle(candidates, "a"), "b");
  assert.equal(nextInCycle(candidates, "c"), "a", "到底回到第一个");
  assert.equal(nextInCycle(candidates, "gone"), "a", "游标已不在列表里时从头开始");
  assert.equal(nextInCycle([], "a"), null);
});
