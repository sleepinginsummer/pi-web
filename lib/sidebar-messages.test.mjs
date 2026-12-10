import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { trimSidebarMessages, mergeSidebarMessages, READ_HISTORY_LIMIT } = await jiti.import("./sidebar-messages.ts");

function message(id, { read = false, createdAt = 0, kind = "unread" } = {}) {
  return { id, kind, sessionId: "s1", bucket: "projects", title: "t", project: "p", createdAt, read };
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
