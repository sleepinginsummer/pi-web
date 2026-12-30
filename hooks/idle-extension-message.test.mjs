import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { forkAgentHookOptions } from "./__fixtures__/fork-agent-hook-options.mjs";

// An extension's sendMessage({ display: true }) while no run goes: the page
// reads the branch's newest entries and appends them after its window, keeping
// the pages the reader loaded above, instead of putting back the newest window.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { deleteSessionViewSnapshot, getSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");
const { prefetchSessionContext, resetSessionContextCacheForTests } = await jiti.import("@/lib/session-load-client");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 });
const custom = (text, display = true) => ({ role: "custom", customType: "watcher", content: text, display, timestamp: 2 });

async function setup({ hold = [], entries, fullWindow = 2, deferConnect = false } = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sources = [];
  // The branch as the live wrapper holds it; a full read answers its newest two
  // entries, a page the two before `before`, a tail read from the newest user or
  // assistant entry on. The leaf is the last entry unless `leafId` says another
  // (an entry no message shows). `hold` keeps a kind of read, or a `!` command
  // ("bash"), from answering.
  const server = {
    entries: entries ?? [["e1", user("one")], ["e2", assistant("two")], ["e3", user("three")], ["e4", assistant("four")]],
    leafId: null,
    hold: new Set(hold),
    held: [],
    reads: { full: 0, page: 0, tail: 0, bash: 0 },
    commands: [],
  };
  const leaf = () => server.leafId ?? server.entries.at(-1)[0];
  const context = (slice, hasMore) => ({
    messages: slice.flatMap(([, message]) => message ? [message] : []),
    entryIds: slice.flatMap(([id, message]) => message ? [id] : []),
    branchTailEntryIds: slice.map(([id]) => id),
    oldestEntryId: slice[0]?.[0] ?? null,
    hasMore,
    turnsBefore: 0,
    thinkingLevel: "off",
    model: null,
  });
  const answer = async (kind, body) => {
    server.reads[kind]++;
    // Snapshot the branch when the read is handled, as the server would.
    const response = json(body());
    if (server.hold.has(kind)) {
      const gate = Promise.withResolvers();
      server.held.push({ kind, gate });
      await gate.promise;
    }
    return response;
  };
  globalThis.EventSource = class {
    readyState = 0;
    onmessage = null;
    onerror = null;
    constructor(url) { this.url = url; sources.push(this); }
    close() { this.readyState = 2; }
    emit(event) { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(event) }); }
  };
  globalThis.fetch = async (requestUrl, init = {}) => {
    const url = new URL(requestUrl, "http://pi.test");
    if (url.pathname.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url.pathname === "/api/sessions/A/context" && url.searchParams.has("through")) {
      const index = server.entries.findIndex(([id]) => id === url.searchParams.get("through"));
      return answer("page", () => ({ version: `r:${server.entries.map(([id]) => id).join(",")}:${leaf()}`, leafId: leaf(),
        context: index < 0 ? null : context(server.entries.slice(index, index + 1), index > 0),
        newerEntryId: server.entries[index + 1]?.[0],
      }));
    }
    if (url.pathname === "/api/sessions/A/context" && !url.searchParams.has("before") && url.searchParams.get("tail") !== "1") {
      return answer("full", () => {
        const start = Math.max(0, server.entries.length - fullWindow);
        const ids = server.entries.map(([id]) => id).join(",");
        return { sessionId: "A", filePath: "/A.jsonl", leafId: leaf(), tree: [], treeFormat: "summary", version: `r:${ids}:${leaf()}`, context: context(server.entries.slice(start), start > 0) };
      });
    }
    if (url.pathname === "/api/sessions/A/context") {
      const before = url.searchParams.get("before");
      if (before) {
        return answer("page", () => {
          const end = server.entries.findIndex(([id]) => id === before);
          return { version: `r:${leaf()}`, leafId: leaf(), context: context(server.entries.slice(Math.max(0, end - 2), end), end > 2) };
        });
      }
      assert.equal(url.searchParams.get("tail"), "1");
      return answer("tail", () => {
        let start = server.entries.length - 1;
        while (start > 0 && !["user", "assistant"].includes(server.entries[start][1]?.role)) start--;
        return { context: context(server.entries.slice(start), start > 0), leafId: leaf(), version: `r:${leaf()}` };
      });
    }
    // 这些用例模拟已有 runtime：运行态接口需明确返回 alive，才能在首屏完成前订阅。
    if (url.pathname === "/api/sessions/A/state") return json({ alive: true, busy: false, state: { isStreaming: false, isPromptRunning: false } });
    if (url.pathname === "/api/agent/A" && init.body) {
      const command = JSON.parse(init.body);
      server.commands.push(command);
      if (command.type === "bash") return answer("bash", () => ({ success: true, data: null }));
      return json({ success: true, data: null });
    }
    return json({ running: false, state: { isStreaming: false, isPromptRunning: false } });
  };
  const hook = renderHook(useAgentSession, forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }));
  const flush = async () => { await settle(); hook.flush(); };
  await flush();
  const connect = async () => {
    for (const source of sources) if (source.readyState === 0) source.emit({ type: "connected", sessionId: "A", isStreaming: false });
    await flush();
  };
  if (!deferConnect) await connect();
  const emit = async (event) => {
    sources.filter((source) => source.readyState === 1).at(-1)?.emit(event);
    await flush();
  };
  // An extension's message: pi appends the entry, then sends its events.
  const post = async (id, message) => {
    server.entries.push([id, message]);
    await emit({ type: "message_start", message });
    await emit({ type: "message_end", message });
  };
  const release = async (kind) => {
    const index = server.held.findIndex((held) => held.kind === kind);
    server.held.splice(index, 1)[0].gate.resolve();
    await flush();
  };
  const texts = () => hook.result.messages.map((m) => (typeof m.content === "string" ? m.content : m.content[0]?.text));
  const teardown = () => {
    hook.unmount();
    for (const source of sources) source.close();
    mock.timers.reset();
    deleteSessionViewSnapshot("A");
  };
  return { hook, server, flush, connect, emit, post, release, texts, teardown };
}

test("targeted history keeps the live tail separate and only an off-branch response requests navigation", async () => {
  const env = await setup();
  try {
    assert.equal(await env.hook.result.loadUntilEntryId("e2"), true);
    await env.flush();
    assert.equal(env.server.reads.page, 1);
    assert.deepEqual(env.hook.result.historyWindow.entryIds, ["e2"]);
    assert.equal(env.hook.result.historyWindow.newerEntryId, "e3");
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4"]);
    await env.hook.result.loadEarlierMessages();
    await env.flush();
    assert.deepEqual(env.hook.result.historyWindow.entryIds, ["e1", "e2"]);
    assert.equal(env.hook.result.hasEarlierMessages, false);
    let offBranch = 0;
    assert.equal(await env.hook.result.loadUntilEntryId("other", () => offBranch++), false);
    assert.equal(offBranch, 1);
    env.hook.result.returnToLatest();
    await env.flush();
    assert.equal(env.hook.result.historyWindow, null);
    assert.deepEqual(env.texts(), ["three", "four"]);
    assert.equal(env.hook.result.hasEarlierMessages, true);
  } finally { env.teardown(); }
});

test("同一叶子的握手补读先返回时，仍能定位到新版本里的目标消息", async () => {
  const env = await setup({ deferConnect: true, hold: ["page"] });
  try {
    env.server.hold.add("full");
    const jump = env.hook.result.loadUntilEntryId("e2");
    await env.flush();
    env.server.entries[1] = ["e2", assistant("updated")];
    env.server.entries.unshift(["e0", user("zero")]);
    await env.connect();
    await env.release("full");
    env.server.hold.delete("page");
    await env.release("page");
    assert.equal(await jump, true);
    await env.flush();
    assert.deepEqual(env.hook.result.historyWindow.entryIds, ["e2"]);
    assert.equal(env.server.reads.page, 2);
    assert.deepEqual(env.hook.result.historyWindow.messages, [assistant("updated")]);
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4"]);
  } finally { env.teardown(); }
});

test("returning to the tail cancels a delayed jump without switching branches", async () => {
  const env = await setup({ hold: ["page"] });
  try {
    const jump = env.hook.result.loadUntilEntryId("other", () => assert.fail("cancelled jump switched branch"));
    await env.flush();
    env.hook.result.returnToLatest();
    await env.release("page");
    assert.equal(await jump, false);
    await env.flush();
    assert.equal(env.hook.result.historyWindow, null);
    assert.equal(env.hook.result.loadingEarlierMessages, false);
  } finally { env.teardown(); }
});

test("an idle message appends after the window and keeps the pages loaded above", async () => {
  const env = await setup();
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);
    await env.hook.result.loadEarlierMessages();
    await env.flush();
    assert.deepEqual(env.texts(), ["one", "two", "three", "four"], "the reader paged up");
    const fullReads = env.server.reads.full;

    await env.post("c1", custom("Build finished"));
    assert.deepEqual(env.texts(), ["one", "two", "three", "four", "Build finished"]);
    assert.deepEqual(env.hook.result.entryIds, ["e1", "e2", "e3", "e4", "c1"], "entry ids stay parallel");
    assert.equal(env.server.reads.full, fullReads, "no full read put the newest window back");

    await env.post("c2", custom("hidden", false));
    assert.equal(env.server.reads.tail, 1, "a message pi does not show reads nothing");
    await env.post("c3", { ...custom("truthy"), display: 1 });
    assert.equal(env.server.reads.tail, 2, "any truthy display shows, as in pi");
    // The hidden one comes with it, as a full read holds it; the chat leaves it out.
    assert.deepEqual(env.texts().slice(-3), ["Build finished", "hidden", "truthy"]);
    assert.deepEqual(env.hook.result.entryIds.slice(-3), ["c1", "c2", "c3"]);
  } finally {
    env.teardown();
  }
});

test("空闲短尾页保留共享锚点前的改名记录，替换锚点后的原始记录", async () => {
  const env = await setup({
    entries: [["u1", user("问题")], ["rename", null], ["a1", assistant("答复")], ["old-meta", null]],
    fullWindow: 3,
  });
  try {
    assert.deepEqual(env.hook.result.branchTailEntryIds, ["rename", "a1", "old-meta"]);
    assert.deepEqual(env.hook.result.entryIds, ["a1"]);
    const fullReads = env.server.reads.full;
    // 新尾页只读到答复。改名记录仍是公共祖先，答复后的记录以新尾页为准。
    env.server.entries.pop();
    env.server.entries.push(["new-meta", null]);
    await env.post("c1", custom("扩展消息"));
    assert.deepEqual(env.hook.result.entryIds, ["a1", "c1"]);
    assert.deepEqual(env.hook.result.branchTailEntryIds, ["rename", "a1", "new-meta", "c1"]);
    await env.post("c2", custom("另一条扩展消息"));
    assert.deepEqual(env.hook.result.branchTailEntryIds, ["rename", "a1", "new-meta", "c1", "c2"]);
    assert.equal(env.server.reads.full, fullReads);
  } finally {
    env.teardown();
  }
});

test("a burst arriving while a read is out shares one more read after it", async () => {
  const env = await setup();
  try {
    env.server.hold.add("tail");
    await env.post("c1", custom("one"));
    await env.post("c2", custom("two"));
    await env.post("c3", custom("three"));
    assert.equal(env.server.held.length, 1, "one read out");
    env.server.hold.clear();
    await env.release("tail");
    await env.flush();
    assert.equal(env.server.reads.tail, 2, "the burst took one more read");
    assert.deepEqual(env.texts(), ["three", "four", "one", "two", "three"]);
  } finally {
    env.teardown();
  }
});

test("a full read under way when the message arrives is waited out, forced ones too", async () => {
  // The mount's forced read, answered before the message was written.
  const env = await setup({ hold: ["full"] });
  try {
    env.server.hold = new Set(["tail"]);
    assert.equal(env.server.held.length, 1);
    await env.post("c1", custom("Build finished"));
    assert.equal(env.server.reads.tail, 0, "the read waits for the full read under way");
    await env.release("full");
    assert.equal(env.server.reads.tail, 1);
    assert.deepEqual(env.texts(), ["three", "four"]);
    await env.release("tail");
    assert.deepEqual(env.texts(), ["three", "four", "Build finished"], "the full read's older answer did not take it away");
  } finally {
    env.teardown();
  }
});

test("a message written while a `!` command's read is out still shows", async () => {
  const env = await setup();
  try {
    // The command's own read is answered before the message, which lands while it is out.
    env.server.hold.add("full");
    const running = env.hook.result.handleSend("!ls");
    await env.flush();
    assert.equal(env.server.held.length, 1);
    env.server.hold = new Set(["tail"]);
    await env.post("c1", custom("Build finished"));
    await env.release("full");
    await running;
    await env.flush();
    assert.equal(env.server.reads.tail, 1, "read after the command's read");
    await env.release("tail");
    assert.deepEqual(env.texts(), ["three", "four", "Build finished"]);
  } finally {
    env.teardown();
  }
});

test("a run started while the read is out keeps its messages", async () => {
  const env = await setup();
  try {
    env.server.hold.add("tail");
    await env.post("c1", custom("Build finished"));
    await env.post("c2", custom("again"));
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    await env.connect();
    await sending;
    env.server.entries.push(["u1", user("hello")]);
    await env.emit({ type: "agent_start" });
    await env.emit({ type: "message_end", message: user("hello") });
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    env.server.hold.clear();
    await env.release("tail");
    assert.deepEqual(env.texts(), ["three", "four", "hello"], "the read's answer is dropped while the run goes");
    assert.equal(env.server.reads.tail, 1, "and no read follows it");
    assert.equal(env.hook.result.agentRunning, true);
  } finally {
    env.teardown();
  }
});

test("a read that does not reach back to the window takes the full read", async () => {
  const env = await setup();
  try {
    // A user and an assistant entry the page never saw, then the message.
    env.server.entries.push(["u9", user("elsewhere")], ["a9", assistant("reply")]);
    const fullReads = env.server.reads.full;
    await env.post("c1", custom("Build finished"));
    assert.equal(env.server.reads.full, fullReads + 1);
    assert.deepEqual(env.texts(), ["reply", "Build finished"]);
  } finally {
    env.teardown();
  }
});

test("the cached view survives a session switch after an idle message", async () => {
  const env = await setup();
  let again;
  try {
    await env.post("c1", custom("Build finished"));
    env.hook.unmount();
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4", "c1"], "the unmount kept the view");
    // Coming back shows it before the session read answers.
    env.server.hold.add("full");
    again = renderHook(useAgentSession, forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }));
    await settle();
    again.flush();
    assert.equal(again.result.loading, false);
    assert.deepEqual(again.result.entryIds, ["e3", "e4", "c1"]);
  } finally {
    again?.unmount();
    mock.timers.reset();
    deleteSessionViewSnapshot("A");
  }
});

test("/clone after an idle message copies the branch the view shows", async () => {
  const env = await setup();
  const clone = async () => {
    await env.hook.result.handleBuiltinSlashCommand("/clone");
    await env.flush();
    return env.server.commands.filter((command) => command.type === "clone").at(-1)?.leafId;
  };
  try {
    await env.post("c1", custom("Build finished"));
    assert.equal(env.hook.result.activeLeafId, "c1", "the view and subsequent clone use the appended leaf");
    assert.equal(await clone(), "c1");
    // A full read moves the leaf past the window's last entry: its leaf wins.
    env.server.leafId = "x1";
    await env.hook.result.handleBuiltinSlashCommand("/reload");
    await env.flush();
    assert.equal(env.hook.result.activeLeafId, "x1");
    assert.deepEqual(env.hook.result.entryIds, ["e4", "c1"]);
    assert.equal(await clone(), "x1");
  } finally {
    env.teardown();
  }
});

test("a `!` command's record a tail read finds first waits for the command's read", async () => {
  const env = await setup();
  try {
    env.server.hold.add("bash");
    const running = env.hook.result.handleSend("!make");
    await env.flush();
    assert.equal(env.server.held.length, 1);
    assert.ok(env.hook.result.pendingBash, "the command's card shows");
    // pi records the command; a watcher reacting to what it wrote posts before its reply lands.
    env.server.entries.push(["b1", { role: "bashExecution", command: "make", output: "ok", exitCode: 0, timestamp: 1 }]);
    await env.post("c1", custom("Build finished"));
    assert.equal(env.server.reads.tail, 1);
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4"], "no second card beside the pending one");
    await env.release("bash");
    await running;
    await env.flush();
    assert.equal(env.hook.result.pendingBash, null);
    assert.deepEqual(env.hook.result.entryIds, ["b1", "c1"], "the command's read shows both once");
    assert.equal(env.server.reads.tail, 2, "and the read came again after it");
  } finally {
    env.teardown();
  }
});


test("恢复缓存后挂起校验期间发送消息，释放旧响应不能覆盖刚发出的消息", async () => {
  const env = await setup();
  let again;
  try {
    env.hook.unmount();
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);
    // 挂起切回后的后台 /context 校验，让用户先看到缓存正文并立即发送消息。
    env.server.hold.add("full");
    again = renderHook(useAgentSession, forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }));
    await settle();
    again.flush();
    assert.equal(again.result.loading, false);
    assert.deepEqual(again.result.entryIds, ["e3", "e4"]);

    await env.connect();
    const sent = await again.result.handleSend("hello while validating");
    assert.equal(sent, true);
    await settle();
    again.flush();
    assert.ok(
      again.result.messages.some((message) => message.role === "user" && message.content === "hello while validating"),
      "发送后的乐观气泡应立即显示",
    );

    // 释放早先挂起的旧 /context 校验响应，不得把新消息覆盖回旧快照。
    await env.release("full");
    await settle();
    again.flush();
    assert.ok(
      again.result.messages.some((message) => message.role === "user" && message.content === "hello while validating"),
      "迟到的旧校验响应不得覆盖刚发出的消息",
    );
  } finally {
    again?.unmount();
    deleteSessionViewSnapshot("A");
    resetSessionContextCacheForTests();
    env.teardown();
  }
});

test("预取 v1 后服务端变为 v2，打开会话先复用 v1 再由后台复验更新到 v2", async () => {
  const env = await setup();
  let opened;
  try {
    env.hook.unmount();
    deleteSessionViewSnapshot("A");
    resetSessionContextCacheForTests();

    // 1. 悬停/按下触发预取，拿到 v1（e3, e4）。
    const readsBeforePrefetch = env.server.reads.full;
    prefetchSessionContext("A");
    await settle();
    const readsAfterPrefetch = env.server.reads.full;
    assert.equal(readsAfterPrefetch, readsBeforePrefetch + 1, "预取只新增一次读取，不依赖挂载核对的次数");

    // 2. 预取完成后、用户真正点击前，服务端产生了新消息 v2（e4, c2）。
    env.server.entries.push(["c2", custom("Arrived after prefetch")]);

    // 3. 打开会话：挂起后台复验，先确认界面秒出预取的 v1；再放行复验，确认自动更新到 v2。
    env.server.hold.add("full");
    opened = renderHook(useAgentSession, forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }));
    await settle();
    opened.flush();
    assert.equal(opened.result.loading, false);
    assert.deepEqual(opened.result.entryIds, ["e3", "e4"], "首屏先复用已完成的预取结果");
    assert.equal(env.server.held.filter((item) => item.kind === "full").length, 1, "后台应立即发起带 ETag 的复验请求");

    await env.release("full");
    await settle();
    opened.flush();
    assert.deepEqual(opened.result.entryIds, ["e4", "c2"], "后台复验返回 v2 后应自动更新到最新正文");
  } finally {
    opened?.unmount();
    deleteSessionViewSnapshot("A");
    resetSessionContextCacheForTests();
    env.teardown();
  }
});


test("恢复缓存后挂起校验期间加载更早消息：版本一致时保留扩大窗口，版本变化时更新到最新视图", async () => {
  // 场景一：服务端版本未变，分页与校验交错后保留扩大的窗口 [e1, e2, e3, e4]。
  const envSame = await setup();
  let sameView;
  try {
    envSame.hook.unmount();
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);
    envSame.server.hold.add("full");
    sameView = renderHook(useAgentSession, forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }));
    await settle();
    sameView.flush();
    assert.equal(sameView.result.loading, false);
    assert.deepEqual(sameView.result.entryIds, ["e3", "e4"]);

    const loadedPage = await sameView.result.loadEarlierMessages();
    assert.equal(loadedPage, true);
    await settle();
    sameView.flush();
    assert.deepEqual(sameView.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(sameView.result.hasEarlierMessages, false);

    await envSame.release("full");
    await settle();
    sameView.flush();
    assert.deepEqual(sameView.result.entryIds, ["e1", "e2", "e3", "e4"], "版本一致时不得把分页扩大的窗口裁回首页");
    assert.equal(sameView.result.hasEarlierMessages, false);
  } finally {
    sameView?.unmount();
    deleteSessionViewSnapshot("A");
    resetSessionContextCacheForTests();
    envSame.teardown();
  }

  // 场景二：服务端已产生新消息，挂起校验期间加载更早消息后释放校验，视图仍应更新到最新正文。
  const envChanged = await setup();
  let changedView;
  try {
    envChanged.hook.unmount();
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);
    envChanged.server.entries.push(["c2", custom("Arrived while away")]);

    envChanged.server.hold.add("full");
    changedView = renderHook(useAgentSession, forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }));
    await settle();
    changedView.flush();
    assert.equal(changedView.result.loading, false);
    assert.deepEqual(changedView.result.entryIds, ["e3", "e4"]);

    const loadedPage = await changedView.result.loadEarlierMessages();
    assert.equal(loadedPage, true);
    await settle();
    changedView.flush();
    assert.deepEqual(changedView.result.entryIds, ["e1", "e2", "e3", "e4"]);

    await envChanged.release("full");
    await settle();
    changedView.flush();
    assert.deepEqual(changedView.result.entryIds, ["e4", "c2"], "分页不中断版本校验，服务端有新版本时应更新视图");
  } finally {
    changedView?.unmount();
    deleteSessionViewSnapshot("A");
    resetSessionContextCacheForTests();
    envChanged.teardown();
  }
});


test("分页与同版本首屏校验连续返回且中间未渲染时，不能丢掉前插历史或导致 entryId 错位", async () => {
  const env = await setup();
  let batchedView;
  try {
    env.hook.unmount();
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);

    env.server.hold.add("full");
    batchedView = renderHook(
      useAgentSession,
      forkAgentHookOptions({ session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key }),
      { deferStateUpdaters: true },
    );
    await settle();
    batchedView.flush();
    assert.equal(batchedView.result.loading, false);
    assert.deepEqual(batchedView.result.entryIds, ["e3", "e4"]);

    // 模拟 React 批处理：分页返回后不 flush（延迟执行函数式 updater），紧接着释放同版本的首屏校验。
    const loadedPage = await batchedView.result.loadEarlierMessages();
    assert.equal(loadedPage, true);
    await env.release("full");
    await settle();
    batchedView.flush();

    assert.deepEqual(batchedView.result.entryIds, ["e1", "e2", "e3", "e4"], "同批次内分页与校验连续返回必须保留完整历史");
    assert.equal(batchedView.result.messages.length, batchedView.result.entryIds.length, "消息与 entryId 长度必须一致");
    assert.equal(batchedView.result.hasEarlierMessages, false);
  } finally {
    batchedView?.unmount();
    deleteSessionViewSnapshot("A");
    resetSessionContextCacheForTests();
    env.teardown();
  }
});

for (const trigger of ["agent_start", "send"]) {
  test(`历史补读遇到 ${trigger} 取消时立即退出加载，迟到响应不影响新分页`, async () => {
    resetSessionContextCacheForTests();
    deleteSessionViewSnapshot("A");
    const env = await setup();
    try {
      env.server.hold.add("page");
      const cancelledPage = env.hook.result.loadEarlierMessages();
      await env.flush();
      assert.equal(env.hook.result.loadingEarlierMessages, true);

      if (trigger === "agent_start") {
        // 切回运行中的会话时，SSE 的运行事件可能晚于顶部历史补读到达。
        await env.emit({ type: "agent_start" });
      } else {
        // 即使发送随后被拒绝，入口已经取消了历史请求，也必须结束加载状态。
        assert.equal(await env.hook.result.handleSend(""), false);
        await env.flush();
      }
      assert.equal(env.hook.result.loadingEarlierMessages, false, "取消不能把顶部留在加载中");
      assert.equal(env.hook.result.earlierPageFailed, false, "主动取消不算网络失败");
      assert.equal(env.hook.result.hasEarlierMessages, true, "保留原游标供再次补读");

      const nextPage = env.hook.result.loadEarlierMessages();
      await env.flush();
      assert.equal(env.hook.result.loadingEarlierMessages, true);
      // 网络层模拟旧请求未及时响应取消：它的响应和 finally 都不能干扰新请求。
      await env.release("page");
      assert.equal(await cancelledPage, false);
      assert.equal(env.hook.result.loadingEarlierMessages, true);
      assert.deepEqual(env.hook.result.entryIds, ["e3", "e4"]);

      await env.release("page");
      assert.equal(await nextPage, true);
      assert.equal(env.hook.result.loadingEarlierMessages, false);
      assert.deepEqual(env.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    } finally {
      env.server.hold.clear();
      for (const held of env.server.held) held.gate.resolve();
      env.teardown();
      resetSessionContextCacheForTests();
    }
  });
}
