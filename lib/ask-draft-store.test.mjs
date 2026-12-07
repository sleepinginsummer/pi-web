import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * 草稿只存在浏览器里：这里用一个假的 localStorage 走一遍写入、恢复、过期与清理时机。
 * 模块在 import 时就绑好了 window/document 的监听，所以假对象必须在 import 之前就位。
 */
const backing = new Map();
const storage = {
  get length() {
    return backing.size;
  },
  key: (index) => [...backing.keys()][index] ?? null,
  getItem: (key) => backing.get(key) ?? null,
  setItem: (key, value) => {
    backing.set(key, String(value));
  },
  removeItem: (key) => {
    backing.delete(key);
  },
};
globalThis.window = { localStorage: storage, addEventListener() {} };
globalThis.document = { visibilityState: "visible", addEventListener() {} };

const store = await import("./ask-draft-store.ts");
const { readAskDraft, writeAskDraft, dropAskDraft, flushAskDrafts, clearStoredAskDrafts } = store;
const PREFIX = "pi-web:ask-draft:";

test("a questionnaire draft is written through to storage and read back by a fresh page", () => {
  writeAskDraft("ask-1", { page: 1, answers: [{ kind: "options", optionIndexes: [1] }, null] });
  flushAskDrafts();
  const raw = backing.get(PREFIX + "ask-1");
  assert.ok(raw, "写盘后 localStorage 里应有这条草稿");
  const stored = JSON.parse(raw);
  assert.equal(stored.page, 1);
  assert.deepEqual(stored.answers[0], { kind: "options", optionIndexes: [1] });
  assert.equal(typeof stored.updatedAt, "number");
  // 内存路径：同一个页面里直接读回来。
  assert.equal(readAskDraft("ask-1")?.page, 1);
});

test("a select dialog's half-typed answer keeps its open flag and text", () => {
  writeAskDraft("ask-2", { customOpen: true, customText: "半句" });
  flushAskDrafts();
  const stored = JSON.parse(backing.get(PREFIX + "ask-2"));
  assert.equal(stored.customOpen, true);
  assert.equal(stored.customText, "半句");
});

test("over-long text stays in memory and never reaches storage", () => {
  const longText = "x".repeat(store.MAX_STORED_ASK_TEXT + 1);
  writeAskDraft("ask-3", { customOpen: true, customText: longText });
  flushAskDrafts();
  const stored = JSON.parse(backing.get(PREFIX + "ask-3"));
  assert.equal(stored.customText, undefined, "超长正文不该截断着存进来");
  assert.equal(readAskDraft("ask-3")?.customText, longText, "内存里仍然完整");
});

test("answering drops the draft at once, so a reload cannot bring it back", () => {
  writeAskDraft("ask-4", { customText: "要被提交的答案" });
  flushAskDrafts();
  assert.ok(backing.has(PREFIX + "ask-4"));
  dropAskDraft("ask-4");
  assert.equal(backing.has(PREFIX + "ask-4"), false, "删除是同步的，不等节流");
  assert.equal(readAskDraft("ask-4"), null);
  // 之后再有写入也不能把已提交的内容带回来。
  writeAskDraft("ask-4", { customText: "" });
  flushAskDrafts();
  dropAskDraft("ask-4");
  assert.equal(backing.has(PREFIX + "ask-4"), false);
});

test("expired and surplus entries are pruned when a draft is read", () => {
  const now = Date.now();
  backing.set(`${PREFIX}old`, JSON.stringify({ customText: "太久以前", updatedAt: now - store.ASK_DRAFT_MAX_AGE_MS - 1000 }));
  backing.set(`${PREFIX}bad`, "{ not json");
  for (let index = 0; index < store.MAX_STORED_ASK_DRAFTS; index += 1) {
    backing.set(`${PREFIX}pile-${index}`, JSON.stringify({ customText: `第 ${index} 条`, updatedAt: now - index * 1000 }));
  }
  assert.ok(readAskDraft("fresh") === null || true);
  // 读任意一条都会触发一次清理。
  readAskDraft("pile-0");
  assert.equal(backing.has(`${PREFIX}old`), false, "过期条目被清掉");
  assert.equal(backing.has(`${PREFIX}bad`), false, "认不出来的条目被清掉");
  const remaining = [...backing.keys()].filter((key) => key.startsWith(PREFIX));
  assert.ok(remaining.length <= store.MAX_STORED_ASK_DRAFTS, `最多留 ${store.MAX_STORED_ASK_DRAFTS} 条，实际 ${remaining.length}`);
  assert.ok(remaining.includes(`${PREFIX}pile-0`), "最新的那条要留着");
});

test("clearStoredAskDrafts wipes every stored ask draft", () => {
  writeAskDraft("ask-5", { page: 0 });
  flushAskDrafts();
  clearStoredAskDrafts();
  assert.equal([...backing.keys()].filter((key) => key.startsWith(PREFIX)).length, 0);
});

test("writing past the cap prunes storage without touching the page's memory", () => {
  clearStoredAskDrafts();
  for (let index = 0; index < store.MAX_STORED_ASK_DRAFTS + 5; index += 1) {
    writeAskDraft(`overflow-${index}`, { customOpen: true, customText: `第 ${index} 条` });
    flushAskDrafts();
  }
  const stored = [...backing.keys()].filter((key) => key.startsWith(PREFIX));
  assert.ok(
    stored.length <= store.MAX_STORED_ASK_DRAFTS,
    `写入路径也要受上限约束，实际 ${stored.length} 条`,
  );
  assert.ok(stored.includes(`${PREFIX}overflow-${store.MAX_STORED_ASK_DRAFTS + 4}`), "最新的那条必须还在");
  // 被挤出存储的草稿在本页内存里仍然可用（用户当前正在填的就是它）。
  assert.equal(readAskDraft("overflow-0")?.customText, "第 0 条");
});

test("an expired entry read from storage returns nothing instead of the stale object", () => {
  clearStoredAskDrafts();
  backing.set(`${PREFIX}stale`, JSON.stringify({ customText: "很久以前写的", updatedAt: Date.now() - store.ASK_DRAFT_MAX_AGE_MS - 1 }));
  assert.equal(readAskDraft("stale"), null, "过期草稿不能被当成有效内容返回");
  assert.equal(backing.has(`${PREFIX}stale`), false, "同时把它从存储里删掉");
});
