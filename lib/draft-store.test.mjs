import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

class MemoryStorage {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
    this.failWrites = false;
  }
  get length() {
    return this.values.size;
  }
  key(index) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }
  setItem(key, value) {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.values.set(key, String(value));
  }
  removeItem(key) {
    this.values.delete(key);
  }
}

globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });

function useStorage(initial) {
  const storage = new MemoryStorage(initial);
  Object.defineProperty(window, "localStorage", { configurable: true, get: () => storage });
  return storage;
}

const stored = (storage, key) => JSON.parse(storage.getItem(`pi-web:draft:${key}`) ?? "null");

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("@/lib/draft-store");
const {
  clearDraft,
  captureDraftTransfer,
  getDraft,
  clearDraftRestorePending,
  createDraftFromUserMessage,
  hasPendingDraftRestore,
  markDraftRestorePending,
  notifyRecalledDraft,
  recallRevision,
  setDraft,
  subscribeDraftRestore,
  subscribeRecalledDraft,
} = store;

/** A reload: a fresh copy of the module, with empty memory, over the same storage. */
async function reload() {
  return createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("@/lib/draft-store");
}

test("迁移原草稿一次并清除未变的源，保留正文、图片和文本附件", () => {
  const source = "new:/migration-a";
  const target = "migration-session";
  const draft = { value: "原草稿", images: [{ data: "image-data", mimeType: "image/png" }], textAttachment: "大段文本" };
  setDraft(source, draft);
  clearDraft(target);
  const transfer = captureDraftTransfer(source);
  transfer(target);
  assert.equal(getDraft(source), null);
  assert.deepEqual(getDraft(target), draft);
  transfer(target);
  assert.deepEqual(getDraft(target), draft, "重复确认不能重复追加同一份草稿");
  clearDraft(target);
});

test("迁移只清除捕获的源记录，等待期间新写的正文和附件留在原键", () => {
  const source = "new:/migration-late";
  const target = "migration-late-session";
  const original = { value: "旧正文", textAttachment: undefined, images: [{ data: "old", mimeType: "image/png" }] };
  const updated = { value: "新正文", textAttachment: undefined, images: [{ data: "new", mimeType: "image/png" }] };
  setDraft(source, original);
  clearDraft(target);
  const transfer = captureDraftTransfer(source);
  setDraft(source, updated);
  transfer(target);
  assert.deepEqual(getDraft(source), { value: "新正文", images: [{ data: "new", mimeType: "image/png" }] });
  assert.deepEqual(getDraft(target), { value: "旧正文", images: [{ data: "old", mimeType: "image/png" }] });
  clearDraft(source);
  clearDraft(target);
});

test("相同内容在重挂载后写回，仍清除已迁移的源记录", () => {
  const source = "new:/migration-remount";
  const target = "migration-remount-session";
  const draft = { value: "未编辑", images: [{ data: "same", mimeType: "image/png" }], textAttachment: "相同文本" };
  setDraft(source, draft);
  clearDraft(target);
  const transfer = captureDraftTransfer(source);
  // getDraft 返回副本：模拟输入框重挂载时重新构建图片数组并写回。
  setDraft(source, getDraft(source));
  transfer(target);
  assert.equal(getDraft(source), null);
  assert.deepEqual(getDraft(target), draft);
  clearDraft(target);
});

test("将用户字符串消息转换为文本草稿", () => {
  assert.deepEqual(
    createDraftFromUserMessage({ role: "user", content: "继续修改" }),
    { value: "继续修改", images: [] },
  );
});

test("将用户内容块转换为文本和有效 base64 图片草稿", () => {
  const draft = createDraftFromUserMessage({
    role: "user",
    content: [
      { type: "text", text: "第一段" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
      { type: "image", source: { type: "url", url: "https://example.com/image.png" } },
      { type: "text", text: "第二段" },
    ],
  });

  assert.deepEqual(draft, {
    value: "第一段\n第二段",
    images: [{ data: "abc", mimeType: "image/png" }],
  });
});

test("a recalled draft stays flagged until the transcript loads or the draft is gone", () => {
  const key = "session:pending-restore";
  markDraftRestorePending(key);
  assert.equal(hasPendingDraftRestore(key), true, "the page can still warn before a reload");
  setDraft(key, { value: "已取回的消息", images: [] });
  assert.equal(hasPendingDraftRestore(key), true, "still the only copy");

  clearDraftRestorePending(key);
  assert.equal(hasPendingDraftRestore(key), false, "the transcript loaded");

  // 发出去、被清空或用户手动清掉草稿时，这份内容不再需要保护。
  markDraftRestorePending(key);
  setDraft(key, { value: "", images: [] });
  assert.equal(hasPendingDraftRestore(key), false);
  markDraftRestorePending(key);
  setDraft(key, { value: "再写一条", images: [] });
  clearDraft(key);
  assert.equal(hasPendingDraftRestore(key), false);
});

test("a recall delivered late reaches the composer mounted for that session", () => {
  const key = "session:late-recall";
  const seen = [];
  const unsubscribe = subscribeRecalledDraft(key, (draft) => seen.push(draft));

  // 另一个会话的交付不受影响。
  notifyRecalledDraft("session:other", { value: "别人的", images: [] });
  assert.deepEqual(seen, []);

  notifyRecalledDraft(key, { value: "迟到的取回", images: [] });
  assert.deepEqual(seen.map((draft) => draft.value), ["迟到的取回"]);

  unsubscribe();
  notifyRecalledDraft(key, { value: "卸载后不该收到", images: [] });
  assert.equal(seen.length, 1);
});

test("a late recall flips the mounted session into the restored state", () => {
  const key = "session:late-restore";
  let notified = 0;
  const unsubscribe = subscribeDraftRestore(key, () => { notified += 1; });

  // 另一会话的取回不该惊动这里。
  markDraftRestorePending("session:other");
  assert.equal(notified, 0);

  markDraftRestorePending(key);
  assert.equal(notified, 1, "the mounted page switches to the restored state");
  assert.equal(hasPendingDraftRestore(key), true);

  unsubscribe();
  markDraftRestorePending(key);
  assert.equal(notified, 1, "nothing listens after unmount");
});

test("the recall revision notices a delivery that a cleared restore marker would hide", () => {
  const key = "session:revision";
  const before = recallRevision(key);
  notifyRecalledDraft(key, { value: "取回", images: [] });
  assert.ok(recallRevision(key) > before, "a delivery advances the revision");

  // 上下文加载成功后恢复标记会被清掉；版本号不受影响，补收仍然看得到这次投递。
  clearDraftRestorePending(key);
  assert.equal(recallRevision(key) > before, true);
});

test("a session's draft text comes back after a reload, without its images", async () => {
  const storage = useStorage();
  store.setDraft("session-a", { value: "Hello", images: [{ data: "AAAA", mimeType: "image/png" }] });
  assert.equal(storage.getItem("pi-web:draft:session-a"), null, "the write waits for the delay");
  store.flushStoredDrafts();
  assert.equal(stored(storage, "session-a").text, "Hello");
  assert.equal(JSON.stringify(stored(storage, "session-a")).includes("AAAA"), false);

  const reloaded = await reload();
  assert.deepEqual(reloaded.getDraft("session-a"), { value: "Hello", images: [] });
});

test("the delayed write still lands, and leaving the page writes at once", async () => {
  const storage = useStorage();
  store.setDraft("session-delay", { value: "typed", images: [] });
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(stored(storage, "session-delay").text, "typed");

  store.setDraft("session-pagehide", { value: "before reload", images: [] });
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(stored(storage, "session-pagehide").text, "before reload");

  store.setDraft("session-hidden", { value: "tab hidden", images: [] });
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  document.visibilityState = "visible";
  assert.equal(stored(storage, "session-hidden").text, "tab hidden");
});

test("clearing or emptying the text removes the stored copy at once", async () => {
  const storage = useStorage();
  store.setDraft("session-sent", { value: "send me", images: [] });
  store.flushStoredDrafts();
  store.clearDraft("session-sent");
  assert.equal(storage.getItem("pi-web:draft:session-sent"), null);

  // A pending write is dropped with the draft.
  store.setDraft("session-pending", { value: "x", images: [] });
  store.clearDraft("session-pending");
  store.flushStoredDrafts();
  assert.equal(storage.getItem("pi-web:draft:session-pending"), null);

  store.setDraft("session-images", { value: "caption", images: [] });
  store.flushStoredDrafts();
  store.setDraft("session-images", { value: "", images: [{ data: "AAAA", mimeType: "image/png" }] });
  assert.equal(storage.getItem("pi-web:draft:session-images"), null);
  assert.equal(store.getDraft("session-images").images.length, 1, "memory keeps the images");

  const reloaded = await reload();
  assert.equal(reloaded.getDraft("session-sent"), null);
  assert.equal(reloaded.getDraft("session-images"), null);
});

test("a fresh draft survives reload only in its cwd and promotion removes the old key", async () => {
  const storage = useStorage();
  const key = store.freshDraftKey("/project");
  assert.equal(key, "new:/project");
  store.setDraft(key, { value: "first prompt", images: [] });
  store.flushStoredDrafts();
  const reloaded = await reload();
  assert.deepEqual(reloaded.getDraft(key), { value: "first prompt", images: [] });
  assert.equal(reloaded.getDraft(reloaded.freshDraftKey("/other")), null);
  reloaded.rekeyDraft(key, "session-promoted");
  assert.equal(stored(storage, key), null);
  reloaded.flushStoredDrafts();
  assert.equal(stored(storage, "session-promoted").text, "first prompt");
});

test("promotion, failed submission and stash handoff keep distinct session chips and TXT", () => {
  const chip = (id) => ({ id, title: id });
  const source = store.freshDraftKey("/chips");
  const target = "chips-session";
  setDraft(source, { value: "", images: [], references: [chip("b"), chip("a")], textAttachment: "notes" });
  setDraft(target, { value: "typed", images: [], references: [chip("a")] });
  const moved = store.rekeyDraft(source, target);
  assert.deepEqual(moved.references, [chip("a"), chip("b")]);
  assert.equal(moved.textAttachment, "notes");
  assert.deepEqual(store.restoreDraftSubmission(target, "failed").references, moved.references);
  setDraft(source, { value: "", images: [], references: [chip("c")] });
  captureDraftTransfer(source)(target);
  assert.deepEqual(getDraft(target).references, [chip("c"), ...moved.references]);
  assert.equal(getDraft(target).textAttachment, "notes");
});

test("a failed send's text restored into a session's draft is stored, merged with the stored text", async () => {
  const storage = useStorage({ "pi-web:draft:session-restore": JSON.stringify({ text: "typed since", at: 1 }) });
  store.restoreDraftSubmission("session-restore", "sent text");
  store.flushStoredDrafts();
  assert.equal(stored(storage, "session-restore").text, "sent text\n\ntyped since");
});

test("text over the length cap stays in memory and its older stored copy is removed", () => {
  const storage = useStorage();
  store.setDraft("session-long", { value: "short", images: [] });
  store.flushStoredDrafts();
  const long = "x".repeat(store.MAX_STORED_DRAFT_LENGTH + 1);
  store.setDraft("session-long", { value: long, images: [] });
  store.flushStoredDrafts();
  assert.equal(storage.getItem("pi-web:draft:session-long"), null);
  assert.equal(store.getDraft("session-long").value, long);
});

test("only the most recently written drafts are kept", () => {
  const initial = {};
  for (let index = 0; index < store.MAX_STORED_DRAFTS; index++) {
    initial[`pi-web:draft:old-${index}`] = JSON.stringify({ text: `old ${index}`, at: index + 1 });
  }
  initial["pi-web:other-preference"] = "kept";
  const storage = useStorage(initial);
  store.setDraft("session-newest", { value: "newest", images: [] });
  store.flushStoredDrafts();
  assert.equal(storage.getItem("pi-web:draft:old-0"), null);
  assert.notEqual(storage.getItem("pi-web:draft:old-1"), null);
  assert.equal(stored(storage, "session-newest").text, "newest");
  assert.equal(storage.getItem("pi-web:other-preference"), "kept");
  assert.equal([...storage.values.keys()].filter((key) => key.startsWith("pi-web:draft:")).length, store.MAX_STORED_DRAFTS);
});

test("a refused write keeps the draft in memory and drops the stale stored copy", () => {
  const storage = useStorage({ "pi-web:draft:session-full": JSON.stringify({ text: "stale", at: 1 }) });
  assert.equal(store.getDraft("session-full").value, "stale");
  storage.failWrites = true;
  store.setDraft("session-full", { value: "current", images: [] });
  assert.doesNotThrow(() => store.flushStoredDrafts());
  assert.equal(storage.getItem("pi-web:draft:session-full"), null);
  assert.equal(store.getDraft("session-full").value, "current");
});

test("unavailable or corrupt storage falls back to memory", () => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get: () => { throw new Error("SecurityError"); },
  });
  store.setDraft("session-private", { value: "private mode", images: [] });
  assert.doesNotThrow(() => store.flushStoredDrafts());
  assert.equal(store.getDraft("session-private").value, "private mode");
  assert.doesNotThrow(() => store.clearDraft("session-private"));

  useStorage({
    "pi-web:draft:session-corrupt": "{not json",
    "pi-web:draft:session-wrong": JSON.stringify({ text: 42 }),
  });
  assert.equal(store.getDraft("session-corrupt"), null);
  assert.equal(store.getDraft("session-wrong"), null);
});

test("typing that goes on is still written at the interval", async () => {
  const storage = useStorage();
  store.setDraft("session-typing", { value: "a", images: [] });
  await new Promise((resolve) => setTimeout(resolve, 200));
  store.setDraft("session-typing", { value: "ab", images: [] });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(stored(storage, "session-typing").text, "ab");
});

test("a held key stays out of storage until every hold is released", async () => {
  const storage = useStorage({ "pi-web:draft:session-held": JSON.stringify({ text: "/compact", at: 1 }) });
  assert.equal(store.getDraft("session-held").value, "/compact");
  const releaseEdit = store.holdStoredDraft("session-held");
  assert.equal(storage.getItem("pi-web:draft:session-held"), null, "the stored copy goes at once");
  const releaseCommand = store.holdStoredDraft("session-held");
  store.setDraft("session-held", { value: "rewritten", images: [] });
  store.flushStoredDrafts();
  assert.equal(storage.getItem("pi-web:draft:session-held"), null);

  releaseCommand();
  releaseCommand();
  store.flushStoredDrafts();
  assert.equal(storage.getItem("pi-web:draft:session-held"), null, "another hold remains");
  assert.equal((await reload()).getDraft("session-held"), null);

  releaseEdit();
  store.flushStoredDrafts();
  assert.equal(stored(storage, "session-held").text, "rewritten", "the release stores the draft again");

  const releaseCleared = store.holdStoredDraft("session-held");
  store.clearDraft("session-held");
  releaseCleared();
  store.flushStoredDrafts();
  assert.equal(storage.getItem("pi-web:draft:session-held"), null);
});

test("signing out removes every stored draft and nothing else", () => {
  const storage = useStorage({
    "pi-web:draft:one": JSON.stringify({ text: "one", at: 1 }),
    "pi-web:draft:two": JSON.stringify({ text: "two", at: 2 }),
    "pi-web:other-preference": "kept",
  });
  store.setDraft("session-pending-signout", { value: "pending", images: [] });
  store.clearStoredDrafts();
  store.flushStoredDrafts();
  assert.deepEqual([...storage.values.keys()], ["pi-web:other-preference"]);
});

test("the stored copy seeds a key once; the page's own changes win after that", () => {
  const storage = useStorage({ "pi-web:draft:session-once": JSON.stringify({ text: "from storage", at: 1 }) });
  assert.equal(store.getDraft("session-once").value, "from storage");
  store.clearDraft("session-once");
  storage.setItem("pi-web:draft:session-once", JSON.stringify({ text: "another tab", at: 2 }));
  assert.equal(store.getDraft("session-once"), null);
});
