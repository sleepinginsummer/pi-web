import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-stop-queue-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { deleteOrArchiveSession } = await jiti.import("./session-delete.ts");
test.after(() => rm(agentDir, { recursive: true, force: true }));
const tick = () => new Promise((r) => setTimeout(r, 10));

async function setup(t, steeringMode, waitForDialog, userBash) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-stop-queue-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const gate = { started: false };
  const extension = (pi) => {
    if (userBash) pi.on("user_bash", userBash);
    pi.registerTool({
      name: "wait", label: "wait", description: "waits", parameters: { type: "object", properties: {} },
      async execute(_id, _p, signal, _update, ctx) {
        gate.started = true;
        if (waitForDialog) await waitForDialog(ctx);
        else await new Promise((resolve) => { signal?.addEventListener("abort", resolve, { once: true }); });
        return { content: [{ type: "text", text: "stopped" }], details: undefined };
      },
    });
  };
  const faux = fauxProvider({ models: [{ id: "faux-stop-queue" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory(steeringMode ? { steeringMode } : {});
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories: [extension], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const sessionManager = waitForDialog || userBash ? SessionManager.create(cwd) : SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel("faux-stop-queue"), sessionManager, settingsManager, resourceLoader });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const userTexts = () => session.messages.filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : m.content[0]?.text));
  const settle = async () => { for (let i = 0; i < 300 && (wrapper.isRunning() || !session.isIdle); i += 1) await tick(); };
  return { session, wrapper, faux, gate, userTexts, settle };
}

// Stop lands while a tool runs, with two steers and a follow-up queued. pi's TUI
// clears the queues before it aborts and puts the texts in the editor; left queued,
// the stopped run still sent a steer at its turn boundary (all of them in "all" mode)
// and the rest went out with the next prompt.
for (const mode of ["one-at-a-time", "all"]) {
  test(`Stop returns every queued message and sends none of them (steeringMode ${mode})`, async (t) => {
    const { wrapper, faux, gate, userTexts, settle } = await setup(t, mode);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("reply")]),
    ]);
    await wrapper.send({ type: "prompt", message: "start" });
    while (!gate.started) await tick();
    await wrapper.send({ type: "prompt", message: "s1", streamingBehavior: "steer" });
    await wrapper.send({ type: "prompt", message: "s2", streamingBehavior: "steer" });
    await wrapper.send({ type: "prompt", message: "f1", streamingBehavior: "followUp" });

    assert.deepEqual(await wrapper.send({ type: "abort" }), { steering: [{ text: "s1", images: [] }, { text: "s2", images: [] }], followUp: [{ text: "f1", images: [] }] });
    await settle();
    assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages, { steering: [], followUp: [] });
    assert.deepEqual(userTexts(), ["start"]);

    await wrapper.send({ type: "prompt", message: "next" });
    await settle();
    assert.deepEqual(userTexts(), ["start", "next"]);
  });
}

test("Stop with nothing queued returns null", async (t) => {
  const { wrapper, faux, gate, settle } = await setup(t);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  await wrapper.send({ type: "prompt", message: "start" });
  while (!gate.started) await tick();
  assert.equal(await wrapper.send({ type: "abort" }), null);
  await settle();
});

async function openBashSession(t, userBash) {
  const { session, wrapper } = await setup(t, undefined, undefined, userBash);
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[session.sessionId, wrapper]]);
  t.after(() => { globalThis.__piSessions = previous; });
  session.sessionManager.appendSessionInfo("命令测试");
  session.sessionManager.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
  wrapper.persistPendingSession();
  assert.ok(existsSync(session.sessionFile));
  return { session, wrapper };
}

test("删除会话会中止正在运行的 ! 命令，等命令完成写入后再删除文件", { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const { session, wrapper } = await openBashSession(t, () => ({
    operations: {
      async exec(_command, _cwd, { signal }) {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await finish.promise;
        return { exitCode: 0 };
      },
    },
  }));
  const shell = wrapper.send({ type: "bash", command: "echo test" });
  await started.promise;
  const { sessionId, sessionFile } = session;
  const deletion = deleteOrArchiveSession(sessionId, "permanent");
  try {
    // 等收到中止，或让未发送中止的旧实现先返回错误。
    await Promise.race([deletion, aborted.promise]);
    assert.ok(existsSync(sessionFile));
    assert.ok(wrapper.isAlive());
  } finally {
    finish.resolve();
    await shell;
  }
  assert.equal((await shell).cancelled, true);
  assert.equal((await deletion).found, true);
  assert.equal(existsSync(sessionFile), false);
});

test("归档在 user_bash 钩子里超时仍保留文件，钩子返回后不能再启动命令", { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let ran = false;
  const { session, wrapper } = await openBashSession(t, async () => {
    started.resolve();
    await finish.promise;
    return { operations: { async exec() { ran = true; return { exitCode: 0 }; } } };
  });
  const shell = wrapper.send({ type: "bash", command: "echo test" });
  await started.promise;
  const previous = process.env.PI_WEB_SHUTDOWN_DEADLINE_MS;
  process.env.PI_WEB_SHUTDOWN_DEADLINE_MS = "35";
  try {
    await assert.rejects(deleteOrArchiveSession(session.sessionId), /停止会话超时/);
  } finally {
    if (previous === undefined) delete process.env.PI_WEB_SHUTDOWN_DEADLINE_MS;
    else process.env.PI_WEB_SHUTDOWN_DEADLINE_MS = previous;
    finish.resolve();
    await shell;
  }
  assert.equal(ran, false);
  assert.equal((await shell).cancelled, true);
  assert.ok(existsSync(session.sessionFile));
  assert.ok(wrapper.isAlive());
});

async function openDialogSession(t, cleanup) {
  const env = await setup(t, undefined, async (ctx) => {
    try {
      await ctx.ui.confirm("等待确认", "归档时应先取消这个弹窗");
    } finally {
      await cleanup;
    }
  });
  const { wrapper, session, faux } = env;
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[session.sessionId, wrapper]]);
  t.after(() => { globalThis.__piSessions = previous; });
  // 关闭自动标题生成，避免结束回合后在测试目录启动额外服务。
  session.sessionManager.appendSessionInfo("弹窗测试");
  const opened = Promise.withResolvers();
  wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "confirm") opened.resolve();
  });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
  await wrapper.send({ type: "prompt", message: "start" });
  await opened.promise;
  assert.ok(wrapper.isAwaitingInput());
  return env;
}

test("删除等待工具弹窗的会话能取消弹窗并正常关闭", { timeout: 5000 }, async (t) => {
  const { wrapper, session } = await openDialogSession(t);
  const { sessionId, sessionFile } = session;
  assert.ok(existsSync(sessionFile));
  const result = await deleteOrArchiveSession(sessionId, "permanent");
  assert.deepEqual(result.deletedSessionIds, [sessionId]);
  assert.equal(wrapper.isAlive(), false);
  assert.equal(existsSync(sessionFile), false);
});

test("归档等停止超时，工具收尾后文件仍在，排队的文字和图片只等移回", { timeout: 5000 }, async (t) => {
  const cleanup = Promise.withResolvers();
  const { wrapper, session, settle, userTexts } = await openDialogSession(t, cleanup.promise);
  const image = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", mimeType: "image/png" };
  await wrapper.send({ type: "steer", message: "引导", images: [{ type: "image", ...image }] });
  await wrapper.send({ type: "follow_up", message: "后续" });
  const previous = process.env.PI_WEB_SHUTDOWN_DEADLINE_MS;
  process.env.PI_WEB_SHUTDOWN_DEADLINE_MS = "35";
  try {
    await assert.rejects(deleteOrArchiveSession(session.sessionId), /停止会话超时/);
  } finally {
    cleanup.resolve();
    if (previous === undefined) delete process.env.PI_WEB_SHUTDOWN_DEADLINE_MS;
    else process.env.PI_WEB_SHUTDOWN_DEADLINE_MS = previous;
    await settle();
  }
  assert.ok(existsSync(session.sessionFile));
  assert.ok(wrapper.isAlive());
  assert.equal(wrapper.isRunning(), false);
  assert.deepEqual(userTexts(), ["start"]);
  assert.deepEqual(await wrapper.send({ type: "clear_queue" }), {
    steering: [{ text: "引导", images: [image] }],
    followUp: [{ text: "后续", images: [] }],
  });
});

for (const failure of ["移动文件失败", "提交后回滚", "提交前重新打开"]) {
  test(`归档停止成功但${failure}，重新打开原会话能且只能移回一次文字和图片`, { timeout: 10000 }, async (t) => {
    const { session, wrapper } = await openDialogSession(t);
    const { sessionId, sessionFile } = session;
    const image = { data: "aW1hZ2U=", mimeType: "image/png" };
    await wrapper.send({ type: "steer", message: "引导", images: [{ type: "image", ...image }] });
    await wrapper.send({ type: "follow_up", message: "后续" });
    const reopen = async () => (await startRpcSession(sessionId, sessionFile, undefined, { toolNames: [] })).session;
    let restored;
    const trash = join(agentDir, "trash");
    await assert.rejects(deleteOrArchiveSession(sessionId, "archive", {
      async aroundArchive(publish) {
        assert.equal(wrapper.isAlive(), false);
        if (failure === "移动文件失败") {
          // 用普通文件占住隔离目录中的回收站位置，让真实 mkdir 失败。
          await writeFile(trash, "", { flag: "wx" });
          try {
            publish();
          } finally {
            await rename(trash, join(agentDir, "blocked-trash"));
          }
        } else if (failure === "提交前重新打开") {
          restored = await reopen();
          publish();
        } else {
          publish();
          assert.equal(existsSync(sessionFile), false);
          throw new Error("模拟团队提交失败");
        }
      },
    }), /EEXIST|重新打开|模拟团队提交失败/);
    assert.ok(existsSync(sessionFile));
    if (failure === "提交后回滚") {
      const otherPath = join(session.sessionManager.getCwd(), "copy.jsonl");
      await copyFile(sessionFile, otherPath);
      const other = (await startRpcSession(sessionId, otherPath, undefined, { toolNames: [] })).session;
      try {
        assert.deepEqual(await other.send({ type: "clear_queue" }), { steering: [], followUp: [] });
      } finally {
        await other.shutdown();
      }
    }
    restored ??= await reopen();
    t.after(() => restored.shutdown());
    const expected = { steering: [{ text: "引导", images: [image] }], followUp: [{ text: "后续", images: [] }] };
    assert.deepEqual((await restored.send({ type: "get_state" })).queuedMessages, expected);
    assert.equal(restored.hasRecallOnlyParkedPrompts(), true);
    assert.deepEqual(await restored.send({ type: "clear_queue" }), expected);
    assert.deepEqual(await restored.send({ type: "clear_queue" }), { steering: [], followUp: [] });
  });
}

test("归档失败后未重新打开就重试成功，后来恢复文件也不会带回旧队列", { timeout: 10000 }, async (t) => {
  const { session, wrapper } = await openDialogSession(t);
  const { sessionId, sessionFile } = session;
  await wrapper.send({ type: "follow_up", message: "只在失败时可取回" });
  await assert.rejects(deleteOrArchiveSession(sessionId, "archive", {
    async aroundArchive(publish) {
      publish();
      throw new Error("模拟回滚");
    },
  }), /模拟回滚/);
  const { trashedName } = await deleteOrArchiveSession(sessionId, "archive");
  await rename(join(agentDir, "trash", trashedName), sessionFile);
  const { session: reopened } = await startRpcSession(sessionId, sessionFile, undefined, { toolNames: [] });
  t.after(() => reopened.shutdown());
  assert.deepEqual(await reopened.send({ type: "clear_queue" }), { steering: [], followUp: [] });
});
