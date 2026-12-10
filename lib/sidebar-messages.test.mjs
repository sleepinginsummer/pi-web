import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { trimSidebarMessages, mergeSidebarMessages, markSessionsRead, markReceiptsRead, dropPlainTeamMemberMessages, sessionIdsToMarkRead, READ_HISTORY_LIMIT, READ_RECEIPT_SLACK_MS } = await jiti.import("./sidebar-messages.ts");

function message(id, { read = false, createdAt = 0, kind = "unread", sessionId = "s1" } = {}) {
  return { id, kind, sessionId, bucket: "projects", title: "t", project: "p", createdAt, read };
}

test("已读只保留最近 30 条，未读全部保留", () => {
  const readMessages = Array.from({ length: 40 }, (_, i) => message(`read-${i}`, { read: true, createdAt: i }));
  const pending = Array.from({ length: 5 }, (_, i) => message(`pending-${i}`, { createdAt: 1000 + i }));
  const trimmed = trimSidebarMessages([...readMessages, ...pending]);
  const keptRead = trimmed.filter((item) => item.read);
  const keptPending = trimmed.filter((item) => !item.read);
  assert.equal(keptRead.length, READ_HISTORY_LIMIT);
  assert.deepEqual(keptRead.map((item) => item.id), Array.from({ length: 30 }, (_, i) => `read-${39 - i}`));
  assert.equal(keptPending.length, 5);
});

test("结果按事件时间倒序", () => {
  const trimmed = trimSidebarMessages([
    message("a", { createdAt: 10 }),
    message("b", { createdAt: 30 }),
    message("c", { createdAt: 20 }),
  ]);
  assert.deepEqual(trimmed.map((item) => item.id), ["b", "c", "a"]);
});

test("未读有上限，防止长期不清空时无限增长", () => {
  const pending = Array.from({ length: 250 }, (_, i) => message(`p-${i}`, { createdAt: i }));
  const trimmed = trimSidebarMessages(pending);
  assert.equal(trimmed.length, 200);
  assert.equal(trimmed[0].id, "p-249");
});

// 事件级 id：同一会话的新 ask / 新的完成是不同记录，旧的「已读 / 移除」不会盖住它们。
test("同一会话的新事件不会被旧事件的状态挡住", () => {
  const firstAsk = message("ask:s1:1000", { kind: "ask", createdAt: 1000, read: true });
  const secondAsk = message("ask:s1:2000", { kind: "ask", createdAt: 2000 });
  const merged = mergeSidebarMessages([firstAsk], [secondAsk]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((item) => item.id), ["ask:s1:2000", "ask:s1:1000"]);
  assert.equal(merged[0].read, false);
});

test("同一个事件重复到达只保留一条", () => {
  const event = message("done:7:s1", { kind: "done", createdAt: 500 });
  const merged = mergeSidebarMessages([event], [event, event]);
  assert.equal(merged.length, 1);
});

test("没有新事件时返回原数组（避免无意义的重渲染）", () => {
  const current = [message("a", { createdAt: 1 })];
  assert.equal(mergeSidebarMessages(current, []), current);
  assert.equal(mergeSidebarMessages(current, [message("a", { createdAt: 1 })]), current);
});

// 一次后台完成同时产生「已完成」事件和一条未读标记：列表与导轨红点都只该算一条。
test("一次完成只留一条记录：完成记录盖掉同会话的未读镜像", () => {
  const done = message("done:7:s1", { kind: "done", createdAt: 500 });
  const mirror = message("unread:s1:500", { createdAt: 500 });
  assert.deepEqual(mergeSidebarMessages([done], [mirror]).map((item) => item.id), ["done:7:s1"]);
  assert.deepEqual(mergeSidebarMessages([mirror], [done]).map((item) => item.id), ["done:7:s1"]);
});

test("已存的重复记录在读取时清掉，其他会话的未读与同会话的 ask 保留", () => {
  const trimmed = trimSidebarMessages([
    message("done:7:s1", { kind: "done", createdAt: 500 }),
    message("unread:s1:500", { createdAt: 500 }),
    message("ask:s1:600", { kind: "ask", createdAt: 600 }),
    message("unread:s2:400", { createdAt: 400, sessionId: "s2" }),
  ]);
  assert.deepEqual(trimmed.map((item) => item.id).sort(), ["ask:s1:600", "done:7:s1", "unread:s2:400"]);
});

// 会话已经被打开过（切过去、在里面发过消息）：它的消息直接算已读，别的会话不受影响。
test("已经打开过的会话，消息自动转为已读", () => {
  const messages = [
    message("unread:s1:200", { createdAt: 200 }),
    message("ask:s1:300", { kind: "ask", createdAt: 300 }),
    message("ask:s2:100", { kind: "ask", createdAt: 100, sessionId: "s2" }),
    message("done:4:s2", { kind: "done", createdAt: 50, sessionId: "s2", read: true }),
  ];
  const next = markSessionsRead(messages, new Set(["s1"]));
  assert.deepEqual(
    next.map((item) => [item.id, item.read]),
    [["ask:s1:300", true], ["unread:s1:200", true], ["ask:s2:100", false], ["done:4:s2", true]],
  );
  // 没有可改的：原样返回，避免无意义的重渲染
  assert.equal(markSessionsRead(next, new Set(["s1"])), next);
  assert.equal(markSessionsRead(messages, new Set()), messages);
});

// 别的标签页 / 另一台设备看过这个会话：服务端会写下已读回执，这边的消息也跟着清。
test("已读回执晚于消息时间的，算看过", () => {
  const messages = [
    message("unread:s1:1000", { createdAt: 1000 }),
    message("unread:s1:9000", { createdAt: 9000 }),
    message("unread:s2:1000", { createdAt: 1000, sessionId: "s2" }),
  ];
  const next = markReceiptsRead(messages, { s1: 3000 });
  assert.deepEqual(
    next.map((item) => [item.id, item.read]),
    [["unread:s1:9000", false], ["unread:s2:1000", false], ["unread:s1:1000", true]],
  );
  // 没有回执、或已经没有可改的：原样返回
  assert.equal(markReceiptsRead(next, {}), next);
  assert.equal(markReceiptsRead(next, undefined), next);
});

test("宁可多清：回执之后一个容差内的消息也清掉，更晚的不动", () => {
  const cleared = markReceiptsRead([message("a", { createdAt: 3000 + READ_RECEIPT_SLACK_MS })], { s1: 3000 });
  assert.equal(cleared[0].read, true);
  const kept = markReceiptsRead([message("b", { createdAt: 3000 + READ_RECEIPT_SLACK_MS + 1 })], { s1: 3000 });
  assert.equal(kept[0].read, false);
});

// 本页在后台错过了完成、恢复轮询时才发现：消息按服务端完成时间入库，
// 只要另一台设备在那之后读过（回执更晚）就该清掉，与本页发现得多晚无关。
test("延迟发现的完成事件按完成时间比较，回执更晚就算看过", () => {
  const finishedAt = 1_000_000;
  const done = message("done:7:s1", { kind: "done", createdAt: finishedAt });
  assert.equal(markReceiptsRead([done], { s1: finishedAt + 30_000 })[0].read, true);
  // 回执早于完成 = 那是上一次读的，新的完成仍然未读。
  assert.equal(markReceiptsRead([done], { s1: finishedAt - 30_000 })[0].read, false);
});

// 团队名单是异步取的：首帧名单为空时不能把普通成员当成「不是团队的人」。
// 名单到齐后这里回收已经误建的记录，「等你回答」不受影响。
test("普通团队成员的未读/完成记录被回收，ask 与 Leader 的记录保留", () => {
  const plain = new Set(["member1", "member2"]);
  const messages = [
    message("unread:member1:10", { sessionId: "member1", createdAt: 10 }),
    message("done:7:member2", { kind: "done", sessionId: "member2", createdAt: 20 }),
    message("ask:member1:30", { kind: "ask", sessionId: "member1", createdAt: 30 }),
    message("unread:leader:40", { sessionId: "leader", createdAt: 40 }),
    message("notify:member1:r1", { kind: "notify", sessionId: "member1", createdAt: 50 }),
  ];
  const kept = dropPlainTeamMemberMessages(messages, (sessionId) => plain.has(sessionId));
  assert.deepEqual(kept.map((item) => item.id), ["ask:member1:30", "unread:leader:40", "notify:member1:r1"]);
  // 没有要清的就返回原数组，避免无意义的重渲染。
  const untouched = [message("unread:leader:40", { sessionId: "leader" })];
  assert.equal(dropPlainTeamMemberMessages(untouched, () => false), untouched);
});

// 「全部已读」除了改本地记录，还要给涉及的会话发回执；已读的不必再发。
test("全部已读要清哪些会话的服务端标记", () => {
  const messages = [
    message("a", { sessionId: "s1" }),
    message("b", { sessionId: "s1", createdAt: 5 }),
    message("c", { sessionId: "s2" }),
    message("d", { sessionId: "s3", read: true }),
  ];
  assert.deepEqual(sessionIdsToMarkRead(messages).sort(), ["s1", "s2"]);
  assert.deepEqual(sessionIdsToMarkRead(messages, ["b", "d"]), ["s1"]);
  assert.equal(sessionIdsToMarkRead(messages, ["d"]).length, 0);
});
