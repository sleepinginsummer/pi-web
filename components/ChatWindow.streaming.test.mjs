import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { registerHooks } from "node:module";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

registerHooks({ load(url, context, next) {
  if (url.endsWith(".module.css")) return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  return next(url, context);
} });
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: dom.window }, document: { configurable: true, value: dom.window.document },
  navigator: { configurable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, value: dom.window.HTMLElement },
  Element: { configurable: true, value: dom.window.Element }, Node: { configurable: true, value: dom.window.Node },
  getComputedStyle: { configurable: true, value: dom.window.getComputedStyle.bind(dom.window) },
  CSS: { configurable: true, value: { supports: () => false } },
  IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true, writable: true },
});
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const frames = new Map();
let frameId = 0;
globalThis.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId; };
globalThis.cancelAnimationFrame = (id) => frames.delete(id);
globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
window.HTMLElement.prototype.scrollTo = function ({ top }) { this.scrollTop = top; };
const originalFetch = globalThis.fetch;
let completeMountResponses;
const mountResponses = new Promise((resolve) => { completeMountResponses = resolve; });
globalThis.fetch = async (url) => {
  await mountResponses;
  const data = String(url).includes("/api/thinking-level-preferences")
    ? { thinkingLevel: "medium" }
    : { models: { "fixture:fixture": "Fixture" }, modelList: [{ provider: "fixture", id: "fixture", name: "Fixture", fastAvailable: false }], defaultModel: { provider: "fixture", modelId: "fixture" }, defaultThinkingLevel: "medium", thinkingLevels: { "fixture:fixture": ["off", "low", "medium", "high"] }, thinkingLevelMaps: {}, thinkingLevelPins: {}, modelScopeWarnings: [], providers: [], commands: [] };
  return new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
};
const { render, cleanup } = await import("@testing-library/react");
const actual = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const hookSource = (await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8"))
  .replace("handleAgentEventRef.current = handleAgentEvent;", "handleAgentEventRef.current = handleAgentEvent; globalThis.__streamRenderProbe.handleEvent = handleAgentEvent; globalThis.__streamRenderProbe.setBashRunning = setBashRunning;");
const mountLoadStatement = "void retryModelLoad(loadModels, controller.signal, delay);";
assert.ok(hookSource.includes(mountLoadStatement), "挂载加载探针必须命中真实加载任务");
const instrumentedHookSource = hookSource.replace(mountLoadStatement, "globalThis.__streamRenderProbe.mountLoad = retryModelLoad(loadModels, controller.signal, delay);");
const { useAgentSession } = actual.evalModule(instrumentedHookSource, { filename: new URL("../hooks/useAgentSession.streaming-probe.ts", import.meta.url).pathname });
const { ChatInput } = await actual.import("./ChatInput.tsx");
const { StreamingReply } = await actual.import("./StreamingReply.tsx");
const { I18nProvider } = await actual.import("../hooks/useI18n.tsx");
const { SIDE_BOUNDARY_MESSAGE_TYPE } = await actual.import("../lib/session-family.ts");
const { createStreamingStore } = await actual.import("../lib/streaming-message.ts");
const { useStreamingSelector, selectStreamingMessage } = await actual.import("../hooks/useStreamingSelector.ts");
const { useFrameBatchedStreamDispatch } = await actual.import("../hooks/useFrameBatchedStreamDispatch.ts");
const fixtures = await mkdtemp(join(tmpdir(), "pi-stream-render-"));
// 只插入计数探针，hook 和输入框均执行生产实现。
globalThis.__streamRenderProbe = { useAgentSession, ChatInput, StreamingReply, React, windowRenders: 0, inputCommits: 0, replyCommits: 0, result: null };
await writeFile(join(fixtures, "session.mjs"), `export function useAgentSession(opts) { const p=globalThis.__streamRenderProbe; p.windowRenders++; return p.result=p.useAgentSession(opts); }`);
await writeFile(join(fixtures, "input.mjs"), `const p=globalThis.__streamRenderProbe; export const ChatInput=p.React.forwardRef((props,ref)=>p.React.createElement(p.React.Profiler,{id:'input',onRender:()=>p.inputCommits++},p.React.createElement(p.ChatInput,{...props,ref})));`);
await writeFile(join(fixtures, "reply.mjs"), `const p=globalThis.__streamRenderProbe; export const StreamingReply=(props)=>{ p.replyStore=props.store; return p.React.createElement(p.React.Profiler,{id:'reply',onRender:()=>p.replyCommits++},p.React.createElement(p.StreamingReply,props)); };`);
const instrumented = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" }, tsconfigPaths: true,
});
const source = (await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8"))
  .replace('from "@/hooks/useAgentSession"', `from "${join(fixtures, "session.mjs")}"`)
  .replace('from "./StreamingReply"', `from "${join(fixtures, "reply.mjs")}"`)
  .replace('from "./ChatInput"', `from "${join(fixtures, "input.mjs")}"`);
const { ChatWindow } = instrumented.evalModule(source, { filename: new URL("./ChatWindow.streaming-probe.tsx", import.meta.url).pathname });
afterEach(() => { cleanup(); mock.timers.reset(); frames.clear(); });
after(async () => { cleanup(); globalThis.fetch = originalFetch; delete globalThis.__streamRenderProbe; dom.window.close(); await rm(fixtures, { recursive: true, force: true }); });

const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], provider: "fixture", model: "fixture", timestamp: 1 });

function renderChatWindow() {
  return render(React.createElement(I18nProvider, null, React.createElement(ChatWindow, {
    session: null,
    navigationKey: 1,
    newSessionCwd: "/fixture",
    newSessionWorktrees: [],
    pendingNewSessionControl: { kind: "staged", model: null, thinkingLevel: "auto", shadowMindEnabled: false },
    onPendingNewSessionEvent() {},
    isNavigationActive: () => true,
    notificationController: { notificationEnabled: false, notifySession() {} },
  })));
}

test("正文增量只提交回复：真实 ChatWindow/useAgentSession 与 ChatInput 不按 chunk 重渲", { timeout: 10_000 }, async () => {
  // 隔离滚动校正和回复时钟的独立更新，只计量 SSE 增量导致的渲染。
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const view = renderChatWindow();
  const probe = globalThis.__streamRenderProbe;
  assert.ok(probe.mountLoad instanceof Promise, "必须等待真实挂载加载任务，而非只清空一次 act");
  let mountLoaded = false;
  void probe.mountLoad.then(() => { mountLoaded = true; });
  await act(async () => {});
  assert.equal(mountLoaded, false, "刻意延迟挂载响应，覆盖响应晚于首次渲染的情况");
  // 释放网络响应后等待完整加载链（包括强度推荐）与 React 提交，再开始 SSE 计数。
  await act(async () => {
    completeMountResponses();
    await probe.mountLoad;
  });
  assert.equal(mountLoaded, true);
  assert.equal(probe.result.modelState.error, null, "挂载必须成功，不能把模型响应解析失败后的重试误当作加载完成");
  assert.equal(probe.result.modelState.thinkingLevel, "medium");
  const store = probe.result.streamingStore;
  assert.ok(store, "必须从真实 useAgentSession 返回外部 store");
  await act(async () => {
    probe.handleEvent({ type: "agent_start" });
    probe.handleEvent({ type: "message_start", message: assistant("begin") });
  });
  const baseline = { window: probe.windowRenders, input: probe.inputCommits, reply: probe.replyCommits };
  assert.ok(baseline.window > 0 && baseline.input > 0, "计数探针必须覆盖真实窗口和输入框");
  for (let i = 0; i < 30; i++) {
    await act(async () => {
      probe.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `-${i}` } });
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback();
    });
  }
  assert.match(store.getState().streamingMessage.content[0].text, /begin-0-1/);
  assert.equal(probe.windowRenders, baseline.window);
  assert.equal(probe.inputCommits, baseline.input);
  assert.ok(probe.replyCommits - baseline.reply >= 30, "每个增量都提交回复；回复自己的计时器可额外提交");
  assert.match(view.container.textContent, /begin-0-1/);
  assert.match(view.container.textContent, /-29/);
  console.log(`StreamingStore render counts: 30 chunks, reply +${probe.replyCommits - baseline.reply}, ChatWindow +${probe.windowRenders - baseline.window}, ChatInput +${probe.inputCommits - baseline.input}`);
  const beforeEnd = [];
  const unsubscribe = store.subscribe(() => beforeEnd.push(store.getState().streamingMessage?.content[0]?.text));
  const completed = assistant(store.getState().streamingMessage.content[0].text + "-flushed");
  await act(async () => {
    probe.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "-flushed" } });
    // 不执行动画帧：真实 message_end 必须同步 flush 后，再追加权威消息并结束 store。
    probe.handleEvent({ type: "message_end", message: completed });
  });
  assert.equal(beforeEnd[0], completed.content[0].text);
  assert.equal(store.getState().isStreaming, false);
  assert.equal(probe.result.messages.at(-1).content[0].text, completed.content[0].text);
  assert.equal(view.container.textContent.split(completed.content[0].text).length - 1, 1, "完成消息只出现一次");
  unsubscribe();
  // 旧服务端可能只发累积快照：首个快照清掉 waiting_model，后续正文仍只更新回复。
  await act(async () => { probe.handleEvent({ type: "message_update", message: assistant("legacy") }); });
  assert.equal(probe.result.agentPhase, null);
  const legacyBaseline = { window: probe.windowRenders, input: probe.inputCommits };
  await act(async () => { probe.handleEvent({ type: "message_update", message: assistant("legacy updated") }); });
  assert.equal(probe.windowRenders, legacyBaseline.window);
  assert.equal(probe.inputCommits, legacyBaseline.input);
  assert.match(view.container.textContent, /legacy updated/);
  view.unmount();
});

test("运行中保留正文与图片，只折叠较早的过程块", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const view = renderChatWindow();
  const probe = globalThis.__streamRenderProbe;
  await act(async () => {
    completeMountResponses();
    await probe.mountLoad;
  });

  const imageUrl = "https://example.com/progress.png";
  await act(async () => {
    probe.handleEvent({ type: "agent_start" });
    probe.handleEvent({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Check progress" }], timestamp: 1 } });
    probe.handleEvent({ type: "message_end", message: {
      ...assistant(""),
      content: [
        { type: "thinking", thinking: "Earlier completed thought" },
        { type: "text", text: "First visible update" },
        { type: "image", source: { type: "url", url: imageUrl } },
        { type: "toolCall", id: "old-tool", name: "bash", arguments: { command: "echo older-tool" } },
      ],
      stopReason: "toolUse",
    } });
    probe.handleEvent({ type: "message_start", message: {
      ...assistant(""),
      content: [
        { type: "thinking", thinking: "Earlier streamed thought" },
        { type: "text", text: "Second visible update" },
        ...["One", "Two", "Three"].map((name) => ({ type: "thinking", thinking: `Recent thought ${name}` })),
      ],
    } });
  });

  assert.match(view.container.textContent, /First visible update.*Second visible update.*Recent thought One.*Recent thought Two.*Recent thought Three/s);
  assert.ok(view.container.querySelector(`img[src="${imageUrl}"]`));
  assert.doesNotMatch(view.container.textContent, /Earlier completed thought|Earlier streamed thought|older-tool/);
  const toggle = view.getByRole("button", { name: "较早的 3 条处理记录" });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");

  await act(async () => { toggle.click(); });
  assert.match(view.container.textContent, /Earlier completed thought.*First visible update.*older-tool.*Earlier streamed thought.*Second visible update/s);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  await act(async () => { toggle.click(); });
  assert.match(view.container.textContent, /First visible update.*Second visible update/s);
  assert.doesNotMatch(view.container.textContent, /Earlier completed thought|Earlier streamed thought|older-tool/);
});

test("执行 ! 时侧聊分隔线留在原位且不占过程预览名额", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const view = renderChatWindow();
  const probe = globalThis.__streamRenderProbe;
  const inherited = [
    { role: "user", content: [{ type: "text", text: "Original prompt" }], timestamp: 1 },
    { ...assistant("Inherited answer"), stopReason: "stop" },
    { role: "custom", customType: SIDE_BOUNDARY_MESSAGE_TYPE, display: false, content: "Boundary marker" },
  ];
  await act(async () => {
    completeMountResponses();
    await probe.mountLoad;
    probe.result.setMessages(inherited);
  });
  assert.ok(view.getByRole("separator"));

  await act(async () => { probe.setBashRunning(true); });
  assert.equal(probe.result.bashRunning, true);
  assert.equal(probe.result.agentRunning, false);
  assert.equal(view.queryAllByRole("separator").length, 1);

  // 接着验证三项配额用满时，分隔线仍在继承正文与侧聊命令之间。
  await act(async () => {
    probe.result.setMessages([
      ...inherited,
      { role: "custom", customType: "internal", display: false, content: "Hidden extension message" },
      ...["first", "second", "third"].map((name) => ({
        role: "bashExecution",
        command: "echo " + name,
        output: name,
        exitCode: 0,
        timestamp: 2,
        cancelled: false,
        truncated: false,
      })),
    ]);
  });
  assert.match(view.container.textContent, /Inherited answer.*侧聊从这里开始.*echo first.*echo second.*echo third/s);
  assert.doesNotMatch(view.container.textContent, /较早的.*条处理记录|隐藏的扩展消息/);
});

test("中止、报错与输出截断在过程区之前显示一次状态卡，空回复不会留下中间的状态行", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const view = renderChatWindow();
  const probe = globalThis.__streamRenderProbe;
  await act(async () => { completeMountResponses(); await probe.mountLoad; });
  for (const stopReason of ["aborted", "error", "length"]) {
    for (const text of ["", "Partial terminal answer"]) {
      await act(async () => {
        probe.result.setMessages([
          { role: "user", content: [{ type: "text", text: "Run a command" }], timestamp: 1 },
          { ...assistant(""), content: [{ type: "toolCall", toolCallId: "status-command", toolName: "bash", input: { command: "sleep 25" } }], stopReason: "toolUse" },
          { role: "toolResult", toolCallId: "status-command", toolName: "bash", content: [{ type: "text", text: "done" }], durationMs: 25000 },
          { ...assistant(text), stopReason, errorMessage: "Terminal error" },
        ]);
      });
      const cards = view.container.querySelectorAll("[data-assistant-status]");
      assert.equal(cards.length, 1, `${stopReason}: 状态只显示一次`);
      const summary = view.container.querySelector(".process-details-summary");
      assert.ok(summary, "已完成的工具过程仍可展开");
      assert.ok(cards[0].compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING, `${stopReason}: 状态应在过程摘要之前`);
      assert.equal(cards[0].dataset.assistantStatus, stopReason === "length" ? "truncated" : stopReason);
      if (text) assert.match(view.container.textContent, /Partial terminal answer/);
    }
  }
});

test("按帧增量保持顺序，message_end 前同步 flush，切换会话丢弃旧帧", async () => {
  const store = createStreamingStore();
  let controls;
  function Harness({ sid }) {
    controls = useFrameBatchedStreamDispatch((events) => store.dispatch({ type: "delta_batch", events }), sid);
    const message = useStreamingSelector(store, selectStreamingMessage);
    return React.createElement("div", null, message?.content[0]?.text ?? "");
  }
  const view = render(React.createElement(Harness, { sid: "a" }));
  await act(async () => { store.dispatch({ type: "snapshot", message: assistant("") }); });
  controls.enqueue({ type: "text_delta", contentIndex: 0, delta: "a" });
  controls.enqueue({ type: "text_delta", contentIndex: 0, delta: "b" });
  assert.equal(view.container.textContent, "");
  await act(async () => { controls.flush(); });
  assert.equal(view.container.textContent, "ab");
  controls.enqueue({ type: "text_delta", contentIndex: 0, delta: "discard" });
  view.rerender(React.createElement(Harness, { sid: "b" }));
  await act(async () => { store.dispatch({ type: "end" }); store.dispatch({ type: "snapshot", message: assistant("new") }); });
  await act(async () => { for (const callback of [...frames.values()]) callback(); frames.clear(); });
  assert.equal(view.container.textContent, "new");
  view.unmount();
});
