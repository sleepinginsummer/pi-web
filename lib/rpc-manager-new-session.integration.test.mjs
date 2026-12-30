import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-new-session-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { appendSessionToolSelection } = await jiti.import("./session-tool-selection.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await sleep(10);
}

const header = (file) => JSON.parse(readFileSync(file, "utf8").split("\n")[0]);

/**
 * A persisted session whose extension commands can open a new session, the way the registry
 * starts one: the replacement is an AgentSessionWrapper of its own on the file pi-web wrote.
 */
async function startSession(t, extension, wrapperOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-new-session-cwd-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-web-new-session-dir-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-new-session" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const started = [];

  async function open(sessionManager, startOptions) {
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
      model: faux.getModel("faux-new-session"),
      ...(startOptions?.thinkingLevel ? { thinkingLevel: startOptions.thinkingLevel } : {}),
      sessionManager,
      settingsManager,
      resourceLoader,
    });
    const events = [];
    const wrapper = new AgentSessionWrapper(session, new Set(), "initial", {
      ...wrapperOptions,
      startNewSession: async (newSessionId, newSessionFile, newOptions) => {
        const next = await open(SessionManager.open(newSessionFile, dirname(newSessionFile)), newOptions);
        started.push({ newSessionId, newSessionFile, options: newOptions, wrapper: next.wrapper });
        return next.wrapper;
      },
    });
    t.after(() => wrapper.destroy());
    session.setSessionName("test");
    wrapper.start();
    wrapper.onEvent((event) => events.push(event));
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    return { session, wrapper, events };
  }

  const source = await open(SessionManager.create(cwd, sessionDir));
  return { faux, cwd, sessionDir, started, ...source };
}

test("an extension command's ctx.newSession() opens a session of its own and the page follows it (#2155)", async (t) => {
  const seen = { beforeSwitch: [], withSession: [], setupFile: null };
  const { faux, wrapper, session, events, started, sessionDir } = await startSession(t, (pi) => {
    pi.on("session_shutdown", (event) => { seen.shutdown = event; });
    pi.on("session_before_switch", (event) => { seen.beforeSwitch.push(event.reason); });
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => {
        const parentSession = ctx.sessionManager.getSessionFile();
        const result = await ctx.newSession({
          parentSession,
          setup: async (sessionManager) => {
            seen.setupFile = sessionManager.getSessionFile();
            sessionManager.appendCustomEntry("handoff-test", { from: parentSession });
          },
          withSession: async (replacementCtx) => {
            seen.announcedBeforeKickoff = events.some((event) => event.type === "session_replaced") && wrapper.isAlive();
            seen.withSession.push(replacementCtx.sessionManager.getSessionId());
            void replacementCtx.sendUserMessage("kickoff brief");
          },
        });
        seen.result = result;
      },
    });
  });

  // The source has a conversation, so it is on disk as the handoff's parent.
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const sourceFile = session.sessionFile;
  assert.ok(sourceFile && existsSync(sourceFile));

  faux.setResponses([fauxAssistantMessage([fauxText("kickoff answered")])]);
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);

  assert.deepEqual(seen.result, { cancelled: false });
  assert.deepEqual(seen.beforeSwitch, ["new"]);
  assert.equal(started.length, 1);
  const [{ newSessionId, newSessionFile, wrapper: next }] = started;
  assert.notEqual(newSessionId, wrapper.sessionId);
  assert.equal(dirname(newSessionFile), dirname(sourceFile));
  assert.equal(dirname(newSessionFile), sessionDir);
  assert.equal(header(newSessionFile).parentSession, sourceFile);
  assert.equal(seen.setupFile, newSessionFile);
  assert.equal(seen.announcedBeforeKickoff, true);
  assert.deepEqual(seen.withSession, [newSessionId]);
  assert.equal(next.sessionId, newSessionId);
  // The model the source ran on.
  assert.equal(started[0].options.initialModel?.modelId, "faux-new-session");

  const replaced = events.find((e) => e.type === "session_replaced");
  assert.deepEqual(replaced, { type: "session_replaced", sessionId: wrapper.sessionId, newSessionId });
  // A stream that opens later is told too.
  const late = [];
  if (wrapper.isAlive()) {
    wrapper.onEvent((event) => late.push(event))();
    assert.ok(late.some((e) => e.type === "session_replaced" && e.newSessionId === newSessionId));
  }

  // The kickoff ran in the new session, whose setup entry it kept; the source closed after the command.
  await waitFor(() => !wrapper.isAlive());
  assert.equal(wrapper.isAlive(), false);
  await waitFor(() => next.inner.sessionManager.getEntries().some((e) => e.type === "message" && e.message.role === "assistant"));
  const entries = next.inner.sessionManager.getEntries();
  assert.ok(entries.some((e) => e.type === "custom" && e.customType === "handoff-test"));
  assert.ok(entries.some((e) => e.type === "message" && e.message.role === "user"
    && JSON.stringify(e.message.content).includes("kickoff brief")));
  await waitFor(() => seen.shutdown !== undefined);
  assert.equal(seen.shutdown.reason, "new");
  assert.equal(seen.shutdown.targetSessionFile, newSessionFile);
  assert.ok(events.indexOf(replaced) < events.findIndex((event) => event.type === "session_shutdown"));
  assert.ok(next.isAlive());
  // The source session's file is kept, untouched by the new one.
  assert.ok(existsSync(sourceFile));
  assert.equal(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length, 2);
});

test("ctx.newSession() from a follow-up command queued at agent_settled, as pi-agent-handoff sends it", async (t) => {
  const state = { pending: true, result: undefined };
  const { faux, wrapper, events, started } = await startSession(t, (pi) => {
    pi.on("agent_settled", () => {
      if (!state.pending) return;
      state.pending = false;
      pi.sendUserMessage("/handoff-new", { deliverAs: "followUp", expandPromptTemplates: true });
    });
    pi.registerCommand("handoff-new", {
      handler: async (_args, ctx) => {
        state.result = await ctx.newSession({ parentSession: ctx.sessionManager.getSessionFile() });
      },
    });
  });
  // Only the source's first run settles while the handoff is pending.
  faux.setResponses([fauxAssistantMessage([fauxText("reply")])]);
  await wrapper.send({ type: "prompt", message: "work" });
  await waitFor(() => state.result !== undefined);
  assert.deepEqual(state.result, { cancelled: false });
  assert.equal(started.length, 1);
  assert.ok(events.some((e) => e.type === "session_replaced" && e.newSessionId === started[0].newSessionId));
  await waitFor(() => !wrapper.isAlive());
  assert.equal(wrapper.isAlive(), false);
});

test("session_before_switch may cancel ctx.newSession(), which then opens nothing", async (t) => {
  const seen = {};
  const { faux, wrapper, events, started, sessionDir } = await startSession(t, (pi) => {
    pi.on("session_before_switch", () => ({ cancel: true }));
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => { seen.result = await ctx.newSession(); },
    });
  });
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: true });
  assert.equal(started.length, 0);
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
  await sleep(100);
  assert.ok(wrapper.isAlive());
  assert.equal(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length, 1);
});

test("without a way to start sessions (a subagent, a side chat) ctx.newSession() stays cancelled", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-new-session-none-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-none" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const seen = {};
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => pi.registerCommand("nuova", { handler: async (_a, ctx) => { seen.result = await ctx.newSession(); } })],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel("faux-none"),
    sessionManager: SessionManager.inMemory(cwd), settingsManager, resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: true });
  await nextTurn();
  assert.ok(wrapper.isAlive());
});

test("ctx.newSession() without options still lands beside the source with parentSession set, on its thinking level", async (t) => {
  const seen = {};
  const { faux, wrapper, session, events, started } = await startSession(t, (pi) => {
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => { seen.result = await ctx.newSession(); },
    });
  });
  session.setThinkingLevel("high");
  appendSessionToolSelection(session.sessionManager, ["read", "grep"]);
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const sourceFile = session.sessionFile;
  await wrapper.send({ type: "prompt", message: "/nuova" });
  await waitFor(() => seen.result !== undefined);
  assert.deepEqual(seen.result, { cancelled: false });
  assert.equal(started.length, 1);
  assert.equal(header(started[0].newSessionFile).parentSession, sourceFile);
  assert.equal(dirname(started[0].newSessionFile), dirname(sourceFile));
  assert.equal(started[0].options.thinkingLevel, session.thinkingLevel);
  assert.deepEqual(started[0].options.toolNames, ["read", "grep"]);
  assert.equal(started[0].options.initialModelExplicit, false);
  assert.equal(started[0].options.thinkingLevelExplicit, false);
});

test("ctx.newSession() while the source still streams answers { cancelled: true } and writes nothing", async (t) => {
  const seen = {};
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { faux, wrapper, session, events, started, sessionDir } = await startSession(t, (pi) => {
    pi.registerCommand("nuova", {
      handler: async (_args, ctx) => { seen.result = await ctx.newSession(); },
    });
  });
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => events.some((e) => e.type === "agent_settled") && !wrapper.isRunning());
  const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length;
  faux.setResponses([async () => { await gate; return fauxAssistantMessage([fauxText("late")]); }]);
  void wrapper.send({ type: "prompt", message: "long run" });
  await waitFor(() => session.isStreaming);
  assert.ok(session.isStreaming);
  // pi runs an extension command at once, even while the agent streams.
  await wrapper.send({ type: "prompt", message: "/nuova", streamingBehavior: "steer" });
  await waitFor(() => seen.result !== undefined);
  release();
  assert.deepEqual(seen.result, { cancelled: true });
  assert.equal(started.length, 0);
  assert.equal(events.some((e) => e.type === "session_replaced"), false);
  assert.equal(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")).length, files);
  await waitFor(() => !wrapper.isRunning());
  assert.ok(wrapper.isAlive());
});

for (const flag of ["sideChat", "subagentSession"]) {
  test(`${flag} cannot replace or navigate through extension actions even with a starter`, async (t) => {
    const { wrapper, started } = await startSession(t, () => {}, { [flag]: true });
    const actions = wrapper.createExtensionCommandContextActions();
    assert.deepEqual(await actions.newSession(), { cancelled: true });
    assert.deepEqual(await actions.navigateTree("missing"), { cancelled: true });
    assert.equal(started.length, 0);
  });
}

test("navigateTree passes summary instructions and label to pi and persists the labelled summary", async (t) => {
  let preparation;
  const { session, wrapper } = await startSession(t, (pi) => {
    pi.on("session_before_tree", (event) => {
      preparation = event.preparation;
      return { summary: { summary: "test summary" } };
    });
  });
  const manager = session.sessionManager;
  const target = manager.appendCustomEntry("target", {});
  manager.appendCustomEntry("later", {});
  const options = { summarize: true, customInstructions: "keep names", replaceInstructions: true, label: "checkpoint" };
  assert.deepEqual(await wrapper.createExtensionCommandContextActions().navigateTree(target, options), { cancelled: false });
  assert.equal(preparation.targetId, target);
  assert.equal(preparation.userWantsSummary, true);
  assert.equal(preparation.customInstructions, options.customInstructions);
  assert.equal(preparation.replaceInstructions, true);
  assert.equal(preparation.label, options.label);
  const summary = manager.getEntries().find((entry) => entry.type === "branch_summary");
  assert.equal(summary.summary, "test summary");
  assert.equal(manager.getLabel(summary.id), options.label);
});

test("a switch reserves the source until the command returns, including after the event", async (t) => {
  const setup = Promise.withResolvers();
  const releaseSetup = Promise.withResolvers();
  const releaseCommand = Promise.withResolvers();
  const { wrapper, events, started } = await startSession(t, (pi) => {
    pi.registerCommand("handoff", { handler: async (_args, ctx) => {
      await ctx.newSession({ setup: async () => { setup.resolve(); await releaseSetup.promise; } });
      await releaseCommand.promise;
    } });
  });
  try {
    await wrapper.send({ type: "prompt", message: "/handoff" });
    await setup.promise;
    assert.deepEqual(await wrapper.createExtensionCommandContextActions().newSession(), { cancelled: true });
    await assert.rejects(wrapper.send({ type: "follow_up", message: "unsent" }), /being replaced/);
    assert.equal(events.some((event) => event.type === "session_replaced"), false);
    releaseSetup.resolve();
    await waitFor(() => events.some((event) => event.type === "session_replaced"));
    await sleep(100);
    assert.ok(wrapper.isAlive());
    assert.equal(started.length, 1);
    const late = [];
    wrapper.onEvent((event) => late.push(event))();
    assert.deepEqual(late, [{ type: "session_replaced", sessionId: wrapper.sessionId, newSessionId: started[0].newSessionId }]);
  } finally {
    releaseSetup.resolve();
    releaseCommand.resolve();
  }
  await waitFor(() => !wrapper.isAlive());
  assert.equal(wrapper.isAlive(), false);
});

test("a message queued during session_before_switch stays on the source", async (t) => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let result;
  const { wrapper, started, faux, session } = await startSession(t, (pi) => {
    pi.on("session_before_switch", async () => { entered.resolve(); await gate.promise; });
    pi.registerCommand("switch-test", { handler: async (_args, ctx) => { result = await ctx.newSession(); } });
  });
  faux.setResponses([fauxAssistantMessage([fauxText("received")])]);
  await wrapper.send({ type: "prompt", message: "/switch-test" });
  await entered.promise;
  try {
    assert.deepEqual(await wrapper.send({ type: "follow_up", message: "keep this" }), { queued: true });
  } finally {
    gate.resolve();
  }
  await waitFor(() => !wrapper.isRunning());
  assert.deepEqual(result, { cancelled: true });
  assert.equal(started.length, 0);
  assert.ok(session.sessionManager.getEntries().some((e) => e.type === "message" && e.message.role === "user"
    && JSON.stringify(e.message.content).includes("keep this")));
});

for (const action of ["newSession", "navigateTree"]) {
  test(`${action} checks for external writes after the before hook`, async (t) => {
    const { session, wrapper, started, events, faux } = await startSession(t, (pi) => {
      pi.on(action === "newSession" ? "session_before_switch" : "session_before_tree", () => {
        appendFileSync(session.sessionFile, JSON.stringify({ type: "custom", id: "external", parentId: null,
          timestamp: new Date().toISOString(), customType: "other", data: {} }) + "\n");
        return { summary: { summary: "must not persist" } };
      });
    });
    faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
    await wrapper.send({ type: "prompt", message: "hello" });
    await waitFor(() => !wrapper.isRunning());
    const manager = session.sessionManager;
    const leaf = manager.getLeafId();
    const actions = wrapper.createExtensionCommandContextActions();
    if (action === "newSession") assert.deepEqual(await actions.newSession(), { cancelled: true });
    else await assert.rejects(actions.navigateTree(manager.getEntries()[0].id, { summarize: true, label: "no" }),
      { name: "SessionFileConflictError" });
    assert.equal(manager.getLeafId(), leaf);
    assert.equal(started.length, 0);
    assert.equal(events.some((e) => e.type === "session_replaced"), false);
    assert.equal(JSON.parse(readFileSync(session.sessionFile, "utf8").trim().split("\n").at(-1)).id, "external");
  });
}
