import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-compaction-queue-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { PendingMessageStore } = await jiti.import("./pending-message-store.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const replies = (count) => Array.from({ length: count }, (_, i) => fauxAssistantMessage([fauxText(`reply ${i}`)]));

/**
 * A real AgentSession whose manual compaction holds in `session_before_compact`
 * until the test releases it, and whose `input` handler takes a while for the
 * text "slow", as an extension's async input handler can.
 */
async function compactingSession(t, { persist = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-compaction-queue-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const gate = { release: null };
  // 一条要等测试放行的扩展命令，形状同 `/review`：执行期间不启动任何回合。
  const commandGate = Promise.withResolvers();
  let commandRuns = 0;
  const extension = (pi) => {
    pi.registerCommand("slow", {
      description: "holds until released",
      handler: async () => {
        commandRuns += 1;
        await commandGate.promise;
      },
    });
    pi.on("session_before_compact", async (event) => {
      await new Promise((resolve) => { gate.release = resolve; });
      return {
        compaction: { summary: "summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 10 },
      };
    });
    pi.on("input", async (event) => {
      if (event.text === "slow") await new Promise((resolve) => setTimeout(resolve, 50));
      return { action: "continue" };
    });
  };
  const faux = fauxProvider({ models: [{ id: "faux-compaction-queue" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [extension],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-compaction-queue"),
    sessionManager: persist ? SessionManager.create(cwd, join(agentDir, "sessions")) : SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  faux.setResponses(replies(2));
  await session.prompt("one");
  await session.prompt("two");
  const compaction = wrapper.send({ type: "compact" }).catch((error) => error);
  while (!gate.release) await tick();
  const sentAfterCompaction = () => session.messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : message.content[0]?.text))
    .filter((text) => text !== "one" && text !== "two");
  const settle = async () => {
    for (let i = 0; i < 200 && (wrapper.isRunning() || !session.isIdle); i += 1) await tick();
  };
  return { session, wrapper, faux, gate, events, compaction, sentAfterCompaction, settle, commandRuns: () => commandRuns, releaseCommand: commandGate.resolve };
}

test("prompts parked during a manual compaction go out in order, a slow input handler or not", async (t) => {
  const { session, wrapper, faux, gate, events, compaction, sentAfterCompaction, settle } = await compactingSession(t, { persist: true });
  const readQueue = () => new PendingMessageStore(session.sessionId, session.sessionFile).read();

  assert.deepEqual(await wrapper.send({ type: "prompt", message: "slow" }), { queued: true });
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "fast", streamingBehavior: "steer" }), { queued: true });
  // Rows in arrival order: a plain parked prompt is a steer, as the TUI parks Enter.
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [{ text: "slow", images: [] }, { text: "fast", images: [] }], followUp: [] });
  assert.deepEqual(readQueue(), (await wrapper.send({ type: "get_state" })).queuedMessages);
  assert.equal(wrapper.isRunning(), true);
  let duringStart;
  wrapper.onEvent((event) => {
    if (event.type === "agent_start") duringStart ??= readQueue();
  });

  faux.setResponses(replies(4));
  gate.release();
  await compaction;
  await settle();

  // Each delivery goes through the admission chain: "fast" never overtakes "slow".
  assert.deepEqual(sentAfterCompaction(), ["slow", "fast"]);
  assert.deepEqual(duringStart?.steering.map(({ text }) => text), ["slow", "fast"], "暂存消息启动时尚未落盘");
  assert.equal(readQueue(), undefined, "实际送达后不遗留快照");
  assert.deepEqual(events.filter((event) => event.type === "prompt_error"), []);
  assert.ok(events.some((event) => event.type === "prompt_done"));
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
});

test("Stop during a manual compaction returns the parked prompts instead of sending them", async (t) => {
  const { wrapper, faux, gate, events, compaction, sentAfterCompaction, settle } = await compactingSession(t);

  await wrapper.send({ type: "prompt", message: "parked" });
  faux.setResponses(replies(2));
  const stopped = wrapper.send({ type: "abort" });
  await tick();
  gate.release();
  assert.deepEqual(await stopped, { steering: [{ text: "parked", images: [] }], followUp: [] });
  assert.match(String((await compaction)?.message), /cancelled/i);
  await settle();

  assert.deepEqual(sentAfterCompaction(), []);
  assert.equal(wrapper.isRunning(), false);
  assert.ok(events.some((event) => event.type === "prompt_done" && event.aborted === true));
});

test("Recall during the flush takes back a parked prompt still waiting for its turn", async (t) => {
  const { wrapper, faux, gate, compaction, sentAfterCompaction, settle } = await compactingSession(t);

  await wrapper.send({ type: "prompt", message: "slow" });
  await wrapper.send({ type: "prompt", message: "fast", streamingBehavior: "steer" });
  faux.setResponses(replies(4));
  gate.release();
  await compaction;
  await tick();
  // "slow" is in its input handler; "fast" waits behind it and is still a queue row.
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [{ text: "fast", images: [] }], followUp: [] });
  assert.deepEqual(await wrapper.send({ type: "clear_queue" }), { steering: [{ text: "fast", images: [] }], followUp: [] });
  await settle();

  assert.deepEqual(sentAfterCompaction(), ["slow"]);
  assert.equal(wrapper.isRunning(), false);
});

test("a refusal that lands after the compaction ended is sent, not left parked", async (t) => {
  // The SDK refuses during compaction, but the wrapper's rejection handler runs a
  // microtask later: compaction_end may have flushed already. Try every interleaving.
  for (let hops = 0; hops < 40; hops += 1) {
    const { wrapper, faux, gate, compaction, sentAfterCompaction, settle } = await compactingSession(t);
    faux.setResponses(replies(2));
    const ack = wrapper.send({ type: "prompt", message: "racer" });
    for (let i = 0; i < hops; i += 1) await Promise.resolve();
    gate.release();
    await ack;
    await compaction;
    await settle();
    assert.deepEqual(sentAfterCompaction(), ["racer"], `after ${hops} hops`);
    assert.equal(wrapper.isRunning(), false, `after ${hops} hops`);
    wrapper.destroy();
  }
});

test("Stop returns pi's own queued follow-up instead of leaving it stuck", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-stop-queue-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-stop-queue" }], tokensPerSecond: 20 });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-stop-queue"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  faux.setResponses([fauxAssistantMessage([fauxText("long reply ".repeat(200))]), fauxAssistantMessage([fauxText("must not run")])]);
  await wrapper.send({ type: "prompt", message: "first" });
  for (let i = 0; i < 200 && !session.isStreaming; i += 1) await tick();
  assert.equal(session.isStreaming, true);
  await wrapper.send({ type: "prompt", message: "next", streamingBehavior: "followUp" });
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages.followUp, [{ text: "next", images: [] }]);

  assert.deepEqual(await wrapper.send({ type: "abort" }), { steering: [], followUp: [{ text: "next", images: [] }] });

  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
  assert.ok(events.some((event) => event.type === "queue_update" && event.followUp?.length === 0));
  await tick();
  const sent = session.messages.filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : message.content[0]?.text));
  assert.deepEqual(sent, ["first"]);
});

// 用全新 SDK 会话重开原文件。只复用模型和加载配置，不沿用旧实例的内存队列。
function createReopener(t, file, options) {
  return async () => {
    const { session } = await createAgentSession({ ...options, sessionManager: SessionManager.open(file) });
    const reopened = new AgentSessionWrapper(session);
    t.after(() => reopened.destroy());
    reopened.start();
    return reopened;
  };
}
/** A real session whose extension holds session_start until released, as a slow index does. */
async function slowBindingSession(t, { mcpHost, configure } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-first-prompt-cwd-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-web-first-prompt-sessions-"));
  t.after(() => Promise.all([rm(cwd, { recursive: true, force: true }), rm(sessionDir, { recursive: true, force: true })]));
  const gate = { release: null };
  const extension = (pi) => {
    pi.on("session_start", () => new Promise((resolve) => { gate.release = resolve; }));
    configure?.(pi);
  };
  const faux = fauxProvider({ models: [{ id: "faux-first-prompt" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [extension],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-first-prompt"),
    sessionManager: SessionManager.create(cwd, sessionDir),
    settingsManager,
    resourceLoader,
  });
  const wrapper = mcpHost
    ? new AgentSessionWrapper(session, new Set(), "initial", { mcpHost })
    : new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  while (!gate.release) await tick();
  const userTexts = () => session.messages.filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : message.content[0]?.text));
  const reopen = createReopener(t, session.sessionFile, {
    cwd, agentDir, modelRuntime, model: faux.getModel("faux-first-prompt"), settingsManager, resourceLoader,
  });
  return { session, wrapper, faux, gate, userTexts, reopen };
}

test("the server holds a new session's first prompt until a slow binding ends", async (t) => {
  const { session, wrapper, faux, gate, userTexts, reopen } = await slowBindingSession(t);
  faux.setResponses(replies(1));
  let prepared = 0;
  const prepare = async () => { prepared += 1; };

  wrapper.submitFirstPrompt({ message: "hello", prepare });
  // Answered at once: the file exists, so the session is listed while extensions still bind.
  assert.equal(existsSync(session.sessionFile), true);
  assert.equal(wrapper.startingFirstPrompt, "hello");
  assert.equal(wrapper.isRunning(), true);
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [{ text: "hello", images: [] }], followUp: [] });

  // A retry after a lost response sends nothing twice.
  wrapper.submitFirstPrompt({ message: "hello", prepare });
  assert.throws(() => wrapper.submitFirstPrompt({ message: "another draft", prepare }), /already accepted a different first message/);
  assert.throws(() => wrapper.submitFirstPrompt({ message: "hello", images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }], prepare }), /already accepted a different first message/);
  await tick();
  assert.equal(prepared, 0);
  assert.deepEqual(userTexts(), []);

  gate.release();
  for (let i = 0; i < 200 && (wrapper.isRunning() || !session.isIdle); i += 1) await tick();

  assert.equal(prepared, 1);
  assert.deepEqual(userTexts(), ["hello"]);
  assert.equal(wrapper.startingFirstPrompt, null);
  assert.equal(wrapper.diskFreshness(), "current");
  assert.match(readFileSync(session.sessionFile, "utf8"), /hello/);
  wrapper.destroy();
  const reopened = await reopen();
  assert.deepEqual((await reopened.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
  reopened.submitFirstPrompt({ message: "hello", prepare });
  assert.equal(reopened.startingFirstPrompt, null, "跨重启重试只确认原首发，不再排队");
  assert.equal(reopened.isRunning(), false);
  assert.throws(() => reopened.submitFirstPrompt({ message: "another draft", prepare }), /already accepted a different first message/);
  assert.equal(prepared, 1);
});

test("首发被扩展改写后重开，按原文和图片确认重试，不按历史正文确认", async (t) => {
  const { wrapper, faux, gate, session, reopen, userTexts } = await slowBindingSession(t, {
    configure: (pi) => pi.on("input", () => ({ action: "transform", text: "改写后", images: [] })),
  });
  const image = { type: "image", mimeType: "image/png", data: Buffer.from("picture").toString("base64") };
  const input = { message: "改写前", images: [image], prepare: async () => {} };
  faux.setResponses(replies(1));
  wrapper.submitFirstPrompt(input);
  gate.release();
  for (let i = 0; i < 200 && (wrapper.isRunning() || !session.isIdle); i++) await tick();
  assert.deepEqual(userTexts(), ["改写后"]);
  assert.ok(!readFileSync(session.sessionFile, "utf8").includes(input.message));
  wrapper.destroy();
  const reopened = await reopen();
  reopened.submitFirstPrompt(input);
  assert.equal(reopened.isRunning(), false);
  assert.throws(() => reopened.submitFirstPrompt({ ...input, images: [] }), /already accepted a different first message/);
  assert.throws(() => reopened.submitFirstPrompt({ ...input, message: "改写后" }), /already accepted a different first message/);
});

test("已有用户历史但没有首发记录时，不能用首发接口再执行一次", async (t) => {
  const { wrapper, faux, gate, session, reopen } = await slowBindingSession(t);
  gate.release();
  await wrapper.waitUntilReady();
  faux.setResponses(replies(1));
  await session.prompt("已有消息");
  wrapper.destroy();
  const reopened = await reopen();
  assert.throws(() => reopened.submitFirstPrompt({ message: "已有消息", prepare: async () => {} }), /already/);
  assert.equal(reopened.isRunning(), false);
});
for (const stage of ["agent_start", "message_start", "message_end"]) {
  test(`首发在 ${stage} 扩展等待期间重启，历史尚未写入时仍能移回`, async (t) => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { session, wrapper, faux, gate, reopen } = await slowBindingSession(t, {
      configure: (pi) => pi.on(stage, async (event) => {
        if (stage !== "agent_start" && event.message.role !== "user") return;
        entered.resolve();
        await resume.promise;
      }),
    });
    faux.setResponses(replies(1));
    const message = "扩展延迟期间的首发";
    wrapper.submitFirstPrompt({ message, prepare: async () => {} });
    gate.release();
    try {
      await entered.promise;
      await tick();
      assert.ok(!readFileSync(session.sessionFile, "utf8").includes(message));
      wrapper.destroy();
      const recovered = await reopen();
      assert.deepEqual(await recovered.send({ type: "clear_queue" }), {
        steering: [{ text: message, images: [] }], followUp: [],
      });
    } finally {
      resume.resolve();
    }
  });
}

test("同文引导批量出队，逐条落盘后才清理；移回后续消息不清掉正在写入的引导", async (t) => {
  const blocks = Array.from({ length: 3 }, () => ({
    entered: Promise.withResolvers(), resume: Promise.withResolvers(),
  }));
  let count = 0;
  const { session, wrapper, faux, gate } = await slowBindingSession(t, {
    configure: (pi) => pi.on("message_start", async (event) => {
      if (event.message.role !== "user") return;
      const block = blocks[count++];
      block.entered.resolve();
      await block.resume.promise;
    }),
  });
  const readQueue = () => new PendingMessageStore(session.sessionId, session.sessionFile).read();
  faux.setResponses(replies(3));
  session.agent.steeringMode = "all";
  const row = { text: "相同的引导", images: [] };
  wrapper.submitFirstPrompt({ message: "开始", prepare: async () => {} });
  gate.release();
  try {
    await blocks[0].entered.promise;
    await wrapper.send({ type: "steer", message: row.text });
    await wrapper.send({ type: "steer", message: row.text });
    await wrapper.send({ type: "follow_up", message: "稍后" });
    blocks[0].resume.resolve();
    await blocks[1].entered.promise;
    assert.deepEqual(readQueue()?.steering, [row, row]);
    assert.deepEqual(await wrapper.send({ type: "clear_queue" }), {
      steering: [], followUp: [{ text: "稍后", images: [] }],
    });
    assert.deepEqual(readQueue(), { steering: [row, row], followUp: [] });
    blocks[1].resume.resolve();
    await blocks[2].entered.promise;
    assert.deepEqual(readQueue(), { steering: [row], followUp: [] });
    blocks[2].resume.resolve();
    for (let i = 0; i < 200 && !session.isIdle; i++) await tick();
    assert.equal(readQueue(), undefined);
  } finally {
    for (const block of blocks) block.resume.resolve();
  }
});
test("首发已受理但还在等待扩展时重启，正文和图片只供移回，移回后不再出现", async (t) => {
  const { wrapper, gate, reopen } = await slowBindingSession(t);
  const image = { data: "aW1hZ2U=", mimeType: "image/png" };
  const input = { message: "重启前的首条", images: [{ type: "image", ...image }], prepare: async () => {} };
  wrapper.submitFirstPrompt(input);
  wrapper.destroy();
  gate.release();
  const reopened = await reopen();
  const expected = { steering: [{ text: input.message, images: [image] }], followUp: [] };
  assert.deepEqual((await reopened.send({ type: "get_state" })).queuedMessages, expected);
  assert.equal(reopened.isRunning(), false);
  assert.equal(reopened.hasRecallOnlyParkedPrompts(), true);
  reopened.submitFirstPrompt(input);
  assert.equal(reopened.isRunning(), false, "迟到的首发重试不会重新派发");
  const notices = [];
  const unsubscribe = reopened.onEvent((event) => notices.push(event));
  unsubscribe();
  assert.ok(notices.some((event) => event.method === "notify" && event.message.includes("移回")));
  assert.deepEqual(await reopened.send({ type: "clear_queue" }), expected);
  reopened.onEvent((event) => assert.notEqual(event.method, "notify", "移回后不再提示"));
  reopened.destroy();
  const again = await reopen();
  assert.deepEqual((await again.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
});

test("首发回执写入失败时回滚快照且不派发，同一条可重试", async (t) => {
  const { wrapper, session, gate } = await slowBindingSession(t);
  const input = { message: "保存回执失败", prepare: async () => {} };
  const append = t.mock.method(session.sessionManager, "appendCustomEntry", () => { throw new Error("写入失败"); });
  assert.throws(() => wrapper.submitFirstPrompt(input), /写入失败/);
  assert.equal(wrapper.isRunning(), false);
  assert.equal(new PendingMessageStore(session.sessionId, session.sessionFile).read(), undefined);
  append.mock.restore();
  wrapper.submitFirstPrompt(input);
  assert.equal(wrapper.startingFirstPrompt, input.message);
  await wrapper.send({ type: "clear_queue" });
  gate.release();
});
test("首发快照写入失败时不确认、不排队，修复存储后同一条可以重试", async (t) => {
  const { wrapper, gate } = await slowBindingSession(t);
  const store = wrapper.pendingMessageStore;
  const save = t.mock.method(store, "save", () => { throw new Error("磁盘已满"); });
  const input = { message: "写入失败", prepare: async () => {} };
  assert.throws(() => wrapper.submitFirstPrompt(input), /磁盘已满/);
  assert.equal(wrapper.startingFirstPrompt, null);
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
  save.mock.restore();
  wrapper.submitFirstPrompt(input);
  assert.equal(wrapper.startingFirstPrompt, input.message);
  await wrapper.send({ type: "clear_queue" });
  gate.release();
});
test("首发出队等待 MCP 时重启，已确认接收的消息仍可移回", async (t) => {
  const ready = Promise.withResolvers();
  const wait = Promise.withResolvers();
  const { wrapper, gate, reopen } = await slowBindingSession(t, {
    mcpHost: { prepareForPrompt() { ready.resolve(); return wait.promise; }, dispose() {} },
  });
  wrapper.submitFirstPrompt({ message: "等 MCP", prepare: async () => {} });
  gate.release();
  await ready.promise;
  wrapper.destroy();
  const reopened = await reopen();
  assert.deepEqual(await reopened.send({ type: "clear_queue" }), { steering: [{ text: "等 MCP", images: [] }], followUp: [] });
});

test("Stop while the first prompt waits returns it unsent", async (t) => {
  const { session, wrapper, faux, gate, userTexts, reopen } = await slowBindingSession(t);
  faux.setResponses(replies(1));
  wrapper.submitFirstPrompt({ message: "hello", prepare: async () => {} });

  const stopped = wrapper.send({ type: "abort" });
  await tick();
  gate.release();
  assert.deepEqual(await stopped, { steering: [{ text: "hello", images: [] }], followUp: [] });
  for (let i = 0; i < 50 && !session.isIdle; i += 1) await tick();
  await tick();

  assert.deepEqual(userTexts(), []);
  assert.equal(wrapper.startingFirstPrompt, null);
  assert.equal(wrapper.isRunning(), false);
  wrapper.destroy();
  const reopened = await reopen();
  assert.deepEqual((await reopened.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
});

test("a first prompt Stop refused while it waited for the lock stays recall-only", async (t) => {
  const { session, wrapper, faux, gate, userTexts } = await slowBindingSession(t);
  faux.setResponses(replies(1));
  wrapper.submitFirstPrompt({ message: "hello", prepare: async () => {} });

  // 生产里卡住它的是前面一条提交的提交锁；这里由测试直接占住。占住之后它已经出队派发，
  // 既不在暂存队列里，Stop 也就取不回它。
  const releaseHold = await wrapper.acquirePromptAdmission();
  gate.release();
  for (let i = 0; i < 200 && wrapper.startingFirstPrompt !== null; i += 1) await tick();
  assert.equal(wrapper.startingFirstPrompt, null, "it left the queue to dispatch");

  const queuedTexts = () => {
    const queued = wrapper.mergedQueuedMessages();
    return [...queued.steering, ...queued.followUp].map((entry) => entry.text);
  };
  assert.equal(await wrapper.send({ type: "abort" }), null);
  releaseHold();
  // 首条消息没有 `streamingBehavior`，排在 steering 那一行：轮询和断言用同一个查询。
  for (let i = 0; i < 200 && queuedTexts().length === 0; i += 1) await tick();

  // 代次检查拒绝了它：留作只等「移回」的行，不能是被自动派发的那一种。
  assert.deepEqual(queuedTexts(), ["hello"]);
  assert.equal(userTexts().includes("hello"), false, "Stop refused it, nothing was written");
  assert.equal(wrapper.isRunning(), false, "a recall-only row is not running work");

  // 下一轮结束时的 flush 不该替用户把它发出去。
  faux.setResponses([fauxAssistantMessage([fauxText("after reply")])]);
  await wrapper.send({ type: "prompt", message: "after" });
  for (let i = 0; i < 900 && (session.isStreaming || !session.isIdle); i += 1) await tick();
  assert.equal(userTexts().includes("hello"), false, "the next settle must not send it");
  await wrapper.send({ type: "clear_queue" });
});

test("a first prompt stopped while MCP servers connect stays recall-only", async (t) => {
  let blocking = true;
  const started = Promise.withResolvers();
  // 生产里的等待只由 Stop 通过 AbortSignal 结束。
  const mcpHost = {
    prepareForPrompt: (signal) => {
      if (!blocking) return Promise.resolve();
      started.resolve();
      return new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    dispose: () => {},
  };
  const { session, wrapper, faux, gate, userTexts } = await slowBindingSession(t, { mcpHost });
  faux.setResponses(replies(1));
  wrapper.submitFirstPrompt({ message: "hello", prepare: async () => {} });

  gate.release();
  await started.promise;

  const queuedTexts = () => {
    const queued = wrapper.mergedQueuedMessages();
    return [...queued.steering, ...queued.followUp].map((entry) => entry.text);
  };
  // 之后的消息不再等 MCP，用来验证「下一轮结束时的 flush」不会发出它。
  blocking = false;
  assert.equal(await wrapper.send({ type: "abort" }), null);
  for (let i = 0; i < 200 && queuedTexts().length === 0; i += 1) await tick();

  assert.deepEqual(queuedTexts(), ["hello"]);
  assert.equal(userTexts().includes("hello"), false, "the wait was stopped, nothing was written");
  assert.equal(wrapper.isRunning(), false, "a recall-only row is not running work");

  await wrapper.send({ type: "prompt", message: "after" });
  for (let i = 0; i < 900 && (session.isStreaming || !session.isIdle); i += 1) await tick();
  assert.equal(userTexts().includes("hello"), false, "the next settle must not send it");
  await wrapper.send({ type: "clear_queue" });
});

async function streamingSession(t, modelId, { persist = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-stop-wake-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: modelId }], tokensPerSecond: 20 });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel(modelId),
    sessionManager: persist ? SessionManager.create(cwd, join(agentDir, "sessions")) : SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  faux.setResponses([fauxAssistantMessage([fauxText("long reply ".repeat(200))]), fauxAssistantMessage([fauxText("must not run")])]);
  let replying = false;
  wrapper.onEvent((event) => { if (event.type === "message_update") replying = true; });
  await wrapper.send({ type: "prompt", message: "first" });
  // Past the loop's opening steering poll: the reply is streaming.
  for (let i = 0; i < 200 && !replying; i += 1) await tick();
  assert.equal(session.isStreaming, true);
  const reopen = createReopener(t, session.sessionFile, {
    cwd, agentDir, modelRuntime, model: faux.getModel(modelId), settingsManager, resourceLoader,
  });
  return { session, wrapper, reopen };
}

function keptWakes(session) {
  return session.sessionManager.getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "pi-web:background-command");
}

test("引导、后续和纯图片消息跨重启保留，移回清除磁盘快照", async (t) => {
  const { session, wrapper, reopen } = await streamingSession(t, "faux-persist-queue", { persist: true });
  const readQueue = () => new PendingMessageStore(session.sessionId, session.sessionFile).read();
  const image = { mimeType: "image/png", data: "aW1hZ2U=" };
  await wrapper.send({ type: "follow_up", message: "下一步" });
  await wrapper.send({ type: "steer", message: "", images: [{ ...image, type: "image" }] });
  const expected = { steering: [{ text: "", images: [image] }], followUp: [{ text: "下一步", images: [] }] };
  assert.deepEqual(readQueue(), expected);
  assert.equal(new PendingMessageStore(session.sessionId, session.sessionFile + ".copy").read(), undefined);
  await wrapper.shutdown();
  const recovered = await reopen();
  assert.equal(recovered.isRunning(), false);
  assert.deepEqual((await recovered.send({ type: "get_state" })).queuedMessages, expected);
  assert.deepEqual(await recovered.send({ type: "clear_queue" }), expected);
  assert.equal(readQueue(), undefined);
});

test("Stop keeps a queued wake message in the session without starting a turn", async (t) => {
  const { session, wrapper } = await streamingSession(t, "faux-stop-wake");
  void session.sendCustomMessage(
    { customType: "pi-web:background-command", content: "build exited with code 2", display: true, details: { commandId: "abc" } },
    { deliverAs: "followUp", triggerTurn: true },
  );
  await tick();
  assert.equal(keptWakes(session).length, 0);

  assert.equal(await wrapper.send({ type: "abort" }), null);
  await tick();

  const kept = keptWakes(session);
  assert.equal(kept.length, 1);
  assert.match(kept[0].content, /build exited with code 2[\s\S]*pressed Stop/);
  assert.deepEqual(kept[0].details, { commandId: "abc", keptAfter: "stop" });
  assert.equal(session.isStreaming, false);
  assert.ok(!session.messages.some((message) => message.role === "assistant"
    && JSON.stringify(message.content).includes("must not run")));
});

test("Clearing the queue keeps a wake message, appended once the turn ends", async (t) => {
  const { session, wrapper } = await streamingSession(t, "faux-clear-wake");
  void session.sendCustomMessage(
    { customType: "pi-web:scheduled-task", content: "check CI", display: true },
    { deliverAs: "steer", triggerTurn: true },
  );
  await tick();
  assert.deepEqual(await wrapper.send({ type: "clear_queue" }), { steering: [], followUp: [] });
  await wrapper.send({ type: "abort" });
  await tick();
  const kept = session.sessionManager.getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "pi-web:scheduled-task");
  assert.equal(kept.length, 1);
  assert.match(kept[0].content, /check CI[\s\S]*cleared the queue/);
});

test("a compaction end does not flush a message past a command that is still running", async (t) => {
  const { wrapper, faux, gate, compaction, sentAfterCompaction, settle, commandRuns, releaseCommand } = await compactingSession(t);

  // /review 在跑，消息排在它后面。
  const command = wrapper.send({ type: "prompt", message: "/slow" });
  for (let i = 0; i < 200 && commandRuns() === 0; i += 1) await tick();
  assert.equal(commandRuns(), 1);
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "held" }), { queued: true });

  // compaction_end 直接 flushParkedPrompts()，不能借它绕过还在跑的命令。
  faux.setResponses(replies(3));
  gate.release();
  await compaction;
  for (let i = 0; i < 30; i += 1) await tick();
  assert.deepEqual(sentAfterCompaction(), [], "the command still runs; nothing goes out");
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [{ text: "held", images: [] }], followUp: [] });

  releaseCommand();
  await command;
  for (let i = 0; i < 300 && sentAfterCompaction().length === 0; i += 1) await tick();
  assert.deepEqual(sentAfterCompaction(), ["held"], "it goes once the command returns");
  await settle();
  assert.equal(wrapper.isRunning(), false);
});
