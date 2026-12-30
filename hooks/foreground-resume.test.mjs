import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { forkAgentHookOptions } from "./__fixtures__/fork-agent-hook-options.mjs";

// 页面被息屏/切到后台再回来：服务端在页面冻结期间可能追加了消息（本轮结束时的重载被
// 冻结打断、定时任务或后台命令唤醒、另一个窗口，或客户端没见过的运行），而客户端以为
// 空闲时不会重新读取，事件流也只重放流式状态、不补已完成的记录。回到前台（以及联网后）
// 要补一次，否则只能切走再切回来才看得到最新消息。
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { resetSessionContextCacheForTests } = await jiti.import("@/lib/session-load-client");
const { resetSessionViewCacheForTests } = await jiti.import("@/lib/session-view-cache");
const { clearDraft, getDraft, setDraft, subscribeRecalledDraft } = await jiti.import("@/lib/draft-store");

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.document = page;
globalThis.window ??= new EventTarget();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
// 每条记录一个不同的时间戳：去重按它判断「是不是同一条已落库的记录」。
let messageClock = 1;
const user = (text) => ({ role: "user", content: text, timestamp: ++messageClock });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: ++messageClock });
const custom = (text) => ({ role: "custom", customType: "watcher", content: text, display: true, timestamp: ++messageClock });

function setVisibility(state) {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
}

function goOnline() {
  globalThis.window.dispatchEvent(new Event("online"));
}

async function setup({ entries, fullWindow = 2, tailWindow = 50, hold = [], stallFull = false, materialized = false, sampleBeforeHold = false } = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  // 首屏缓存是模块级的：同一进程里的用例必须从同一份空白状态开始。
  resetSessionContextCacheForTests();
  resetSessionViewCacheForTests();
  const sources = [];
  // 服务端的分支内容和运行状态：`append` 模拟离开期间写入、页面没有收到 SSE 的消息。
  const server = {
    entries: entries ?? [["e1", user("one")], ["e2", assistant("two")], ["e3", user("three")], ["e4", assistant("four")]],
    busy: false,
    online: true,
    hold: new Set(hold),
    held: [],
    failPrompt: false,
    failPromptNetwork: false,
    prompts: [],
    // 页面离开太久时 runtime 已被回收：`/state` 说没有活着的 session，只有建连才会拉起。
    alive: true,
    thinkingLevel: "off",
    failContext: false,
    stallFull,
    reads: { full: 0, tail: 0, state: 0, details: 0 },
  };
  // 空会话没有末条记录：leaf 是 null，服务端返回的就是空分支。
  const leaf = () => server.entries.at(-1)?.[0] ?? null;
  const context = (slice, hasMore) => ({
    messages: slice.flatMap(([, message]) => message ? [message] : []),
    entryIds: slice.flatMap(([id, message]) => message ? [id] : []),
    branchTailEntryIds: slice.map(([id]) => id),
    oldestEntryId: slice[0]?.[0] ?? null,
    hasMore,
    turnsBefore: 0,
    thinkingLevel: server.thinkingLevel,
    model: null,
  });
  // 尾读只返回最近的一小段（tail=1 到最近一条 user/assistant 记录为止，与 sliceActiveBranch 同义）。
  const tailSlice = (tail) => {
    if (tail !== 1) return server.entries.slice(Math.max(0, server.entries.length - tailWindow));
    let start = server.entries.length - 1;
    while (start > 0 && !["user", "assistant"].includes(server.entries[start][1]?.role)) start--;
    return server.entries.slice(start);
  };
  const answer = async (kind, body) => {
    let value;
    if (server.hold.has(kind)) {
      const gate = Promise.withResolvers();
      server.held.push({ kind, gate });
      // 有些竞态用例需要在挂起前就取样：放行后返回的是结束前的旧快照。
      if (sampleBeforeHold) value = body();
      await gate.promise;
    }
    // 响应体默认在放行之后再构造：同一个 kind 可以先挂起、再决定成功还是失败。
    if (!sampleBeforeHold || !server.hold.has(kind)) value = body();
    return value instanceof Response ? value : json(value);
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
    if (!server.online) throw new TypeError("Failed to fetch");
    if (url.pathname === "/api/sessions/A/details") {
      server.reads.details++;
      return json({ sessionId: "A", filePath: "/A.jsonl", tree: [], leafId: leaf(), version: `r:${leaf()}` });
    }
    if (url.pathname === "/api/sessions/A/context" && url.searchParams.has("before")) {
      const before = url.searchParams.get("before");
      const end = server.entries.findIndex(([id]) => id === before);
      const size = Number(url.searchParams.get("tail")) || 2;
      const ids = server.entries.map(([id]) => id).join(",");
      const start = Math.max(0, end - size);
      return answer("page", () => ({
        context: context(server.entries.slice(start, end), start > 0),
        leafId: leaf(),
        version: `r:${ids}:${leaf()}`,
      }));
    }
    if (url.pathname === "/api/sessions/A/context") {
      if (url.searchParams.has("tail")) {
        server.reads.tail++;
        const slice = tailSlice(Number(url.searchParams.get("tail")));
        return answer("tail", () => ({ context: context(slice, slice[0]?.[0] !== "e1"), leafId: leaf(), version: `r:${slice.map(([id]) => id).join(",")}` }));
      }
      server.reads.full++;
      if (server.stallFull) {
        return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      }
      if (server.failContext) {
        return answer("full", () => new Response(JSON.stringify({ error: "context failed" }), { status: 500, headers: { "Content-Type": "application/json" } }));
      }
      const start = Math.max(0, server.entries.length - fullWindow);
      const ids = server.entries.map(([id]) => id).join(",");
      return answer("full", () => ({ filePath: "/A.jsonl", leafId: leaf(), tree: [], treeFormat: "summary", version: `r:${ids}:${leaf()}`, context: context(server.entries.slice(start), start > 0) }));
    }
    if (url.pathname === "/api/sessions/A/state") {
      server.reads.state++;
      return answer("state", () => ({ alive: server.alive, busy: server.busy, state: { isStreaming: server.busy, isPromptRunning: server.busy } }));
    }
    if (url.pathname === "/api/agent/A" && init.body) {
      const command = JSON.parse(init.body);
      if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
        server.prompts.push(command.message);
        return answer("prompt", () => {
          if (server.failPromptNetwork) throw new TypeError("Failed to fetch");
          return server.failPrompt
            ? new Response(JSON.stringify({ error: "prompt failed" }), { status: 500, headers: { "Content-Type": "application/json" } })
            : { success: true, data: { accepted: true } };
        });
      }
      return json({ success: true, data: null });
    }
    // 运行态读取（reconcile）与 /state 同一契约：busy 才是「这一轮还在跑」。
    if (url.pathname === "/api/agent/A") return json({ alive: server.alive, busy: server.busy, state: { isStreaming: server.busy, isPromptRunning: server.busy } });
    return json({ running: false, state: { isStreaming: false, isPromptRunning: false } });
  };
  let navigationActive = true;
  const hook = renderHook(useAgentSession, forkAgentHookOptions({
    session: materialized ? null : { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" },
    newSessionCwd: materialized ? "/project" : null, newSessionDraftKey: null, t: (key) => key,
    ...(materialized ? { pendingNewSessionControl: { kind: "materialized", sessionId: "A" } } : {}),
    isNavigationActive: () => navigationActive,
  }));
  const flush = async () => { await settle(); hook.flush(); };
  await flush();
  for (const source of sources) if (source.readyState === 0) source.emit({ type: "connected", sessionId: "A", isStreaming: false });
  await flush();
  const texts = () => hook.result.messages.map((m) => (typeof m.content === "string" ? m.content : m.content[0]?.text));
  const append = (...entries) => { server.entries.push(...entries); };
  const emit = async (event) => {
    sources.filter((source) => source.readyState === 1).at(-1)?.emit(event);
    await flush();
  };
  const release = async (kind) => {
    const index = server.held.findIndex((held) => held.kind === kind);
    server.held.splice(index, 1)[0].gate.resolve();
    await flush();
  };
  const teardown = () => {
    hook.unmount();
    for (const source of sources) source.close();
    mock.timers.reset();
    page.visibilityState = "visible";
  };
  const deactivateNavigation = () => { navigationActive = false; };
  return { hook, server, sources, flush, texts, append, emit, release, deactivateNavigation, teardown };
}

test("回到前台追加离开期间新增的一条扩展消息，不重读整页", async () => {
  const env = await setup();
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);
    const fullReads = env.server.reads.full;

    env.append(["c1", custom("Build finished")]);
    setVisibility("hidden");
    assert.equal(env.server.reads.tail, 0, "隐藏时不读");
    setVisibility("visible");
    await env.flush();

    assert.deepEqual(env.texts(), ["three", "four", "Build finished"]);
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4", "c1"]);
    assert.equal(env.server.reads.full, fullReads, "锚点仍在尾页时只追加新增部分");
  } finally {
    env.teardown();
  }
});

test("顶栏「刷新」= 真重开：整页重读、分支树重读、事件流重建", async () => {
  const env = await setup();
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);
    const before = {
      full: env.server.reads.full,
      details: env.server.reads.details,
      state: env.server.reads.state,
      sources: env.sources.length,
    };

    env.append(["e5", user("five")], ["e6", assistant("six")]);
    // 按钮等到读取真正结束才收尾（Promise 结果就是「读完了」）。
    await env.hook.result.refreshSession();
    await env.flush();

    assert.deepEqual(env.texts(), ["five", "six"]);
    assert.deepEqual(env.hook.result.entryIds, ["e5", "e6"]);
    assert.ok(env.server.reads.full > before.full, "走挂载那条整页读取，不是只补尾部");
    assert.ok(env.server.reads.details > before.details, "分支树跟着重读");
    assert.ok(env.server.reads.state > before.state, "运行态也重读一次");
    assert.ok(env.sources.length > before.sources, "事件流断开重连，扩展状态才能重放");
  } finally {
    env.teardown();
  }
});

test("整页重读期间用户发送：迟到的快照不提交，气泡不被盖掉", async () => {
  const env = await setup();
  try {
    env.server.hold.add("full");
    env.server.hold.add("prompt");
    const reopening = env.hook.result.refreshSession();
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "full"), "整页读取在途");

    // 读取还没回来，用户先发了一条（气泡立刻上屏，服务端那份还没有它）。
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    assert.equal(env.texts().at(-1), "hello", "气泡在界面上");

    await env.release("full");
    await env.flush();

    assert.equal(await reopening, false, "没提交就不算重开");
    assert.equal(env.texts().includes("hello"), true, "迟到的整页快照没有盖掉气泡");

    env.server.hold.clear();
    await env.release("prompt");
    await sending;
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("整页读取失败时刷新不算重开：不重连，也不收回阅读位置", async () => {
  const env = await setup();
  try {
    env.server.failContext = true;
    assert.equal(await env.hook.result.refreshSession(), false);
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four"], "旧内容留着");
  } finally {
    env.server.failContext = false;
    env.teardown();
  }
});

test("首次打开超时显示重试入口，原地重试可以恢复会话", async () => {
  const env = await setup({ stallFull: true });
  try {
    assert.equal(env.hook.result.loading, true);
    mock.timers.tick(30_000);
    await env.flush();
    assert.equal(env.hook.result.loading, false);
    assert.equal(env.hook.result.error, "chat.sessionLoadTimeout");
    env.server.stallFull = false;
    env.hook.result.handleRetryBlockedLoad();
    await env.flush();
    assert.equal(env.hook.result.error, null);
    assert.deepEqual(env.texts(), ["three", "four"]);
  } finally {
    env.teardown();
  }
});
test("整页刷新超时仍能看原消息，下一次刷新可以直接恢复", async () => {
  const env = await setup();
  try {
    env.server.stallFull = true;
    const refreshing = env.hook.result.refreshSession();
    await env.flush();
    mock.timers.tick(30_000);
    await env.flush();
    assert.equal(await refreshing, false);
    assert.deepEqual(env.texts(), ["three", "four"]);
    assert.equal(env.hook.result.error, null);
    assert.equal(env.hook.result.loading, false);
    env.server.stallFull = false;
    assert.equal(await env.hook.result.refreshSession(), true);
    env.sources.at(-1).emit({ type: "connected", sessionId: "A", isStreaming: false });
    await env.flush();
  } finally {
    env.teardown();
  }
});

test("首屏和运行状态都还在路上时切走，旧状态返回不能重新订阅事件流", async () => {
  const env = await setup({ hold: ["full", "state"] });
  try {
    assert.equal(env.sources.length, 0);
    env.hook.unmount();
    await env.release("state");
    await env.release("full");
    assert.equal(env.sources.length, 0);
  } finally {
    env.teardown();
  }
});

test("已有会话等待建连时切走，仍用捕获的 sid 后台提交一次", async () => {
  const env = await setup();
  try {
    // 让下一次发送重新建连：旧连接已经失效。
    env.sources.at(-1).close();
    const before = env.sources.length;
    const sending = env.hook.result.handleSend("切走后仍要发送");
    await env.flush();
    assert.equal(env.sources.length, before + 1, "发送在等新连接");
    assert.deepEqual(env.server.prompts, [], "建连确认前还不能提交");

    env.deactivateNavigation();
    env.hook.unmount();
    await sending;
    await env.flush();

    assert.deepEqual(env.server.prompts, ["切走后仍要发送"], "用已捕获的会话身份后台提交一次");
  } finally {
    env.teardown();
  }
});

for (const mode of ["steer", "followUp"]) {
  test(`已点击${mode}后切走，仍只向原会话提交一次`, async () => {
    const env = await setup();
    try {
      const sending = env.hook.result.handleQueuedSubmit("运行中排队", mode);
      env.deactivateNavigation();
      env.hook.unmount();
      assert.equal(await sending, true);
      assert.deepEqual(env.server.prompts, ["运行中排队"]);
    } finally {
      env.teardown();
    }
  });
}
test("点击排队后立即 Stop，仍在检查命令的消息不派发", async () => {
  const env = await setup();
  try {
    const sending = env.hook.result.handleQueuedSubmit("这条不要发送", "steer");
    await env.hook.result.handleAbort();
    assert.equal(await sending, false);
    assert.deepEqual(env.server.prompts, []);
  } finally {
    env.teardown();
  }
});
test("等待建连时真实启动失败，即使已经切走也不后台补发", async () => {
  const env = await setup();
  try {
    env.sources.at(-1).close();
    const before = env.sources.length;
    const sending = env.hook.result.handleSend("真实失败不能发送");
    await env.flush();
    assert.equal(env.sources.length, before + 1);

    env.deactivateNavigation();
    env.sources.at(-1).emit({ type: "startup_error", errorMessage: "真实建连失败", retryable: false });
    assert.equal(await sending, false);
    await env.flush();
    assert.deepEqual(env.server.prompts, [], "启动失败不是切走造成的主动关闭");
  } finally {
    env.teardown();
  }
});

test("等待建连时按 Stop，切走也只回到草稿，不补发", async () => {
  const env = await setup();
  try {
    env.sources.at(-1).close();
    const before = env.sources.length;
    const sending = env.hook.result.handleSend("Stop 后不能发送");
    await env.flush();
    assert.equal(env.sources.length, before + 1);

    await env.hook.result.handleAbort();
    await env.flush();
    env.deactivateNavigation();
    env.hook.unmount();
    assert.equal(await sending, false);
    await env.flush();
    assert.deepEqual(env.server.prompts, [], "Stop 代次已经推进，不能用后台提交绕过");
  } finally {
    env.teardown();
  }
});

test("runtime 已回收时刷新也会建连：状态查询不会启动它", async () => {
  const env = await setup();
  try {
    env.server.alive = false;
    const before = env.sources.length;
    assert.equal(await env.hook.result.refreshSession(), true);
    await env.flush();
    assert.equal(env.sources.length, before, "不阻塞这次读取，延迟再连");
    mock.timers.tick(800);
    await env.flush();
    assert.equal(env.sources.length, before + 1, "延迟后照样建连，扩展状态与用量才读得到");
  } finally {
    env.server.alive = true;
    env.teardown();
  }
});

test("冷会话的建连排期随卸载收回", async () => {
  const env = await setup();
  try {
    env.server.alive = false;
    const before = env.sources.length;
    assert.equal(await env.hook.result.refreshSession(), true);
    await env.flush();
    env.hook.unmount();
    mock.timers.tick(800);
    await env.flush();
    assert.equal(env.sources.length, before, "卸载后不再为这个会话连");
  } finally {
    env.server.alive = true;
    env.teardown();
  }
});


test("回到前台重读离开期间追加的多条消息", async () => {
  const env = await setup();
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);

    env.append(["e5", user("five")], ["e6", assistant("six")]);
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.deepEqual(env.texts(), ["five", "six"], "尾页就是最新的一页");
  } finally {
    env.teardown();
  }
});

test("内容没变时不提交，已翻出的历史窗口保持原样", async () => {
  const env = await setup();
  try {
    await env.hook.result.loadEarlierMessages();
    await env.flush();
    assert.deepEqual(env.texts(), ["one", "two", "three", "four"]);
    const before = env.hook.result.messages;

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.equal(env.hook.result.messages, before, "同一份消息数组");
    assert.deepEqual(env.texts(), ["one", "two", "three", "four"]);
  } finally {
    env.teardown();
  }
});

test("服务端在离开期间自己开了一轮：接回消息与订阅", async () => {
  const env = await setup();
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);
    const streamCount = env.sources.length;
    // 息屏期间系统回收了这条连接：连接状态已经不是打开。
    env.sources.at(-1).close();

    env.server.busy = true;
    env.append(["e5", user("five")]);
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.equal(env.hook.result.agentRunning, true, "界面重新接管这一轮");
    assert.equal(env.sources.length, streamCount + 1, "重新订阅会话事件流");
    assert.deepEqual(env.texts(), ["three", "four", "five"], "接管后补上离开期间的消息，并保留已加载的窗口");
    assert.equal(env.hook.result.entryIds.at(-1), "e5");
  } finally {
    env.teardown();
  }
});

test("客户端仍认为运行中时，回到前台补齐冻结期间完成的轮次", async () => {
  const env = await setup();
  try {
    // 息屏前这一轮已经跑起来了（界面在等模型），连接随后失效。
    await env.emit({ type: "agent_start" });
    assert.equal(env.hook.result.agentRunning, true);
    assert.deepEqual(env.texts(), ["three", "four"]);
    env.sources.at(-1).close();

    // 后台期间服务端完成了工具轮次与回复，这些事件页面一条都没收到。
    env.server.busy = true;
    env.append(["e5", assistant("five")], ["e6", assistant("six")]);
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.deepEqual(env.texts(), ["three", "four", "five", "six"], "漏掉的记录被补上，不是只更新运行状态");
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4", "e5", "e6"]);
    assert.equal(env.hook.result.agentRunning, true);
  } finally {
    env.teardown();
  }
});

test("迟到的整页快照不覆盖读取期间落地的实时消息", async () => {
  const env = await setup({ tailWindow: 2 });
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);
    env.server.busy = true;
    env.append(["e5", user("five")], ["e6", assistant("six")]);
    // 尾页只到 e6：锚点 e4 不在里面，补读只能整页重读。
    env.server.hold.add("full");

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.equal(env.server.held.length, 1, "整页重读已经发出");
    assert.deepEqual(env.texts(), ["three", "four"], "快照还没回来");

    // 读取还在路上时，事件流先送来一条已经落库的回复。
    env.append(["e7", assistant("seven")]);
    await env.emit({ type: "message_end", message: assistant("seven") });
    assert.deepEqual(env.texts(), ["three", "four", "seven"]);

    // 旧快照（e5、e6）晚到：不能整页替换掉刚到的 seven，而是重读一次。
    env.server.hold.clear();
    await env.release("full");
    mock.timers.tick(200);
    await env.flush();

    assert.deepEqual(env.texts(), ["six", "seven"], "重读后的窗口含最新记录，且没有把 seven 冲掉");
    assert.deepEqual(env.hook.result.entryIds, ["e6", "e7"]);
  } finally {
    env.teardown();
  }
});

test("网络中断时整页刷新保留消息，仍连着的 SSE 延迟补读一次", async () => {
  const env = await setup();
  try {
    env.server.online = false;
    assert.equal(await env.hook.result.refreshSession(), false);
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four"]);
    assert.equal(env.hook.result.error, null);
    env.append(["e5", user("five")]);
    env.server.online = true;
    mock.timers.tick(1000);
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "five"]);
    const reads = env.server.reads.tail;
    mock.timers.tick(1000);
    await env.flush();
    assert.equal(env.server.reads.tail, reads);
  } finally {
    env.teardown();
  }
});

test("空白用户事件不认领命令气泡，确认空闲即移除命令，重读失败也不残留", async () => {
  const env = await setup();
  try {
    env.server.busy = true;
    await env.hook.result.handleSend("/review");
    await env.emit({ type: "message_end", message: user(" ") });
    assert.deepEqual(env.texts(), ["three", "four", "/review"]);
    env.server.busy = false;
    env.server.hold.add("full");
    await env.emit({ type: "prompt_done" });
    assert.deepEqual(env.texts(), ["three", "four"]);
    env.server.failContext = true;
    await env.release("full");
    assert.deepEqual(env.texts(), ["three", "four"]);
  } finally {
    env.teardown();
  }
});

test("回到页面时网络还没通：联网后补上那次没读成的消息", async () => {
  const env = await setup();
  try {
    assert.deepEqual(env.texts(), ["three", "four"]);
    env.server.online = false;
    env.append(["e5", user("five")], ["e6", assistant("six")]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four"], "断网时读不到就停在原处");

    env.server.online = true;
    goOnline();
    await env.flush();

    assert.deepEqual(env.texts(), ["five", "six"], "联网后补上离开期间的新消息");
  } finally {
    env.teardown();
  }
});

test("补读先带进界面的记录，迟到的 message_end 不再追加一遍", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    // 冻结期间这条回复写完了，但页面只收到开头，收尾事件还在缓冲里。
    const missed = assistant("five");
    env.append(["e5", missed]);
    // 流式快照就是同一条消息的未完成版（时间戳相同）。
    await env.emit({ type: "message_start", message: { ...missed, content: [{ type: "text", text: "fi" }] } });
    assert.ok(env.hook.result.streamingStore.getState().streamingMessage, "界面上还挂着流式气泡");

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "five"], "补读先把它带进界面");

    // 恢复后这条已经过时的事件才送到：不能再追加一次，但流式气泡要收尾。
    await env.emit({ type: "message_end", message: missed });
    assert.deepEqual(env.texts(), ["three", "four", "five"], "没有重复");
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4", "e5"]);
    assert.equal(env.hook.result.streamingStore.getState().streamingMessage, null, "流式气泡已收尾");
  } finally {
    env.teardown();
  }
});

test("首屏补页期间落地的实时消息不会被补页的合并视图覆盖", async () => {
  const env = await setup({ tailWindow: 2 });
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    // 分支尾部是一串过程记录：首屏一页没有可见消息，加载会自动往前补页。
    env.append(["m1", null], ["m2", null]);
    env.server.hold.add("page");

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.equal(env.server.held.length, 1, "补页请求已经发出");

    // 补页还在路上时，事件流先送来一条已经落库的回复。
    const live = assistant("seven");
    env.append(["e7", live]);
    await env.emit({ type: "message_end", message: live });
    assert.deepEqual(env.texts(), ["seven"]);

    // 合并后的旧视图晚到：不能把刚到的回复换掉，而是重读一次。
    env.server.hold.clear();
    await env.release("page");
    mock.timers.tick(200);
    await env.flush();

    assert.deepEqual(env.texts(), ["seven"], "实时消息还在，且只出现一次");
    assert.deepEqual(env.hook.result.entryIds, ["e7"]);
  } finally {
    env.teardown();
  }
});

for (const materialized of [false, true]) test(`${materialized ? "已初始化的新会话" : "已有会话"} A→B→A 后旧发送迟到失败，恢复草稿并通知当前挂载的输入框`, async () => {
  const env = await setup({ materialized });
  const key = materialized ? "new:/project" : "A";
  try {
    env.server.hold.add("prompt");
    env.server.failPromptNetwork = true;
    setDraft(key, {
      value: "回到 A 后输入",
      images: [{ data: "bmV3", mimeType: "image/png" }],
      textAttachment: "新附件",
      references: [{ id: "new-ref", title: "新引用" }],
    });
    const received = [];
    const unsubscribe = subscribeRecalledDraft(key, (draft) => received.push(draft));

    const sending = env.hook.result.handleSend("旧提交", [
      { data: "b2xk", mimeType: "image/png", previewUrl: "blob:old" },
    ]);
    await env.flush();
    assert.deepEqual(env.server.prompts, ["旧提交"]);

    // 切走会让旧实例卸载；随后回到 A 的输入框已经读过上面的草稿。
    env.deactivateNavigation();
    env.hook.unmount();
    await env.release("prompt");
    assert.equal(await sending, true, "请求已发出，失败结果不确定时按未确认处理");
    await env.flush();

    if (materialized) assert.equal(getDraft("A"), null, "未列入侧栏的会话 ID 不能持有恢复的草稿");
    const restored = getDraft(key);
    assert.equal(restored.value, "旧提交\n\n回到 A 后输入", "迟到提交并回现有正文之前");
    assert.deepEqual(restored.images, [
      { data: "b2xk", mimeType: "image/png" },
      { data: "bmV3", mimeType: "image/png" },
    ]);
    assert.equal(restored.textAttachment, "新附件", "现有 TXT 附件不被覆盖");
    assert.deepEqual(restored.references, [{ id: "new-ref", title: "新引用" }]);
    assert.equal(received.length, 1, "当前输入框收到一次迟到恢复");
    assert.equal(received[0].value, "旧提交");
    assert.equal(received[0].textAttachment, undefined, "只通知本次失败的提交，当前输入框自己合并");
    assert.equal(env.server.prompts.length, 1, "不确定的提交绝不自动重发");
    unsubscribe();
  } finally {
    env.server.hold.clear();
    clearDraft(key);
    clearDraft("A");
    env.teardown();
  }
});

test("发送中的乐观气泡在服务端还没有这条消息时不会被抹掉", async () => {
  const env = await setup();
  try {
    // 发送请求还挂着：界面上只有这张乐观气泡，服务端文件里还没有这条记录。
    env.server.hold.add("prompt");
    env.server.busy = true;
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"], "补读照常提交，气泡接回末尾");

    env.server.hold.clear();
    await env.release("prompt");
    await sending;
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"], "发送确认后气泡照常在");
  } finally {
    env.teardown();
  }
});

test("响应还没回来但服务端早已落库：补读照常提交，不漏中间消息也不重复", async () => {
  const env = await setup();
  try {
    // 提交响应被挂起（弱网常见），服务端其实早已受理并继续跑。
    env.server.hold.add("prompt");
    env.server.busy = true;
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    env.append(["e5", user("hello")], ["e6", assistant("six")]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["hello", "six"], "按位置认出它已落库，中间的消息也补上了");
    assert.deepEqual(env.hook.result.entryIds, ["e5", "e6"]);

    // 响应回来之后也不能再冒出一条重复的乐观气泡。
    env.server.hold.clear();
    await env.release("prompt");
    await sending;
    await env.flush();
    assert.deepEqual(env.texts(), ["hello", "six"]);
  } finally {
    env.teardown();
  }
});

test("补读带进完整回复后，冻结前的半截流式气泡要收尾", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    // 息屏前这条回复正在输出，页面只收到开头；断线期间它写完了，服务端在等工具。
    const reply = assistant("five");
    env.append(["e5", reply]);
    await env.emit({ type: "message_start", message: { ...reply, content: [{ type: "text", text: "fi" }] } });
    assert.ok(env.hook.result.streamingStore.getState().streamingMessage);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    // 结束事件不会重放（真正断线重连只重放当前流式快照），补读必须自己收尾。
    assert.deepEqual(env.texts(), ["three", "four", "five"]);
    assert.equal(env.hook.result.streamingStore.getState().streamingMessage, null, "旧的半截气泡已清掉");
  } finally {
    env.teardown();
  }
});

test("回查在途时的第二次刷新不会把气泡弄丢", async () => {
  const env = await setup();
  try {
    env.server.hold.add("prompt");
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    // 断线期间又写了四条，服务端还在跑：第一次补读整页重读后越过锚点，触发回查。
    env.append(
      ["e5", assistant("five")], ["e6", assistant("six")],
      ["e7", assistant("seven")], ["e8", assistant("eight")],
    );
    env.server.busy = true;
    env.server.hold.add("page");
    void env.hook.result.refreshSession();
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "page"), "第一次回查在途");

    // 第一次的整页提交已经把气泡清掉；实时消息再落一条，第二次补读就会走整页重读。
    await env.emit({ type: "message_end", message: assistant("live nine") });
    assert.notEqual(env.hook.result.messages.length, env.hook.result.entryIds.length, "视图与 entryId 不齐");

    env.server.hold.add("full");
    void env.hook.result.refreshSession();
    await env.flush();

    // 先让第一次的回查返回（它会把气泡接回来），再放行第二次的整页提交。
    await env.release("page");
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "full"), "第二次整页读取还在途");
    await env.release("full");
    await env.flush();

    assert.equal(env.texts().filter((text) => text === "hello").length, 1, "气泡没有丢，也没有重复");

    env.server.hold.clear();
    await env.release("prompt");
    await sending;
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("重试等待期间换了发送：旧读取不再提交，新气泡留着", async () => {
  const env = await setup();
  try {
    // A 发送挂起，界面上是 A 的气泡；随后这一轮真的跑起来了。
    env.server.hold.add("prompt");
    const a = env.hook.result.handleSend("hello A");
    await env.flush();
    await env.emit({ type: "agent_start" });

    // 断线期间文件里多了四条：运行中的补读要整页重读（气泡让视图与 entryId 不齐）。
    env.append(
      ["e5", assistant("five")], ["e6", assistant("six")],
      ["e7", assistant("seven")], ["e8", assistant("eight")],
    );
    env.server.hold.add("full");
    void env.hook.result.refreshSession();
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "full"), "整页读取在途");

    // 读取期间又开了一轮：这次快照作废（stale），隔 150ms 重试。
    await env.emit({ type: "agent_start" });
    await env.release("full");
    await env.flush();

    // 重试等待期间：A 失败，用户改发 B（也还没落库）。
    env.server.failPrompt = true;
    env.server.hold.clear();
    await env.release("prompt");
    await a;
    await env.flush();
    assert.equal(env.texts().includes("hello A"), false, "A 的气泡已经撤掉");

    env.server.failPrompt = false;
    env.server.hold.add("prompt");
    const b = env.hook.result.handleSend("hello B");
    await env.flush();
    assert.equal(env.texts().at(-1), "hello B");

    // 重试从这里开始：它捕获的是 A 的气泡，不能把 B 盖掉，也不能把 A 接回来。
    mock.timers.tick(150);
    await env.flush();
    assert.equal(env.texts().at(-1), "hello B", "界面仍然是新那一次发送");
    assert.equal(env.texts().filter((text) => String(text).startsWith("hello")).length, 1);

    env.server.hold.clear();
    await env.release("prompt");
    await b;
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("旧回查返回时不认领同一段文字的新一次发送", async () => {
  const env = await setup();
  try {
    // 第一次发送被挂起，随后失败。
    env.server.failPrompt = true;
    env.server.hold.add("prompt");
    const first = env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    env.append(
      ["e5", assistant("five")], ["e6", assistant("six")],
      ["e7", assistant("seven")], ["e8", assistant("eight")],
    );
    // 空闲补读也会整页重读并越过锚点（这里不让服务端 busy：发送失败后要能再发一次）。
    env.server.hold.add("page");
    void env.hook.result.refreshSession();
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "page"), "回查在途");

    await env.release("prompt");
    await first;
    await env.flush();

    // 用户又发了同一段文字：正文键相同，但这是另一次发送。
    env.server.failPrompt = false;
    env.server.hold.add("prompt");
    const second = env.hook.result.handleSend("hello");
    await env.flush();
    assert.equal(env.texts().filter((text) => text === "hello").length, 1, "界面上只有新那张气泡");

    // 旧回查这时才返回：它属于上一次发送，不能动这一次的气泡。
    await env.release("page");
    await env.flush();
    assert.equal(env.texts().filter((text) => text === "hello").length, 1, "旧回查不许再插一遍，也不许清掉新标记");

    env.server.hold.clear();
    await env.release("prompt");
    await second;
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("回查还没回来时消息已送达：不再把乐观气泡插一遍", async () => {
  const env = await setup();
  try {
    // 发送请求挂着：界面上只有这张气泡，文件里还没有这条记录。
    env.server.hold.add("prompt");
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    // 服务端接着往下跑，断线期间又写了四条：补读先按运行中接管，整页重读那页已经越过锚点，
    // 还得再往前回查。
    env.append(
      ["e5", assistant("five")], ["e6", assistant("six")],
      ["e7", assistant("seven")], ["e8", assistant("eight")],
    );
    env.server.busy = true;
    env.server.hold.add("page");
    void env.hook.result.refreshSession();
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "page"), "回查在途");

    // 回查期间用户消息送达：标记被收掉，正式消息已经追加。
    const delivered = user("hello");
    env.append(["e9", delivered]);
    await env.emit({ type: "message_end", message: { role: "user", content: "hello", timestamp: delivered.timestamp } });

    await env.release("page");
    await env.flush();
    assert.equal(env.texts().filter((text) => text === "hello").length, 1, "同一条输入只留一份");

    env.server.hold.clear();
    await env.release("prompt");
    await sending;
    await env.flush();
    assert.equal(env.texts().filter((text) => text === "hello").length, 1);
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("空会话里发送挂起时补读，气泡不会被当成已落库抹掉", async () => {
  // 已保存但还没有任何消息的会话（例如空分叉）：读取前窗口一个 entryId 都没有。
  const env = await setup({ entries: [] });
  try {
    assert.deepEqual(env.texts(), []);

    env.server.hold.add("prompt");
    env.server.busy = true;
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["hello"]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    // 空页已经到分支起点：没有用户消息就是还没落库，气泡得接回来。
    assert.deepEqual(env.texts(), ["hello"]);

    // 服务端受理之后，气泡被真正落库的那条替换。
    env.server.hold.clear();
    await env.release("prompt");
    env.append(["e1", user("hello")]);
    await env.emit({ type: "message_end", message: { role: "user", content: "hello", timestamp: 9001 } });
    await sending;
    await env.flush();
    assert.deepEqual(env.texts(), ["hello"]);
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("发送挂起期间连续两次补读，乐观气泡都还在", async () => {
  const env = await setup();
  try {
    env.server.hold.add("prompt");
    env.server.busy = true;
    const sending = env.hook.result.handleSend("hello");
    await env.flush();

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    // 整页提交会清掉气泡本体：第一次接回时必须把它写回去，否则第二次补读再接不回。
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"], "第二次补读也保住了气泡");

    env.server.hold.clear();
    await env.release("prompt");
    await sending;
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);
  } finally {
    env.teardown();
  }
});

test("补读之后迟到的 agent_start 不会让同一条 message_end 再追加一遍", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    const reply = assistant("five");
    env.append(["e5", reply]);
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "five"]);

    // 自动重试或断线缓冲会让已经跑起来的一轮再收到一个 `agent_start`：它属于同一轮，
    // 不能把补读刚建立起来的去重记录清掉。
    await env.emit({ type: "agent_start" });
    await env.emit({ type: "message_end", message: reply });
    await env.flush();

    assert.deepEqual(env.texts(), ["three", "four", "five"], "不再追加一遍");
    assert.equal(env.hook.result.messages.length, env.hook.result.entryIds.length, "视图仍然对齐");
  } finally {
    env.teardown();
  }
});

test("补读进行中再点刷新：等排队的那一轮也读完才返回", async () => {
  const env = await setup();
  try {
    // 客户端认为这一轮还在跑：补读读一整页（尾部 50 条），锚点还在页里就只追加。
    await env.emit({ type: "agent_start" });
    env.append(["e5", assistant("five")]);
    env.server.hold.add("tail");
    const first = env.hook.result.refreshSession();
    await settle();
    assert.equal(env.server.held.length, 1, "第一次补读卡在尾部读取上");

    let secondDone = false;
    const second = env.hook.result.refreshSession().then(() => { secondDone = true; });
    await settle();
    assert.equal(secondDone, false, "排队的这一轮还没开始读，不能先收尾");

    await env.release("tail");
    assert.equal(secondDone, false, "排队的那一轮还在读");
    await env.release("tail");

    await first;
    await second;
    assert.equal(secondDone, true);
    assert.deepEqual(env.texts(), ["three", "four", "five"]);
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("发送成功但漏收了用户消息的 message_end：恢复时照常补读，乐观气泡不再挡路", async () => {
  const env = await setup();
  try {
    env.server.busy = true;
    // POST 成功，服务端已经落库并继续跑；页面只发出去了这条消息，没有收到它的 message_end。
    const sent = user("hello");
    await env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);
    env.append(["e5", sent], ["e6", assistant("six")]);
    assert.ok(!env.hook.result.entryIds.includes("e5"), "这条用户消息的落库确认没送到");

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.deepEqual(env.texts(), ["hello", "six"], "补读认出它早已落库，中间的消息也补上了");
    assert.deepEqual(env.hook.result.entryIds, ["e5", "e6"]);
  } finally {
    env.teardown();
  }
});

test("补读之后同类型同正文的新自定义记录照常显示", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    // 冻结期间写好的扩展消息，它的重放还没送达。
    const first = custom("Build finished");
    env.append(["c1", first]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "Build finished"]);

    // 同一轮里又来一条类型和正文都一样、记录不同的新消息：不能被当成重复吞掉。
    const second = custom("Build finished");
    env.append(["c2", second]);
    await env.emit({ type: "message_end", message: second });
    assert.deepEqual(env.texts(), ["three", "four", "Build finished", "Build finished"]);
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4", "c1", "c2"], "新记录从持久化历史补齐");
  } finally {
    env.teardown();
  }
});

test("用户消息被后台记录挤出尾页后，恢复仍然补读", async () => {
  const env = await setup();
  try {
    env.server.busy = true;
    // POST 成功、服务端已落库；它的 message_end 没送到。
    const sent = user("hello");
    await env.hook.result.handleSend("hello");
    await env.flush();
    // 后台跑了很久：这条用户消息已经被挤出一页 50 条的尾页。
    env.append(["e5", sent]);
    for (let index = 0; index < 55; index += 1) {
      env.append([`t${index}`, assistant(`step ${index}`)]);
    }
    assert.ok(!env.hook.result.entryIds.includes("e5"), "落库确认没送到");

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.deepEqual(env.texts(), ["step 53", "step 54"], "补读照常提交到最新一页，没有被过期标记挡住");
    assert.deepEqual(env.hook.result.entryIds, ["t53", "t54"]);
  } finally {
    env.teardown();
  }
});

test("连续两次补读后，第一次的记录仍能拦住迟到的事件", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;

    const first = assistant("five");
    env.append(["e5", first]);
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "five"]);

    // 第一条的事件还没送到，又回了一次前台：这次补进 e6。
    const second = assistant("six");
    env.append(["e6", second]);
    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "five", "six"]);

    // 现在 e5 的 message_end 才到：它在第一次补读时已经进过界面，不能再追加一遍。
    await env.emit({ type: "message_end", message: first });
    assert.deepEqual(env.texts(), ["three", "four", "five", "six"], "没有重复");
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4", "e5", "e6"]);
  } finally {
    env.teardown();
  }
});

test("发送的内容在历史里被展开或换成 URL 时，恢复照样补读", async () => {
  const env = await setup();
  try {
    env.server.busy = true;
    await env.hook.result.handleSend("hello");
    await env.flush();
    // 服务端展开成了别的内容（`/skill:` / 提示模板），带图时图片也会换成 URL：
    // 正文与发送时不一致，但这条消息确实已经落库。
    env.append(["e5", user("EXPANDED: hello")], ["e6", assistant("six")]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();

    assert.deepEqual(env.texts(), ["EXPANDED: hello", "six"], "按位置判定已落库，补读没有被挡住");
    assert.deepEqual(env.hook.result.entryIds, ["e5", "e6"]);
  } finally {
    env.teardown();
  }
});

test("补读带进的自定义消息，其迟到事件（时间戳不同）不再重复显示", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    // 排队投递的自定义消息：事件里是创建时间，文件里是落盘时间，两者不同。
    const written = custom("Build finished");
    env.append(["c1", written]);

    setVisibility("hidden");
    setVisibility("visible");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "Build finished"]);

    // 缓冲中的事件现在才到，携带的是原来的时间戳。
    const delivered = { ...written, timestamp: written.timestamp + 5 };
    await env.emit({ type: "message_end", message: delivered });
    await env.flush();

    assert.deepEqual(env.texts(), ["three", "four", "Build finished"], "没有重复");
    assert.deepEqual(env.hook.result.entryIds, ["e3", "e4", "c1"]);
  } finally {
    env.teardown();
  }
});

// #2070：就绪过的 SSE 流断开重连后，服务端只重放仍进行中的工具调用，不重放断线期间
// 已经完成的工具结果、整条消息或结束事件；客户端要自己补读并确认运行态。
const dropStream = (env) => {
  const source = env.sources.at(-1);
  source.readyState = 0;
  source.onerror?.({});
  return source;
};

test("事件流断开重连会补读漏掉的工具结果与回复", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    const source = dropStream(env);
    const before = { tail: env.server.reads.tail, full: env.server.reads.full };
    const toolResult = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "bash",
      content: [{ type: "text", text: "TOOL OK" }],
      timestamp: ++messageClock,
    };
    env.append(["e5", assistant("missed reply")], ["e6", toolResult]);

    source.emit({ type: "connected", sessionId: "A", isStreaming: true });
    await env.flush();
    await env.flush();

    assert.deepEqual(env.hook.result.entryIds.slice(-2), ["e5", "e6"], "漏掉的回复与工具结果都补回");
    assert.ok(env.texts().includes("missed reply"));
    assert.ok(env.server.reads.tail > before.tail, "重连走本地尾部补读，不整页替换");
    assert.equal(env.server.reads.full, before.full);
    assert.equal(env.hook.result.agentRunning, true, "服务端仍在运行时不结算");
  } finally {
    env.teardown();
  }
});

test("重连补读不会抹掉发送中的乐观气泡", async () => {
  const env = await setup();
  try {
    env.server.hold.add("prompt");
    env.server.busy = true;
    const sending = env.hook.result.handleSend("hello");
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"]);

    const source = dropStream(env);
    source.emit({ type: "connected", sessionId: "A", isStreaming: true });
    await env.flush();
    await env.flush();

    assert.deepEqual(env.texts(), ["three", "four", "hello"], "重连补读保留发送令牌与乐观气泡");
    env.server.hold.clear();
    await env.release("prompt");
    await sending;
    await env.flush();
    assert.deepEqual(env.texts(), ["three", "four", "hello"], "确认后照常落成一条消息");
  } finally {
    env.teardown();
  }
});

test("断线期间完成的轮次在重连后补回最终回复并结算", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    const source = dropStream(env);
    env.server.busy = false;
    env.append(["e5", assistant("final reply")]);

    source.emit({ type: "connected", sessionId: "A", isStreaming: false });
    for (let index = 0; index < 4; index += 1) await env.flush();

    assert.ok(env.hook.result.entryIds.includes("e5"), "补读带回最终回复");
    assert.ok(env.texts().includes("final reply"));
    assert.equal(env.hook.result.agentRunning, false, "确认服务端空闲后按漏掉的结束事件收尾");
  } finally {
    env.teardown();
  }
});

test("直接来源关闭后重建连接也会补读漏掉的消息", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    const beforeSources = env.sources.length;
    const source = env.sources.at(-1);
    source.readyState = 2;
    source.onerror?.({});
    await env.flush();
    mock.timers.tick(1000);
    await env.flush();
    assert.equal(env.sources.length, beforeSources + 1, "断开后重新建立来源");

    env.append(["e5", assistant("after reconnect")]);
    env.sources.at(-1).emit({ type: "connected", sessionId: "A", isStreaming: true });
    for (let index = 0; index < 3; index += 1) await env.flush();
    assert.ok(env.hook.result.entryIds.includes("e5"));
    assert.ok(env.texts().includes("after reconnect"));
  } finally {
    env.teardown();
  }
});

// 5c83bea：重连补读在途时这一轮结束了，读到的旧尾页/旧状态快照不能盖掉最终回复或复活运行。
test("重连补读在途时轮次结束：迟到的旧尾页不能盖掉最终回复", async () => {
  const env = await setup({ sampleBeforeHold: true });
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    env.append(["e5", assistant("before end")]);
    env.server.hold.add("tail");
    const source = dropStream(env);
    source.emit({ type: "connected", sessionId: "A", isStreaming: true });
    await env.flush();
    await env.flush();
    assert.ok(env.server.held.some((held) => held.kind === "tail"), "重连尾读挂起");

    env.server.busy = false;
    env.append(["e6", assistant("final reply")]);
    await env.emit({ type: "agent_end" });
    for (let index = 0; index < 4; index += 1) await env.flush();
    assert.ok(env.texts().includes("final reply"));

    await env.release("tail");
    for (let index = 0; index < 4; index += 1) await env.flush();
    assert.ok(env.texts().includes("final reply"), "旧尾页晚到也不能把最终回复冲掉");
    assert.equal(env.hook.result.agentRunning, false);
  } finally {
    env.teardown();
  }
});

test("重连补读的状态读取采于结束之前：旧快照不能复活已结束的运行", async () => {
  const env = await setup({ sampleBeforeHold: true });
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = true;
    env.server.hold.add("state");
    const source = dropStream(env);
    source.emit({ type: "connected", sessionId: "A", isStreaming: true });
    for (let index = 0; index < 4; index += 1) await env.flush();
    const heldStates = () => env.server.held.filter((held) => held.kind === "state");
    assert.ok(heldStates().length >= 1, "重连状态读取挂起并采到运行中");

    env.server.busy = false;
    env.append(["e5", assistant("final reply")]);
    await env.emit({ type: "agent_end" });
    for (let index = 0; index < 4; index += 1) await env.flush();
    assert.equal(env.hook.result.agentRunning, false);
    assert.ok(env.texts().includes("final reply"));

    while (heldStates().length > 0) {
      await env.release("state");
      await env.flush();
    }
    for (let index = 0; index < 4; index += 1) await env.flush();
    assert.equal(env.hook.result.agentRunning, false, "旧状态快照不能让结束的运行复活");
    assert.ok(env.texts().includes("final reply"), "最终回复保持显示");
  } finally {
    env.teardown();
  }
});

// 5c83bea：运行结束使旧读取作废时，只有仍是当前会话、仍是最新读取且发送代号未变才允许递归重读。
test("运行结束前的整页读取晚到：不递归重读也不作废结束后的新读取", async () => {
  const env = await setup({ sampleBeforeHold: true });
  try {
    env.server.hold.add("full");
    const reopening = env.hook.result.refreshSession();
    await env.flush();
    assert.equal(env.server.held.filter((held) => held.kind === "full").length, 1, "整页读取挂起并采到结束前");
    env.server.hold.delete("full");

    await env.emit({ type: "agent_start" });
    env.server.busy = false;
    env.append(["e5", assistant("final reply")]);
    await env.emit({ type: "agent_end" });
    for (let index = 0; index < 8; index += 1) await env.flush();
    assert.ok(env.texts().includes("final reply"));
    const fullAfterSettle = env.server.reads.full;

    await env.release("full");
    await env.flush();
    assert.equal(await reopening, false, "过期读取没有提交");
    for (let index = 0; index < 4; index += 1) await env.flush();
    assert.equal(env.server.reads.full, fullAfterSettle, "旧读取不能再发起新的整页读取，把结束后的最新读取作废");
    assert.ok(env.texts().includes("final reply"));
    assert.equal(env.hook.result.agentRunning, false);
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});

test("同一轮重复的 agent_end 不会再次整页重读", async () => {
  const env = await setup();
  try {
    await env.emit({ type: "agent_start" });
    env.server.busy = false;
    env.append(["e5", assistant("final reply")]);
    await env.emit({ type: "agent_end" });
    for (let index = 0; index < 8; index += 1) await env.flush();
    assert.equal(env.hook.result.agentRunning, false);
    assert.ok(env.texts().includes("final reply"));
    const fullBefore = env.server.reads.full;

    await env.emit({ type: "agent_end" });
    for (let index = 0; index < 4; index += 1) await env.flush();
    assert.equal(env.server.reads.full, fullBefore, "同一轮已经结算并重读，不再重复读取");
  } finally {
    env.teardown();
  }
});

test("整页重读期间用户改了思考强度：迟到的旧快照不改回旧档", async () => {
  const env = await setup({ sampleBeforeHold: true });
  try {
    env.server.thinkingLevel = "low";
    env.server.hold.add("full");
    const reopening = env.hook.result.refreshSession();
    await env.flush();
    assert.equal(env.server.held.filter((held) => held.kind === "full").length, 1);

    await env.hook.result.modelActions.changeThinkingLevel("high");
    await env.flush();
    assert.equal(env.hook.result.modelState.thinkingLevel, "high");

    await env.release("full");
    await env.flush();
    await reopening;
    await env.flush();
    assert.equal(env.hook.result.modelState.thinkingLevel, "high", "旧快照里的旧档位不能覆盖用户刚选的档位");
  } finally {
    env.server.hold.clear();
    env.teardown();
  }
});
