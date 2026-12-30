import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { forkAgentHookOptions } from "./__fixtures__/fork-agent-hook-options.mjs";

// #2020：全新输入框背后的会话一旦启动（例如打开 `/` 菜单或系统面板），
// 切模型时 pi 的 set_model 会把思考强度重置成目标模型的默认档位；
// 已经手选的档位（或目标模型 pin）要在 set_model 返回后补发，切回 Auto 也要真的发自动档位。
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { resetSessionContextCacheForTests } = await jiti.import("@/lib/session-load-client");
const { resetSessionViewCacheForTests } = await jiti.import("@/lib/session-view-cache");
const { clearDraft } = await jiti.import("@/lib/draft-store");
const { releaseNewSessionMaterialization } = await jiti.import("@/lib/new-session-materialization-client");
const { DEFAULT_PENDING_NEW_SESSION_CONTROL, reducePendingNewSession } = await jiti.import("@/lib/pending-new-session");
const { latestPendingNewSessionControl, mirrorPendingNewSessionControl, resetPendingNewSessionMirror } = await jiti.import("@/lib/pending-new-session-mirror");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 12; index++) await new Promise((resolve) => setImmediate(resolve)); };

const LEVELS = {
  "local:plain": ["off", "minimal", "low", "medium", "high"],
  "local:qwen": ["off", "low", "high", "xhigh"],
  "local:other": ["off", "low", "medium", "high"],
};
const ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function clamp(modelKey, level) {
  const supported = LEVELS[modelKey];
  const at = Math.max(0, ORDER.indexOf(level));
  return ORDER.slice(at).find((item) => supported.includes(item))
    ?? ORDER.slice(0, at).reverse().find((item) => supported.includes(item))
    ?? "off";
}

async function setup({ validation, defaultId = "plain" } = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  resetSessionContextCacheForTests();
  resetSessionViewCacheForTests();
  resetPendingNewSessionMirror();
  releaseNewSessionMaterialization("/project");
  mirrorPendingNewSessionControl("/project", DEFAULT_PENDING_NEW_SESSION_CONTROL);

  const sources = [];
  const commands = [];
  const server = {
    pi: { provider: "local", id: "plain", thinkingLevel: "medium" },
    holdSetModel: false,
    setModelGates: [],
  };
  const stateSnapshot = () => ({
    alive: true,
    busy: false,
    state: { isStreaming: false, isPromptRunning: false, model: { provider: server.pi.provider, id: server.pi.id }, thinkingLevel: server.pi.thinkingLevel },
  });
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
    if (url.pathname === "/api/models") {
      if (validation) await validation.promise;
      return json({
        models: { "local/plain": "Plain", "local/qwen": "Qwen", "local/other": "Other" },
        modelList: [
          { id: "plain", name: "Plain", provider: "local", providerName: "Local", fastAvailable: false },
          { id: "qwen", name: "Qwen", provider: "local", providerName: "Local", fastAvailable: false },
          { id: "other", name: "Other", provider: "local", providerName: "Local", fastAvailable: false },
        ],
        defaultModel: { provider: "local", modelId: defaultId },
        defaultThinkingLevel: "medium",
        thinkingLevels: LEVELS,
        thinkingLevelMaps: {},
        thinkingLevelPins: { "local/qwen": "xhigh" },
      });
    }
    if (url.pathname === "/api/thinking-level-preferences") {
      if (init.method === "POST") return json({ ok: true });
      return json({ thinkingLevel: null });
    }
    if (url.pathname === "/api/agent/new") {
      const body = JSON.parse(init.body);
      if (body.operation === "create") {
        server.creation = body;
        return json({ kind: "runtime-created", success: true, sessionId: "s1" });
      }
      return json({
        kind: "ready",
        success: true,
        sessionId: "s1",
        shadowMindEnabled: false,
        shadowMindAvailable: false,
        data: {},
        model: { provider: server.pi.provider, modelId: server.pi.id },
        thinkingLevel: server.pi.thinkingLevel,
      });
    }
    if (url.pathname === "/api/sessions/s1/state") return json(stateSnapshot());
    if (url.pathname === "/api/agent/s1" && init.body) {
      const command = JSON.parse(init.body);
      if (command.type === "set_model") {
        commands.push(`set_model ${command.modelId}`);
        if (server.holdSetModel) {
          const gate = Promise.withResolvers();
          server.setModelGates.push(gate);
          await gate.promise;
        }
        server.pi = { provider: command.provider, id: command.modelId, thinkingLevel: clamp(`${command.provider}:${command.modelId}`, "medium") };
      } else if (command.type === "set_thinking_level") {
        commands.push(`set_thinking_level ${command.level}`);
        server.pi.thinkingLevel = clamp(`${server.pi.provider}:${server.pi.id}`, command.level);
      }
      if (command.type === "get_state") {
        return json({ success: true, data: { systemPrompt: "", ...stateSnapshot().state } });
      }
      if (command.type === "get_tools") return json({ success: true, data: [] });
      if (command.type === "get_tool_selection") return json({ success: true, data: { pinned: null } });
      return json({ success: true, data: null });
    }
    if (url.pathname === "/api/agent/s1") return json(stateSnapshot());
    if (url.pathname === "/api/sessions/s1/details") {
      return json({ sessionId: "s1", filePath: "/s1.jsonl", tree: [], leafId: null, version: "v1" });
    }
    if (url.pathname === "/api/sessions/s1/context") {
      return json({
        filePath: "/s1.jsonl",
        leafId: null,
        tree: [],
        treeFormat: "summary",
        version: "v1",
        context: { messages: [], entryIds: [], oldestEntryId: null, hasMore: false, turnsBefore: 0, thinkingLevel: server.pi.thinkingLevel, model: { provider: server.pi.provider, modelId: server.pi.id } },
      });
    }
    return json({ success: true, data: null });
  };

  let systemPromptLoader = null;
  const pendingEvents = [];
  const hook = renderHook(useAgentSession, forkAgentHookOptions({
    session: null,
    newSessionCwd: "/project",
    newSessionDraftKey: "new:draft",
    t: (key) => key,
    onSystemPromptLoaderChange: (loader) => { systemPromptLoader = loader; },
    onPendingNewSessionEvent: (cwd, event) => {
      pendingEvents.push(event);
      const previous = latestPendingNewSessionControl(cwd) ?? DEFAULT_PENDING_NEW_SESSION_CONTROL;
      mirrorPendingNewSessionControl(cwd, reducePendingNewSession(previous, event));
    },
  }));
  const flush = async () => { await settle(); hook.flush(); };
  await flush();
  // 在全新输入框里先完成模型目录加载（默认模型/默认档位都来自这里）。
  assert.ok(hook.result.modelState.model, "模型目录已加载");
  // 打开系统面板一类的入口：在输入框背后初始化 runtime（isNew 仍为 true，但已有会话身份）。
  server.beforeCreation = hook.result.modelState;
  const loading = systemPromptLoader?.();
  assert.ok(loading, "拿到了系统提示词加载入口");
  await flush();
  for (const source of sources) if (source.readyState === 0) source.emit({ type: "connected", sessionId: "s1", isStreaming: false });
  await flush();
  await loading;
  await flush();
  assert.equal(hook.result.sessionIdRef.current, "s1");
  assert.equal(hook.result.isNew, true);

  const changeModel = async (provider, modelId) => {
    await hook.result.modelActions.changeModel(provider, modelId);
    await flush();
  };
  const changeThinkingLevel = async (level) => {
    await hook.result.modelActions.changeThinkingLevel(level);
    await flush();
  };
  const teardown = () => {
    hook.unmount();
    for (const source of sources) source.close();
    mock.timers.reset();
    clearDraft("new:/project");
    clearDraft("new:draft");
    clearDraft("s1");
    clearDraft("/project");
    releaseNewSessionMaterialization("/project");
    resetPendingNewSessionMirror();
  };
  return { hook, server, commands, pendingEvents, flush, changeModel, changeThinkingLevel, teardown };
}

test("后台校验期间可见上次默认模型，创建请求不带缓存模型、pin 或 Fast", async () => {
  const seed = await setup({ defaultId: "qwen" });
  seed.teardown();
  const validation = Promise.withResolvers();
  const env = await setup({ validation, defaultId: "other" });
  try {
    assert.equal(env.server.beforeCreation.model.modelId, "qwen");
    assert.equal(env.server.beforeCreation.list.length, 3);
    assert.equal(env.server.beforeCreation.availableThinkingLevels, null);
    assert.ok(env.server.creation);
    for (const key of ["model", "thinkingLevel", "thinkingLevelModel", "fastEnabled"]) {
      assert.equal(Object.hasOwn(env.server.creation, key), false, key);
    }
    validation.resolve();
    await env.flush();
    assert.equal(env.hook.result.modelState.model.modelId, "plain");
    assert.deepEqual(env.hook.result.modelState.availableThinkingLevels, LEVELS["local:plain"]);
  } finally {
    validation.resolve();
    env.teardown();
  }
});

test("新会话在输入框背后启动后，切模型保留手选思考强度；切回 Auto 发送自动档位", async () => {
  const env = await setup();
  try {
    await env.changeThinkingLevel("low");
    assert.equal(env.server.pi.thinkingLevel, "low");
    assert.equal(env.hook.result.modelState.thinkingLevel, "low");
    assert.equal(env.hook.result.modelState.isAutoThinkingSelection, false);

    const firstPickCommands = env.commands.length;
    await env.changeModel("local", "other");
    assert.deepEqual(env.commands.slice(firstPickCommands), ["set_model other", "set_thinking_level low"]);
    assert.equal(env.server.pi.thinkingLevel, "low", "pi 的 set_model 默认档位被手选档位覆盖");
    assert.equal(env.hook.result.modelState.thinkingLevel, "low");
    assert.equal(env.hook.result.modelState.isAutoThinkingSelection, false, "手选仍然是手选");

    // 切回 Auto：真的把当前模型的自动档位（默认值 medium）发给 pi。
    const autoStart = env.commands.length;
    await env.changeThinkingLevel("auto");
    assert.deepEqual(env.commands.slice(autoStart), ["set_thinking_level medium"]);
    assert.equal(env.server.pi.thinkingLevel, "medium");
    assert.equal(env.hook.result.modelState.thinkingLevel, "medium");
    assert.equal(env.hook.result.modelState.isAutoThinkingSelection, true);

    // 无手选时，目标模型的 pin 也要在切模后生效。
    const pinSwitchStart = env.commands.length;
    await env.changeModel("local", "qwen");
    assert.deepEqual(env.commands.slice(pinSwitchStart), ["set_model qwen", "set_thinking_level xhigh"]);
    assert.equal(env.server.pi.thinkingLevel, "xhigh");
    assert.equal(env.hook.result.modelState.thinkingLevel, "xhigh");

    // 既无手选也无 pin：不再多发 set_thinking_level，界面显示 pi 实际采用的档位。
    const plainSwitchStart = env.commands.length;
    await env.changeModel("local", "other");
    assert.deepEqual(env.commands.slice(plainSwitchStart), ["set_model other"]);
    assert.equal(env.server.pi.thinkingLevel, "medium");
    assert.equal(env.hook.result.modelState.thinkingLevel, "medium");
  } finally {
    env.teardown();
  }
});

test("切模请求在途时用户选了新档位：set_model 返回后发送最新的选择", async () => {
  const env = await setup();
  try {
    env.server.holdSetModel = true;
    const switching = env.hook.result.modelActions.changeModel("local", "other");
    await env.flush();
    assert.equal(env.server.setModelGates.length, 1, "set_model 响应挂起");

    // set_model 还没返回，用户把档位改成 high：这次请求先到 pi。
    await env.changeThinkingLevel("high");
    assert.equal(env.server.pi.thinkingLevel, "high");
    assert.equal(env.hook.result.modelState.thinkingLevel, "high");

    env.server.holdSetModel = false;
    env.server.setModelGates[0].resolve();
    await switching;
    await env.flush();
    assert.equal(env.server.pi.thinkingLevel, "high", "set_model 的默认档位不能盖掉等待期间的新选择");
    assert.equal(env.hook.result.modelState.thinkingLevel, "high");
    assert.equal(env.hook.result.modelState.isAutoThinkingSelection, false);
    assert.equal(env.commands.at(-1), "set_thinking_level high");
  } finally {
    env.teardown();
  }
});
