import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Set the SDK root before importing the runtime. Only the snapshot tests write files.
const root = mkdtempSync(join(tmpdir(), "pi-draft-queue-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
test.after(() => {
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(root, { recursive: true, force: true });
});
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const drafts = await jiti.import("@/lib/draft-store");
const { runOptimisticInputSubmission, prependSubmittedInput } = await jiti.import("./optimistic-input-submission.ts");
const { canAddSessionReference, withSessionReferences } = await jiti.import("./session-reference-target.ts");
const { expandSessionReferences } = await jiti.import("./session-reference.ts");
const { SubmitGuard, createSubmitGuardExtension } = await jiti.import("./submit-guard.ts");
const { PendingPromptTracker } = await jiti.import("./pending-prompt-tracker.ts");
const { PendingMessageStore } = await jiti.import("./pending-message-store.ts");
const { readAgentMessageQueue, recallAgentMessageQueue, readQueuedCustomMessages } = await jiti.import("./agent-message-queue.ts");
const { queuedMessagesToDraft, prependChatDraft } = await jiti.import("./queued-messages.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { Agent } = await import("@earendil-works/pi-agent-core");
const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
assert.equal(getAgentDir(), root);

const image = (id) => ({ data: Buffer.from(String(id)).toString("base64"), mimeType: "image/png" });
const ref = (id, title = id) => ({ id, title });
const rich = (value) => ({ value, images: [image(value)], references: [ref(value)], textAttachment: `txt-${value}` });
const empty = () => ({ steering: [], followUp: [] });

// Every shorter word occurs as a prefix. Callers check after each transition.
function* words(alphabet, depth, prefix = []) {
  if (!depth) yield prefix;
  else for (const event of alphabet) yield* words(alphabet, depth - 1, [...prefix, event]);
}

function browser(t) {
  const data = new Map();
  const storage = {
    get length() { return data.size; },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
  for (const name of ["window", "document"]) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: new EventTarget() });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
  }
  window.localStorage = storage;
  return data;
}
const reload = () => createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("@/lib/draft-store");

test("7524049b 4e100c53 daf24fff f98d16a2 9054460b | 迁移按捕获身份清源，同值重挂、ABA、重复提交与键隔离", () => {
  const src = drafts.freshDraftKey("/a");
  const dst = "transfer-target";
  for (const trace of words(["same", "change", "clear", "self", "commit", "editTarget"], 4)) {
    drafts.setDraft(src, rich("A"));
    drafts.clearDraft(dst);
    const transfer = drafts.captureDraftTransfer(src);
    let original = true, committed = false, source = rich("A"), target = null;
    for (const op of trace) {
      if (op === "same" || op === "change") {
        const input = rich("A");
        if (op === "change") input.references[0].title = "renamed";
        if (!source || source.references[0].title !== input.references[0].title) original = false;
        source = structuredClone(input);
        drafts.setDraft(src, input);
        input.images[0].data = "mutated";
      } else if (op === "clear") {
        drafts.clearDraft(src);
        source = null;
        original = false;
      } else if (op === "editTarget") {
        target = rich("T");
        drafts.setDraft(dst, target);
      } else if (op === "self") transfer(src);
      else {
        transfer(dst);
        if (!committed) {
          committed = true;
          if (original) source = null;
          target = target ? { value: "A\n\nT", images: [image("A"), image("T")], references: [ref("A"), ref("T")], textAttachment: "txt-A\n\ntxt-T" } : rich("A");
        }
      }
      assert.deepEqual(drafts.getDraft(src), source, trace.join(" "));
      assert.deepEqual(drafts.getDraft(dst), target, trace.join(" "));
      const copy = drafts.getDraft(dst);
      if (copy) copy.references[0].title = "mutated";
    }
  }
});

test("6ac87ec9 24ce6dd4 787676ed | 换键与拒收按优先级合并，去重引用、过滤坏图并保留 TXT", () => {
  for (const n of [0, 1, 7, 8, 9, 10, 11]) {
    const ids = Array.from({ length: n }, (_, i) => String(i));
    const earlier = { ...rich("dst"), images: [...ids.map(image), { data: "!", mimeType: "image/png" }], references: ids.map((id) => ref(id)) };
    const later = { ...rich("src"), references: [ref("0", "later"), ref("src")] };
    drafts.setDraft("dst", earlier);
    drafts.setDraft("src", later);
    const expected = {
      value: "dst\n\nsrc", images: [...ids, "src"].slice(0, 10).map(image), textAttachment: "txt-dst\n\ntxt-src",
      references: [...ids.map((id) => ref(id)), ...(n ? [] : [ref("0", "later")]), ref("src")],
    };
    assert.deepEqual(drafts.rekeyDraft("src", "dst"), expected);
    assert.equal(drafts.getDraft("src"), null);
    assert.deepEqual(drafts.restoreDraftSubmission("dst", "failed"), { ...expected, value: `failed\n\n${expected.value}` });
  }
});

test("12224dd1 02eee056 4a54d79a caf08ca7 | 同步拒绝不清空，异步失败按归属恢复一次，成功才释放图片", async () => {
  for (const outcome of ["throw", "false", "reject", "asyncFalse", "true", "void"]) {
    for (const mounted of [true, false]) {
      const key = `send-${outcome}-${mounted}`;
      const input = { ...rich("A"), draftKey: key };
      const log = [];
      const events = [];
      const off = drafts.subscribeRecalledDraft(key, (part) => events.push(part.value));
      const result = runOptimisticInputSubmission({
        clearInput: (revoke) => { assert.equal(revoke, false); log.push("clear"); },
        canRestore: () => mounted,
        restore: (part) => { assert.equal(part, input); log.push("restore"); },
        discard: (part) => { log.push("discard"); drafts.restoreLateDraftSubmission(key, part); },
        releaseImages: (images) => { assert.equal(images, input.images); log.push("release"); },
        onError: () => log.push("error"),
      }, input, () => {
        if (outcome === "throw") throw Error("sync");
        if (outcome === "false") return false;
        if (outcome === "reject") return Promise.reject(Error("async"));
        if (outcome === "asyncFalse") return Promise.resolve(false);
        if (outcome === "true") return true;
      });
      drafts.setDraft(key, rich("B"));
      const success = ["true", "void"].includes(outcome);
      assert.equal(await result, success);
      off();
      const failedLate = ["reject", "asyncFalse"].includes(outcome);
      const decision = mounted ? "restore" : "discard";
      assert.deepEqual(log, {
        throw: ["error"], false: [], reject: ["clear", "error", decision], asyncFalse: ["clear", decision],
        true: ["clear", "release"], void: ["clear", "release"],
      }[outcome]);
      const saved = failedLate && !mounted;
      assert.deepEqual(events, saved ? ["A"] : []);
      assert.deepEqual(drafts.getDraft(key), saved ? {
        value: "A\n\nB", images: [image("A"), image("B")], textAttachment: "txt-A\n\ntxt-B", references: [ref("A"), ref("B")],
      } : rich("B"));
    }
  }
});

test("fa0d6952 9ade9bca caf08ca7 | 取回版本独立于恢复标记，重订阅只收未来事件且副本隔离", () => {
  for (const trace of words(["mount", "unmount", "notify", "mark", "clear"], 4)) {
    const key = trace.join("-");
    let off, expected = 0, actual = 0, revision = 0, pending = false;
    const mutate = drafts.subscribeRecalledDraft(key, (d) => { d.images[0].data = "changed"; });
    for (const op of trace) {
      if (op === "mount") off ??= drafts.subscribeRecalledDraft(key, (d) => { assert.deepEqual(d, rich("A")); actual++; });
      if (op === "unmount") { off?.(); off = undefined; }
      if (op === "notify") {
        if (off) expected++;
        revision++;
        drafts.notifyRecalledDraft(key, rich("A"));
      }
      if (op === "mark") { drafts.markDraftRestorePending(key); pending = true; }
      if (op === "clear") { drafts.clearDraftRestorePending(key); pending = false; }
      assert.deepEqual([actual, drafts.recallRevision(key), drafts.hasPendingDraftRestore(key)], [expected, revision, pending], key);
    }
    off?.(); mutate(); drafts.clearDraft(key);
  }
});

test("d2c4bc50 77ffe3c9 9e49f585 7303f514 901398b8 | 嵌套暂停、释放和清空后刷新只恢复限长的正文，冷迁移按目录取回", async (t) => {
  browser(t);
  const store = await reload();
  for (const trace of words(["write", "hold", "release", "clear"], 5)) {
    const key = trace.join("-");
    let value = null;
    const holds = [];
    for (const op of trace) {
      if (op === "write") { value = rich("A"); store.setDraft(key, value); }
      if (op === "hold") holds.push(store.holdStoredDraft(key));
      if (op === "release") { const release = holds.pop(); release?.(); release?.(); }
      if (op === "clear") { store.clearDraft(key); value = null; }
      store.flushStoredDrafts();
      assert.deepEqual(store.getDraft(key), value, key);
      const raw = window.localStorage.getItem(`pi-web:draft:${key}`);
      assert.equal(raw && JSON.parse(raw).text, holds.length ? null : value?.value ?? null, key);
    }
    store.clearDraft(key);
    holds.forEach((release) => release());
  }
  for (const length of [19999, 20000, 20001]) {
    const key = store.freshDraftKey(`/dir-${length}`);
    store.setDraft(key, rich("old"));
    store.flushStoredDrafts();
    store.setDraft(key, { ...rich("A"), value: "x".repeat(length) });
    window.dispatchEvent(new Event("pagehide"));
    const cold = await reload();
    const transfer = cold.captureDraftTransfer(key);
    if (length > 20000) assert.equal(transfer, null);
    else {
      transfer(`id-${length}`);
      assert.deepEqual(cold.getDraft(`id-${length}`), { value: "x".repeat(length), images: [] });
      cold.flushStoredDrafts();
      assert.equal((await reload()).getDraft(key), null);
    }
  }
});

test("9e49f585 | 同毫秒写入 51 份，刷新后保留最近 50 份", async (t) => {
  browser(t);
  const store = await reload();
  t.mock.method(Date, "now", () => 1700000000000);
  for (let i = 1; i <= 51; i++) store.setDraft(`tie-${i}`, rich(String(i)));
  store.flushStoredDrafts();
  assert.equal(window.localStorage.length, 50);
  assert.equal(store.getDraft("tie-51").value, "51");
  const cold = await reload();
  assert.equal(cold.getDraft("tie-1"), null);
  for (let i = 2; i <= 51; i++) assert.equal(cold.getDraft(`tie-${i}`).value, String(i));
});

test("9e49f585 | 同毫秒跨刷新和批次，重复编辑按最后修改排序，键枚举顺序无关", async (t) => {
  const data = browser(t);
  window.localStorage.key = (i) => [...data.keys()].reverse()[i] ?? null;
  t.mock.method(Date, "now", () => 1700000000000);
  const store = await reload();
  for (let i = 1; i <= 50; i++) store.setDraft(`key-${i}`, rich(String(i)));
  store.setDraft("key-1", rich("edited"));
  store.flushStoredDrafts();
  const next = await reload();
  for (let i = 51; i <= 99; i++) {
    next.setDraft(`key-${i}`, rich(String(i)));
    next.flushStoredDrafts();
  }
  const cold = await reload();
  assert.equal(data.size, 50);
  assert.equal(cold.getDraft("key-1")?.value, "edited");
  for (let i = 51; i <= 99; i++) assert.equal(cold.getDraft(`key-${i}`)?.value, String(i));
});

test("24ce6dd4 caf08ca7 | 8+1 引用在迟到恢复、换键、捕获迁移和再次拒收后完整保留并可发送", async () => {
  const refs = Array.from({ length: 9 }, (_, i) => ref(`00000000-0000-4000-8000-00000000000${i}`, String(i)));
  const first = { ...rich("A"), references: refs.slice(0, 8) };
  const second = { ...rich("B"), references: refs.slice(8) };
  drafts.setDraft("late", second);
  drafts.restoreLateDraftSubmission("late", first);
  drafts.setDraft("first", first);
  drafts.setDraft("second", second);
  assert.deepEqual(drafts.rekeyDraft("second", "first").references, refs);
  drafts.setDraft("second", second);
  drafts.setDraft("source", first);
  drafts.captureDraftTransfer("source")("second");
  for (const key of ["late", "first", "second"]) {
    assert.deepEqual(drafts.getDraft(key).references, refs);
    assert.deepEqual(drafts.restoreDraftSubmission(key, "failed").references, refs);
  }
  assert.equal(canAddSessionReference(first.references, "extra"), false);
  const sent = withSessionReferences("text", drafts.getDraft("first").references);
  const expanded = await expandSessionReferences(sent, async (id) => ({
    id, path: `/${id}`, markdown: `quoted-${id}`, messageCount: 1, omittedMessages: 0,
  }));
  assert.deepEqual(expanded.match(/quoted-[\da-f-]+/g), refs.map(({ id }) => `quoted-${id}`));
});

test("caf08ca7 | 连续迟到恢复只通知增量，与尚未写回的本地引用合并且不共享对象", () => {
  const key = "late-local";
  const local = { ...rich("local"), references: [ref("local"), ref("0", "older")] };
  let live = { ...local, draftKey: key };
  const off = drafts.subscribeRecalledDraft(key, (delta) => {
    live = prependSubmittedInput(delta, live);
    drafts.setDraft(key, live);
  });
  const eight = Array.from({ length: 8 }, (_, i) => ref(String(i)));
  drafts.restoreLateDraftSubmission(key, { ...rich("A"), references: eight });
  drafts.restoreLateDraftSubmission(key, rich("B"));
  off();
  assert.equal(live.value, "B\n\nA\n\nlocal");
  assert.deepEqual(live.references, [ref("B"), ...eight, ref("local")]);
  assert.deepEqual(drafts.getDraft(key).references, live.references);
  live.references.at(-1).title = "mutated";
  assert.equal(local.references[0].title, "local");
  assert.equal(drafts.getDraft(key).references.at(-1).title, "local");
});

test("fa0d6952 841a0919 | Stop 只取消在途票据，旧结算不碰新票据，只有 rpc 输入会被吞掉", () => {
  for (const trace of words(["begin", "stop", "rpc", "other", "end", "lateEnd"], 6)) {
    const guard = new SubmitGuard();
    let input;
    createSubmitGuardExtension(() => guard).factory({ on(name, handler) { assert.equal(name, "input"); input = handler; } });
    let live, last, epoch = 0, cancelled = false, swallowed = false, seen = false;
    for (const op of trace) {
      if (op === "begin" && !live) {
        live = guard.begin(epoch);
        assert.equal(live.epoch, epoch);
        cancelled = swallowed = seen = false;
      } else if (op === "end" && live) {
        guard.end(live); last = live; live = undefined;
      } else if (op === "lateEnd" && last) guard.end(last);
      else if (op === "stop") {
        epoch++;
        assert.equal(guard.cancelInFlight(), !!live && !cancelled, trace.join(" "));
        if (live) cancelled = true;
      } else if (op === "other" || (op === "rpc" && !seen)) {
        const handled = !!live && cancelled && op === "rpc";
        assert.deepEqual(input({ source: op, text: "transformed" }), handled ? { action: "handled" } : undefined, trace.join(" "));
        if (op === "rpc") seen = true;
        if (handled) swallowed = true;
      }
      if (live) assert.deepEqual([live.cancelled, live.swallowed], [cancelled, swallowed], trace.join(" "));
    }
  }
});

test("44e595f2 c044d4a6 eeae1ea6 94c1f5c3 | 历史消息转草稿只取文本和内嵌图，转换不改已有草稿", () => {
  drafts.setDraft("history", rich("original"));
  for (const trace of words(["text", "image", "url"], 5)) {
    const content = trace.map((kind, i) => {
      if (kind === "text") return { type: "text", text: String(i) };
      const source = kind === "url" ? { type: "url", url: "https://example.invalid" }
        : { type: "base64", media_type: "image/png", data: image(i).data };
      return { type: "image", source };
    });
    const positions = (kind) => trace.flatMap((item, i) => item === kind ? [i] : []);
    assert.deepEqual(drafts.createDraftFromUserMessage({ role: "user", content }), {
      value: positions("text").join("\n"), images: positions("image").map(image),
    });
    assert.deepEqual(drafts.getDraft("history"), rich("original"));
  }
});

test("016f91a2 | 问卷草稿同毫秒淘汰、到期边界和提交后立即删除", async (t) => {
  browser(t);
  let now = 1700000000000;
  t.mock.method(Date, "now", () => now);
  const open = () => createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("@/lib/ask-draft-store");
  const ask = await open();
  for (let i = 0; i <= 20; i++) ask.writeAskDraft(String(i), { page: i, customText: "x".repeat(3981 + i) });
  ask.flushAskDrafts();
  const cold = await open();
  assert.equal(cold.readAskDraft("0"), null);
  for (let i = 1; i <= 20; i++) {
    const draft = cold.readAskDraft(String(i));
    assert.equal(draft.page, i);
    assert.equal(draft.customText?.length, i === 20 ? undefined : 3981 + i);
  }
  cold.writeAskDraft("20", { page: 0 });
  cold.dropAskDraft("20");
  cold.flushAskDrafts();
  assert.equal((await open()).readAskDraft("20"), null);
  now = cold.readAskDraft("19").updatedAt + 3 * 86400000;
  assert.equal((await open()).readAskDraft("19").page, 19);
  now++;
  assert.equal((await open()).readAskDraft("19"), null);
});

function sdk(mode = "one-at-a-time") {
  const agent = new Agent({ steeringMode: mode, followUpMode: mode, streamFn() { throw Error("unexpected model call"); } });
  return { agent, clearQueue: () => agent.clearAllQueues() };
}

test("cd75650e e10a1144 df92d4b2 833864da 9f6d9a2f 6f8c76e1 e61e4d90 | 两种 SDK 模式下逐步核对移回、重复正文、纯图和已消费前缀", () => {
  for (const mode of ["one-at-a-time", "all"]) {
    const session = sdk(mode);
    for (const trace of words(["S", "F", "drainS", "drainF", "recall"], 5)) {
      session.clearQueue();
      // Independent chronological ledger. Project group priority only when observing it.
      let ledger = [];
      for (const [i, op] of trace.entries()) {
        const label = `${mode} ${trace.join(" ")} @${i}`;
        const group = op.endsWith("S") ? "steering" : "followUp";
        if (op === "S" || op === "F") {
          const text = i % 3 ? "same" : "";
          const source = { role: "user", timestamp: 1, content: [
            ...(text ? [{ type: "text", text }] : []), { type: "image", ...image(i) },
          ] };
          if (op === "S") session.agent.steer(source);
          else session.agent.followUp(source);
          ledger.push({ source, group, row: { text, images: [image(i)] } });
        } else if (op.startsWith("drain")) {
          const consumed = ledger.filter((e) => e.group === group).slice(0, mode === "all" ? Infinity : 1);
          assert.deepEqual(session.agent[`${group}Queue`].drain(), consumed.map((e) => e.source), label);
          ledger = ledger.filter((e) => !consumed.includes(e));
        } else {
          const order = [...ledger].sort((a, b) => Number(a.group === "followUp") - Number(b.group === "followUp"));
          const removed = [];
          const queue = recallAgentMessageQueue(session, (source) => removed.push(source));
          assert.equal(removed.length, order.length, label);
          order.forEach((e, index) => assert.equal(removed[index], e.source, label));
          const restored = prependChatDraft(queuedMessagesToDraft(queue), rich("tail"));
          assert.deepEqual(restored, {
            ...rich("tail"), value: "same\n\n".repeat(order.filter((e) => e.row.text).length) + "tail",
            images: [...order.flatMap((e) => e.row.images), image("tail")],
          }, label);
          if (order.length) {
            restored.images[0].data = "mutated";
            assert.equal(order[0].source.content.at(-1).data, order[0].row.images[0].data, label);
          }
          ledger = [];
        }
        const expected = empty();
        for (const entry of ledger) expected[entry.group].push(entry.row);
        assert.deepEqual(readAgentMessageQueue(session.agent), expected, label);
      }
    }
  }
});

test("2514bb0d df92d4b2 | 自定义唤醒与用户消息分流，队列结构不兼容时禁止清空", () => {
  for (const trace of words(["wake", "other", "user"], 3)) {
    const session = sdk();
    const expected = [], texts = [];
    for (const [i, kind] of trace.entries()) {
      const content = String(i);
      if (kind === "user") {
        session.agent.steer({ role: kind, content, timestamp: i });
        texts.push(content);
      } else {
        session.agent.steer({ role: "custom", customType: kind, display: true, content, timestamp: i });
        if (kind === "wake") expected.push(content);
      }
    }
    assert.deepEqual(readQueuedCustomMessages(session.agent, new Set(["wake"])).map((row) => row.content), expected);
    assert.deepEqual(recallAgentMessageQueue(session).steering.map((row) => row.text), texts);
  }
  for (const key of ["steeringQueue", "followUpQueue"]) {
    const session = sdk();
    session.agent[key] = { messages: null };
    let clears = 0;
    assert.throws(() => recallAgentMessageQueue({ agent: session.agent, clearQueue() { clears++; } }), /队列结构不兼容/);
    assert.equal(clears, 0);
  }
});

// Exercise the real wrapper's queue methods without starting a model, an SSE stream or a timer.
function wrapper(file, dispatch) {
  return Object.assign(Object.create(AgentSessionWrapper.prototype), {
    inner: { ...sdk(), sessionId: "same-id", sessionFile: file }, _alive: true, listeners: new Set(),
    parkedDuringCompaction: [], parkedPromptTokens: new Set(), handingOff: new Set(),
    deliverParkedPrompt: dispatch, emit() {},
  });
}

test("c044d4a6 a2950256 36efa6cc 841a0919 3c33e196 fa0d6952 | 暂存、结算空窗优先级、重复 flush 和移回的令牌守恒", () => {
  for (const trace of words(["plain", "steer", "followUp", "priority", "recallOnly"], 4)) {
    const sent = [], settled = [];
    const w = wrapper("", (entry) => sent.push(entry.message));
    const pending = new PendingPromptTracker();
    const expected = empty(), order = [];
    for (const [i, kind] of trace.entries()) {
      const text = String(i);
      const row = { text, images: [image(i)] };
      const group = kind === "followUp" ? "followUp" : "steering";
      if (kind === "recallOnly") w.keepForRecall({ steering: [row], followUp: [] });
      else {
        const token = pending.begin();
        w.parkDuringCompaction({
          token, message: text, images: [{ ...image(i), type: "image" }],
          streamingBehavior: kind === "plain" ? undefined : kind === "followUp" ? "followUp" : "steer",
          settle() { pending.finish(token); settled.push(text); },
        }, { beforeFollowUp: kind === "priority" });
      }
      const firstFollow = order.findIndex((e) => e.kind === "followUp");
      order.splice(kind === "priority" && firstFollow >= 0 ? firstFollow : order.length, 0, { kind, group, row });
      assert.equal(w.parkedPromptTokens.size, pending.size);
    }
    const eligible = order.filter((e) => e.kind !== "recallOnly").map((e) => e.row.text);
    for (const e of order) expected[e.group].push(e.row);
    w.awaitingAgentSettled = true;
    w.flushParkedWhenIdle();
    assert.deepEqual(sent, []);
    w.awaitingAgentSettled = false;
    w.flushParkedWhenIdle(); w.flushParkedPrompts();
    assert.deepEqual(sent, eligible, trace.join(" "));
    assert.deepEqual(w.recallParkedPrompts(), expected, trace.join(" "));
    assert.deepEqual(w.recallParkedPrompts(), empty());
    assert.deepEqual(settled, eligible);
    assert.deepEqual([pending.active, pending.size, w.parkedPromptTokens.size], [false, 0, 0]);
  }
});

test("caf08ca7 df92d4b2 | 固定种子核对启动、批量出队、乱序确认和移回后的磁盘与实时队列", () => {
  const seed = 0x51a7e;
  let state = seed;
  const draw = (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  };
  const file = join(root, "ledger.jsonl");
  const open = () => new PendingMessageStore("ledger", file);
  const store = open();
  const session = sdk("all");
  // The ledger keeps individual occurrences even when both payloads are identical.
  let ledger = [], starting;
  const project = (items) => {
    const rows = empty();
    for (const item of items) rows[item.group].push(item.row);
    return rows;
  };
  for (let i = 0; i < 512; i++) {
    const group = draw(2) ? "steering" : "followUp";
    const action = draw(6);
    const label = `seed=${seed} step=${i} action=${action} ${group}`;
    if (action < 2 || (action === 2 && !starting)) {
      const row = { text: `same-${draw(3)}`, images: [image(draw(2))] };
      const source = { role: "user", timestamp: 1, content: [
        { type: "text", text: row.text }, { type: "image", ...row.images[0] },
      ] };
      if (action === 2) {
        starting = { source, group, row };
        store.trackStarted(group, row);
        if (ledger.length) store.bindStartedMessage(ledger[0].source);
        store.bindStartedMessage(source);
      } else {
        if (group === "steering") session.agent.steer(source);
        else session.agent.followUp(source);
        ledger.push({ source, group, row, live: true });
      }
    } else if (action === 3) {
      session.agent[`${group}Queue`].drain();
      for (const item of ledger) if (item.group === group) item.live = false;
    } else if (action === 4) {
      const expected = project(ledger.filter((item) => item.live));
      assert.deepEqual(recallAgentMessageQueue(session, store.forgetRecalled), expected, label);
      ledger = ledger.filter((item) => !item.live);
    } else {
      const candidates = ledger.filter((item) => !item.live);
      if (starting) candidates.push(starting);
      if (candidates.length) {
        const item = candidates[draw(candidates.length)];
        assert.equal(store.confirmPersisted(item.source), true, label);
        assert.equal(store.confirmPersisted(item.source), false, label);
        if (starting === item) starting = undefined;
        else ledger.splice(ledger.indexOf(item), 1);
      }
    }
    assert.deepEqual(readAgentMessageQueue(session.agent, store.observeQueued), project(ledger.filter((item) => item.live)), label);
    store.save(empty());
    const pending = starting ? [starting, ...ledger] : ledger;
    assert.deepEqual(open().read(), pending.length ? project(pending) : undefined, label);
  }
});

test("caf08ca7 9ab4d623 | 重启快照按对象确认，同文出队与移回互斥，删除回滚和磁盘副本只认领一次", (t) => {
  const old = globalThis.__piDeletionQueues;
  globalThis.__piDeletionQueues = new Map();
  t.after(() => {
    if (old === undefined) delete globalThis.__piDeletionQueues;
    else globalThis.__piDeletionQueues = old;
  });
  for (const group of ["steering", "followUp"]) {
    const file = join(root, `${group}.jsonl`);
    const open = () => new PendingMessageStore("same-id", file);
    const store = open();
    const session = sdk();
    const row = { text: "duplicate", images: [image(1)] };
    const source = { role: "user", timestamp: 1, content: [{ type: "text", text: row.text }, { type: "image", ...image(1) }] };
    const second = structuredClone(source);
    for (const msg of [source, second]) {
      if (group === "steering") session.agent.steer(msg);
      else session.agent.followUp(msg);
    }
    const check = (rows) => {
      store.save(empty());
      const expected = rows.length ? { ...empty(), [group]: rows } : undefined;
      assert.deepEqual(open().read(), expected);
      assert.equal(new PendingMessageStore("same-id", `${file}.copy`).read(), undefined);
      assert.equal(new PendingMessageStore("other-id", file).read(), undefined);
    };
    readAgentMessageQueue(session.agent, store.observeQueued);
    readAgentMessageQueue(session.agent, store.observeQueued);
    check([row, row]);
    session.agent[`${group}Queue`].drain();
    check([row, row]);
    assert.deepEqual(recallAgentMessageQueue(session, store.forgetRecalled)[group], [row]);
    assert.equal(store.confirmPersisted(second), false);
    assert.equal(store.confirmPersisted(structuredClone(source)), false);
    check([row]);
    const restored = wrapper(file, () => assert.fail("automatic replay"));
    restored.pendingMessageStore = open();
    restored.restorePendingMessages();
    assert.equal(restored.hasRecallOnlyParkedPrompts(), true);
    restored.preserveQueueForDeletion();
    const reopened = wrapper(file, () => assert.fail("automatic replay"));
    reopened.pendingMessageStore = open();
    reopened.restorePendingMessages();
    reopened.restoreQueueAfterFailedDeletion(); reopened.restoreQueueAfterFailedDeletion();
    reopened.flushParkedPrompts();
    assert.deepEqual(reopened.recallParkedPrompts(), { ...empty(), [group]: [row] });
    assert.equal(open().read(), undefined);
    assert.equal(store.confirmPersisted(source), true);
    assert.equal(store.confirmPersisted(source), false);
    check([]);
  }
});
