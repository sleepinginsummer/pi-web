import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ChatInput, ModelDataDiagnosticBanner, RUN_END_CLICK_GUARD_MS, isRunEndStrayClick, ModelErrorBanner, ModelScopeWarningBanner, modelSupportsImageInput, canClearBuiltinCommandInput, canRunBuiltinSlashCommandWhileStreaming, isExactSlashCommand, offersBuiltinSlashCommandWhileStreaming, autoGrowTextarea, scrollTextareaCaretIntoView, replaceTextareaRange, submitsSlashCommandOnEnter } = await jiti.import("./ChatInput.tsx");
const { filterModelOptions } = await jiti.import("./ModelPicker.tsx");
const { effectiveEnterSendMode } = await jiti.import("../hooks/useEnterSendMode.ts");
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);
const { clearDraft, setDraft } = await jiti.import("@/lib/draft-store");

const emptyModelState = {
  names: {}, list: [], error: null, scopeWarnings: [], dataDiagnostics: [],
  thinkingLevels: {}, thinkingLevelMaps: {}, newSessionModel: null,
  newSessionDefaultModel: null, thinkingLevel: "auto", model: null,
  isAutoModelSelection: false, availableThinkingLevels: null, thinkingLevelMap: null,
  fastEnabled: false, fastAvailable: false, fastPending: false,
};
const emptyModelActions = {};

test("完整内置命令可直接提交，流式期间仅开放只读命令", () => {
  const copy = { name: "copy", source: "builtin", availableWhileStreaming: true };
  const compact = { name: "compact", source: "builtin" };
  assert.equal(isExactSlashCommand(" /copy ", copy), true);
  assert.equal(isExactSlashCommand("/co", copy), false);
  assert.equal(isExactSlashCommand("/copy extra", copy), false);
  assert.equal(submitsSlashCommandOnEnter("/copy", copy, true), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, true), false);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, false), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/session"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/reload"), false);
});

test("内置命令完成后只清空未被修改的输入", () => {
  assert.equal(canClearBuiltinCommandInput("/copy", 0, "/copy"), true);
  assert.equal(canClearBuiltinCommandInput("新草稿", 0, "/copy"), false);
  assert.equal(canClearBuiltinCommandInput("/copy", 1, "/copy"), false);
});

test("运行中仅裸 MCP 命令可打开设置，子命令仍进入消息队列", () => {
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp login docs"), false);
  const builtinMcp = { name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } };
  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, true), true);
  assert.equal(submitsSlashCommandOnEnter("/mcp", { ...builtinMcp, sourceInfo: { path: "/ext/mcp.ts" } }, false), false);
});

test("renders structured model-data diagnostics at the presentation layer", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ModelDataDiagnosticBanner, {
        diagnostics: [{ code: "unknown-pin", modelKey: "p/m", level: "future" }],
      })),
  );
  assert.match(html, /Model data warning/);
  assert.match(html, /p\/m/);
  assert.match(html, /future/);
});

function findInitializer(node, name) {
  if (ts.isVariableDeclaration(node) && node.name.getText() === name) return node.initializer;
  return ts.forEachChild(node, child => findInitializer(child, name));
}

test("follow-up shortcuts preserve newline, IME, mobile and completion behavior", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // 同时执行实际菜单优先级表达式和键盘回调，避免测试另造一份判定逻辑。
  const palette = findInitializer(source, "activeInputPalette").getText(source);
  const callback = findInitializer(source, "handleKeyDown").arguments[0].getText(source);
  const script = new Script(ts.transpileModule(`(() => { const activeInputPalette = ${palette}; return (${callback}); })()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const cases = [
    ["PageUp pages the transcript", { key: "PageUp" }, {}, "up"],
    ["PageDown pages the transcript", { key: "PageDown" }, {}, "down"],
    ["a scrolling draft keeps PageUp", { key: "PageUp", currentTarget: { value: "long", scrollHeight: 100, clientHeight: 40 } }, {}, "native"],
    ["a menu keeps PageUp", { key: "PageUp" }, { historyMenuOpen: true }, "native"],
    ["an unmatched slash query keeps arrow keys", { key: "ArrowRight" }, { slashMenuOpen: true, slashQuery: "missing", displayedSlashCommands: [] }, "native"],
    ["Enter steers", {}, {}, "steer"],
    ["Alt+Enter follows up", { altKey: true }, {}, "followup"],
    ["idle Alt+Enter sends", { altKey: true }, { isStreaming: false }, "send"],
    ["Shift+Enter inserts a newline", { shiftKey: true }, {}, "native"],
    ["Alt+Shift+Enter keeps native behavior", { altKey: true, shiftKey: true }, {}, "native"],
    ["composition ref blocks sending", { altKey: true }, { isComposingRef: { current: true } }, "native"],
    ["native composition blocks sending", { altKey: true, nativeEvent: { isComposing: true } }, {}, "native"],
    ["IME keyCode blocks sending", { altKey: true, nativeEvent: { keyCode: 229 } }, {}, "native"],
    ["composition grace blocks sending", { altKey: true }, { lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["mobile Alt+Enter keeps native behavior", { altKey: true }, { isMobile: true }, "native"],
    ["mobile composition grace cannot send", { altKey: true }, { isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "native"],
    ["mobile Ctrl+Alt+Enter follows up", { altKey: true, ctrlKey: true }, { isMobile: true }, "followup"],
    ["mobile Cmd+Alt+Enter follows up", { altKey: true, metaKey: true }, { isMobile: true }, "followup"],
    ["mobile modified Enter respects composition grace", { altKey: true, ctrlKey: true }, { isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["slash completion takes priority", { altKey: true }, { slashMenuOpen: true, slashQuery: "help" }, "slash"],
    ["file completion takes priority", { altKey: true }, { atMenuOpen: true, atQuery: {} }, "file"],
    ["文件路径与斜杠同时命中时选择文件", {}, { atMenuOpen: true, atQuery: {}, slashMenuOpen: true, slashQuery: "" }, "file"],
    ["Escape 关闭当前文件菜单", { key: "Escape" }, { atMenuOpen: true, atQuery: {}, slashMenuOpen: true, slashQuery: "" }, "closeFile"],
    ["文件菜单收起后不重新露出路径中的斜杠菜单", {}, { isStreaming: false, atMenuOpen: false, atQuery: {}, slashMenuOpen: true, slashQuery: "" }, "send"],
    ["history selection takes priority", { altKey: true }, { historyMenuOpen: true }, "history"],
    ["Ctrl+Enter mode: Enter inserts a newline", {}, { enterSendMode: "ctrlEnter", isStreaming: false }, "native"],
    ["Ctrl+Enter mode: Ctrl+Enter sends", { ctrlKey: true }, { enterSendMode: "ctrlEnter", isStreaming: false }, "send"],
    ["Ctrl+Enter mode: Cmd+Enter steers", { metaKey: true }, { enterSendMode: "ctrlEnter" }, "steer"],
    ["Ctrl+Enter mode: composition grace blocks the newline", {}, { enterSendMode: "ctrlEnter", lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["Ctrl+Enter mode: Enter picks a file", {}, { enterSendMode: "ctrlEnter", atMenuOpen: true, atQuery: {} }, "file"],
    ["Ctrl+Enter mode: Enter picks from history", {}, { enterSendMode: "ctrlEnter", historyMenuOpen: true }, "history"],
    ["Ctrl+Enter mode: Enter completes an exact slash command instead of sending it", {}, { enterSendMode: "ctrlEnter", isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "slash"],
    ["Ctrl+Enter mode: Ctrl+Enter sends an exact slash command", { ctrlKey: true }, { enterSendMode: "ctrlEnter", isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "send"],
    ["mobile without a choice: Enter inserts a newline", {}, { isMobile: true }, "native"],
    ["mobile without a choice: Enter leaves the file menu to the newline", {}, { isMobile: true, atMenuOpen: true, atQuery: {} }, "native"],
    ["mobile without a choice: Ctrl+Enter picks a file", { ctrlKey: true }, { isMobile: true, atMenuOpen: true, atQuery: {} }, "file"],
    ["mobile Ctrl+Enter mode: Enter inserts a newline", {}, { enterSendMode: "ctrlEnter", isMobile: true }, "native"],
    // 手机在本浏览器明确把发送键设为 Enter 后，Enter 就发送（#2016）。
    ["mobile Enter mode: Enter sends", {}, { enterSendMode: "enter", isMobile: true, isStreaming: false }, "send"],
    ["mobile Enter mode: Enter steers", {}, { enterSendMode: "enter", isMobile: true }, "steer"],
    ["mobile Enter mode: Alt+Enter follows up", { altKey: true }, { enterSendMode: "enter", isMobile: true }, "followup"],
    ["mobile Enter mode: Shift+Enter inserts a newline", { shiftKey: true }, { enterSendMode: "enter", isMobile: true }, "native"],
    ["mobile Enter mode: composition keeps its Enter", {}, { enterSendMode: "enter", isMobile: true, isComposingRef: { current: true } }, "native"],
    ["mobile Enter mode: composition grace blocks sending", {}, { enterSendMode: "enter", isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["mobile Enter mode: Enter picks a file", {}, { enterSendMode: "enter", isMobile: true, atMenuOpen: true, atQuery: {} }, "file"],
    ["mobile Enter mode: Enter picks from history", {}, { enterSendMode: "enter", isMobile: true, historyMenuOpen: true }, "history"],
    ["mobile Enter mode: Enter sends an exact slash command", {}, { enterSendMode: "enter", isMobile: true, isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "send"],
    // An extension's dialog hides the menus (#1678): Enter must not pick from one the user cannot see.
    ["an open extension dialog hides slash completion", {}, { isStreaming: false, extensionUiOpen: true, slashMenuOpen: true, slashQuery: "help" }, "send"],
    ["an open extension dialog hides file completion", {}, { isStreaming: false, extensionUiOpen: true, atMenuOpen: true, atQuery: {} }, "send"],
    ["an open extension dialog hides history selection", {}, { isStreaming: false, extensionUiOpen: true, historyMenuOpen: true }, "send"],
  ];
  for (const [name, keys, state, expected] of cases) {
    let action = "native";
    const effectiveState = { ...state };
    effectiveState.enterSendMode = effectiveEnterSendMode(effectiveState.enterSendMode ?? "unset", effectiveState.isMobile ?? false);
    const handler = script.runInNewContext({
      Date: { now: () => 1000 },
      COMPOSITION_END_ENTER_GRACE_MS: 100,
      isMobile: false, isStreaming: true, enterSendMode: "unset",
      isComposingRef: { current: false }, lastCompositionEndAtRef: { current: 0 },
      textareaRef: { current: null },
      extensionUiOpen: false,
      activeInputPalette: null, slashCommandsLoading: false,
      isInterruptKey: () => false, onAbort() { action = "abort"; },
      onScrollTranscript(direction) { action = direction; },
      argumentCompletions: [], argumentCompletionIndex: 0, applyArgumentCompletion() {},
      argumentCompletionOwnsEscape: () => false,
      argumentCompletionSuppressedRef: { current: null },
      onGetArgumentCompletions: undefined, slashCommands: [], invalidateArgumentCompletion() {},
      findArgumentCompletionTarget: () => null,
      hashMenuOpen: false, hashQuery: null, hashMatches: [], hashActiveIndex: 0, applyHashCompletion() {}, setHashMenuOpen() {},
      historyMenuOpen: false, inputHistory: ["previous"], historyActiveIndex: 0,
      slashMenuOpen: false, slashQuery: null, displayedSlashCommands: [{}], slashActiveIndex: 0,
      atMenuOpen: false, atQuery: null, atMatches: [{}], atActiveIndex: 0,
      onQueuedSubmit() {},
      sendQueued(mode) { action = mode; }, handleSend() { action = "send"; },
      applySlashCommand() { action = "slash"; },
      submitsSlashCommandOnEnter, value: "", setSlashMenuOpen() {},
      applyAtCompletion() { action = "file"; },
      setAtMenuOpen() { action = "closeFile"; },
      applyHistoryInput() { action = "history"; },
      ...effectiveState,
    });
    handler({
      key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      currentTarget: { value: "" },
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault() { action = "prevented"; },
      ...keys,
    });
    assert.equal(action, expected, name);
  }
});

test("pasting files keeps image fallback and sends only documents through the attachment path", async () => {
  const source = ts.createSourceFile("ChatInput.tsx", await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const callback = findInitializer(source, "handlePaste").arguments[0].getText(source);
  const script = new Script(ts.transpileModule(`(${callback})`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText);
  const calls = [];
  const target = {
    compact: false,
    processImageFiles(files, options) { calls.push([files[0].name, options.clipboardFallback]); },
    onAttachFiles(files) { calls.push(files.map(f => f.name).join(",")); },
  };
  const event = { preventDefault() { calls.push("handled"); }, clipboardData: { items: [
    { kind: "string", type: "text/plain" },
    ...[new File([], "photo", { type: "image/png" }), new File([], "notes.pdf"), null]
      .map((file) => ({ kind: "file", getAsFile: () => file })),
  ] } };
  script.runInNewContext(target)(event);
  script.runInNewContext({ ...target, compact: true })(event);
  assert.deepEqual(calls, ["handled", ["photo", true], "notes.pdf"]);
});

test("file mention insertion uses one native undoable edit", () => {
  const originalDocument = globalThis.document;
  const calls = [];
  const textarea = {
    value: '@"my/"',
    selectionStart: 5,
    selectionEnd: 5,
    focus() { calls.push(["focus"]); },
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
      calls.push(["selection", start, end]);
    },
  };
  globalThis.document = {
    execCommand(command, _showUi, text = "") {
      calls.push(["command", command, text]);
      if (command === "delete") {
        textarea.value = textarea.value.slice(0, --textarea.selectionStart) + textarea.value.slice(textarea.selectionEnd);
        textarea.selectionEnd = textarea.selectionStart;
      } else if (command === "insertText") {
        textarea.value = textarea.value.slice(0, textarea.selectionStart) + text + textarea.value.slice(textarea.selectionEnd);
        textarea.selectionStart += text.length;
        textarea.selectionEnd = textarea.selectionStart;
      } else if (command === "forwardDelete") {
        textarea.value = textarea.value.slice(0, textarea.selectionStart) + textarea.value.slice(textarea.selectionStart + 1);
      }
      return true;
    },
  };

  try {
    replaceTextareaRange(textarea, 0, 6, '@"my dir/"', 9);
    assert.equal(textarea.value, '@"my dir/"');
    assert.deepEqual(calls, [
      ["focus"],
      ...Array.from({ length: 5 }, () => ["command", "delete", ""]),
      ["command", "insertText", '@"my dir/"'],
      ["command", "forwardDelete", ""],
      ["selection", 9, 9],
    ]);

    calls.length = 0;
    Object.assign(textarea, { value: "hello selected", selectionStart: 6, selectionEnd: 14 });
    replaceTextareaRange(textarea, 6, 14, "@file ");
    assert.equal(textarea.value, "hello @file ");
    assert.deepEqual(calls, [
      ["focus"],
      ["selection", 6, 14],
      ["command", "insertText", "@file "],
    ]);

    const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
    assert.match(source, /insertText\(text: string\)[\s\S]*?replaceTextareaRange\(ta, start, end, sep \+ text\)/);
    assert.match(source, /const applyAtCompletion[\s\S]*?replaceTextareaRange\(ta, atQuery\.start, replaceEnd, insert\.text, insert\.cursorOffset\)/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("file mention insertion falls back to a plain edit when execCommand refuses", () => {
  const originalDocument = globalThis.document;
  const events = [];
  const textarea = {
    value: "AAA @re BBB",
    selectionStart: 7,
    selectionEnd: 7,
    focus() {},
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    setRangeText(text, start, end, mode) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      if (mode === "end") this.selectionStart = this.selectionEnd = start + text.length;
    },
    dispatchEvent(event) { events.push([event.type, event.bubbles]); return true; },
  };
  globalThis.document = { execCommand: () => false };

  try {
    replaceTextareaRange(textarea, 4, 7, "@readme.md ");
    assert.equal(textarea.value, "AAA @readme.md  BBB");
    assert.equal(textarea.selectionStart, 15);
    assert.deepEqual(events, [["input", true]]);

    events.length = 0;
    Object.assign(textarea, { value: "hello selected", selectionStart: 6, selectionEnd: 14 });
    replaceTextareaRange(textarea, 6, 14, "@file ");
    assert.equal(textarea.value, "hello @file ");
    assert.deepEqual(events, [["input", true]]);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("shows the follow-up shortcut in the button tooltip", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, onQueuedSubmit: async () => true, isStreaming: true,
      modelState: emptyModelState, modelActions: emptyModelActions,
    })),
  );

  assert.match(html, /title="Queue this message after the agent finishes \(Alt\/Option\+Enter\)"/);
  assert.match(html, /aria-keyshortcuts="Alt\+Enter"/);
});

test("压缩中的提交按钮显示成「后续消息」", () => {
  // 压缩中没有当前这一轮可以插进去，消息只会排到压缩结束再发：主按钮按「后续消息」显示，
  // 提交路径不变。断言用图标、不用文案：这层行为与界面语言无关。
  const render = (props) => renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: false,
      modelState: emptyModelState, modelActions: emptyModelActions,
      ...props,
    })),
  );
  const sendIcon = /points="7.5 3 12 7 7.5 11"/;
  const followUpIcon = /points="2.5 3.5 5 1 7.5 3.5"/;
  const steerIcon = /d="M5 1 L9 5 L5 9"/;
  const stopIcon = /width="7" height="7" rx="1.5"/;

  const compacting = render({ isCompacting: true });
  assert.match(compacting, followUpIcon);
  assert.doesNotMatch(compacting, sendIcon, "压缩中不该再显示成发送");
  // 压缩中没有回合可插队、也没有可停的一轮：引导与 Stop 都不在这里（停止压缩在工具条上）。
  assert.doesNotMatch(compacting, steerIcon);
  assert.doesNotMatch(compacting, stopIcon);

  // 空闲仍然只有普通发送。
  const idle = render({});
  assert.match(idle, sendIcon);
  assert.doesNotMatch(idle, followUpIcon);

  // 运行中照旧是引导 / 后续 / 停止三件套。
  const running = render({ isStreaming: true, onQueuedSubmit: async () => true });
  assert.match(running, steerIcon);
  assert.match(running, followUpIcon);
  assert.match(running, stopIcon);
});

test("ignores a pointer click that reaches Stop's slot just as the run ends", () => {
  assert.equal(isRunEndStrayClick(1, 0), true);
  assert.equal(isRunEndStrayClick(2, RUN_END_CLICK_GUARD_MS - 1), true);
  assert.equal(isRunEndStrayClick(1, RUN_END_CLICK_GUARD_MS), false);
  assert.equal(isRunEndStrayClick(1, Number.POSITIVE_INFINITY), false, "no run has ended yet");
  assert.equal(isRunEndStrayClick(0, 0), false, "Enter/Space on a focused button is never a stray click");
  assert.ok(RUN_END_CLICK_GUARD_MS <= 700, "a deliberate click after a run must not wait noticeably");

  // Stop 与 Compact 共用声音开关左侧的位置，双击 Stop 的第二击会在运行结束后落到 Compact 上（#1131）。
  const hook = readFileSync(new URL("../lib/run-end-click.ts", import.meta.url), "utf8");
  const controls = readFileSync(new URL("./InputControls.tsx", import.meta.url), "utf8");
  assert.match(hook, /useLayoutEffect\(\(\) => \{\s*if \(!isStreaming\) return;\s*return \(\) => \{ runEndedAtRef\.current = performance\.now\(\); \};\s*\}, \[isStreaming\]\);/);
  assert.match(controls, /const isStrayClick = useRunEndStrayClick\(isStreaming\);/);
  assert.match(controls, /onClick=\{isCompacting \? onAbortCompaction : \(event\) => \{ if \(!isStrayClick\(event\)\) onCompact\?\.\(\); \}\}/);
  // 运行中控件禁用，误触判断排在禁用之后（disabled 时直接返回）；只读菜单打开前先补读一次名单。
  assert.match(controls, /if \(disabled \|\| isStrayClick\(event\)\) return;[\s\S]{0,300}?if \(locked && !toolDropdownOpen\) onRefreshTools\?\.\(\);[\s\S]{0,80}?setToolDropdownOpen\(\(open\) => !open\);/);
  assert.match(controls, /onClick=\{onAbort\}/, "Stop itself is never delayed");
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelErrorBanner, {
        error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelErrorBanner, { error: null })),
    ),
    "",
  );
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelScopeWarningBanner, {
        warnings: ['No models match pattern "ghost-gateway/*"'],
      }),
    ),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelScopeWarningBanner, { warnings: [] })),
    ),
    "",
  );
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        modelState: { ...emptyModelState, error: "Invalid models.json schema" },
        modelActions: { changeModel() {} },
        isStreaming: false,
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("renders the compact composer with the standard Send button and no session controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        compact: true,
        modelState: emptyModelState,
        modelActions: emptyModelActions,
      }),
    ),
  );

  assert.match(html, /<textarea/);
  assert.match(html, />Send<\/button>/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /type="file"|Attach files|Change tool preset/);
});

test("引用会话的 chip 把工具条从悬浮状态推回正常行", () => {
  const draftKey = "new:/tmp/session-reference-float";
  const render = (references) => {
    if (references) setDraft(draftKey, { value: "", images: [], references });
    else clearDraft(draftKey);
    return renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, isStreaming: false, draftKey,
        modelState: emptyModelState, modelActions: emptyModelActions,
      })),
    );
  };

  try {
    // 输入框上方没有东西时工具条浮在消息区里：行高 0、内容绝对定位，不占整行白底。
    assert.match(render(null), /composer-top-row--floating/);
    // 引用 chip 占掉这一行后必须回到正常行，否则两侧胶囊会被 chip 压住。
    const html = render([{ id: "01a24f88-924c-738f-951e-cbb2d84fa826", title: "被引用的会话" }]);
    assert.match(html, /被引用的会话/);
    assert.doesNotMatch(html, /composer-top-row--floating/);
  } finally {
    clearDraft(draftKey);
  }
});

test("重试错误提示出现时工具条正常占位，结束重试后恢复悬浮", () => {
  const errorMessage = "HTTP 503: No available channel for model gemini-4-neon under group default";
  const render = (retryInfo) => renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: true,
      modelState: emptyModelState, modelActions: emptyModelActions,
      retryInfo,
    })),
  );

  const retrying = render({ attempt: 1, maxAttempts: 3, errorMessage });
  assert.ok(retrying.includes(errorMessage), "保留服务端的错误详情");
  assert.match(retrying, /class="composer-top-row"/);
  assert.doesNotMatch(retrying, /composer-top-row--floating/);
  assert.match(render(null), /composer-top-row--floating/);
});

test("the attach button always takes any file (#1101)", () => {
  const render = (props) => renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: false, modelState: emptyModelState, modelActions: emptyModelActions, ...props,
    })),
  );
  const fileInput = (html) => html.match(/<input[^>]*type="file"[^>]*>/)?.[0] ?? "";

  const html = render({ onAttachFiles() {} });
  assert.match(html, /title="Attach files"/);
  assert.match(fileInput(html), /multiple=""/);
  // No accept list and no capture: phones offer files, the photo library and the camera.
  assert.doesNotMatch(fileInput(html), /accept=|capture=/);

  // 没有上传回调时也照样能选文件：`accept="image/*"` 会让安卓只给出相机/相册。
  assert.doesNotMatch(fileInput(render({})), /accept=|capture=/);
});

test("filters model options by name and id", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  // 也匹配提供商 id 和 provider/modelId（#1308）。
  assert.deepEqual(filterModelOptions(options, "OpenAI"), [options[2]]);
  assert.deepEqual(filterModelOptions(options, "anthropic/claude"), [options[1]]);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        modelState: emptyModelState,
        modelActions: emptyModelActions,
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("运行期间允许添加图片，仍校验附件大小和数量", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const processImageSource = source.slice(
    source.indexOf("const processImageFiles = useCallback"),
    source.indexOf("const removeImage = useCallback"),
  );
  const fileInputSource = source.slice(
    source.indexOf('id="chat-attach-input"'),
    source.indexOf("onChange=", source.indexOf('id="chat-attach-input"')),
  );

  assert.doesNotMatch(processImageSource, /isStreaming/);
  assert.doesNotMatch(fileInputSource, /disabled=\{isStreaming\}/);
  assert.match(processImageSource, /file\.size > MAX_ATTACHED_IMAGE_BYTES/);
  assert.match(processImageSource, /chat\.imageAttachmentTooLarge/);
  assert.match(processImageSource, /chat\.imageAttachmentLimit/);
  assert.match(source, /role="alert"[\s\S]*?imageAttachmentError/);
});

test("offers the built-in clone command", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /name: "clone", description: "chat\.commandClone"/);
});

test("renders the worktree selector only for a new session", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        modelState: emptyModelState,
        modelActions: emptyModelActions,
        isStreaming: false,
        cwd: "/repo",
        newSessionCwd: "/repo-wt",
        newSessionWorktrees: [
          { path: "/repo", branch: "main", upstreamBranch: "fork/main", upstreamDisplayBranch: "sleepinginsummer/main", isMain: true },
          { path: "/repo-wt", branch: "feature/test", isMain: false },
        ],
      }),
    ),
  );
  assert.match(html, /composer-context-pill/);
  assert.match(html, /Select worktree/);
  assert.match(html, /Switch Git branch/);
  assert.match(html, /feature\/test/);
  assert.match(html, /repo-wt/);
  assert.doesNotMatch(html, /主分支/);
});

const thinkingBaseProps = {
  onSend() {}, onAbort() {}, isStreaming: false,
  modelState: { ...emptyModelState, thinkingLevel: "high" },
  modelActions: { changeModel() {}, changeThinkingLevel() {} },
};

test("streaming shows read-only thinking badge before Stop", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { ...thinkingBaseProps, isStreaming: true })),
  );
  const badgeIndex = html.indexOf(">high</span>");
  assert.ok(badgeIndex > -1, "badge should show current thinking level");
  const stopIndex = html.indexOf(">Stop<");
  assert.ok(stopIndex > -1, "stop button should render");
  assert.ok(stopIndex > badgeIndex, "badge should appear before stop button");
  const badgeOpen = html.lastIndexOf("<div", badgeIndex);
  const beforeBadge = html.slice(Math.max(0, badgeOpen - 200), badgeOpen);
  assert.ok(!beforeBadge.includes("cursor:pointer"), "badge should not be clickable");
});

test("streaming Fast 会话在思考强度徽标中显示组合状态", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, {
        ...thinkingBaseProps,
        isStreaming: true,
        modelState: { ...thinkingBaseProps.modelState, thinkingLevel: "low", fastEnabled: true, fastAvailable: true },
      })),
  );
  assert.match(html, />low \+ Fast<\/span>/);
});

test("idle renders the interactive thinking button instead of the badge", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, thinkingBaseProps)),
  );
  assert.ok(html.includes('aria-label="Change reasoning level"'), "idle thinking button has aria-label");
  assert.ok(!html.includes(">Stop<"), "no stop button when idle");
});

test("Fast 开关通过模型视图状态与动作渲染", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, {
        ...thinkingBaseProps,
        modelState: { ...thinkingBaseProps.modelState, fastAvailable: true, fastEnabled: true },
        modelActions: { ...thinkingBaseProps.modelActions, changeFastEnabled() {} },
      })),
  );
  assert.match(html, /role="switch"/);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, />Fast</);
});

test("streaming badge shows the mapped level label when thinkingLevelMap is set", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, {
        ...thinkingBaseProps,
        isStreaming: true,
        modelState: { ...thinkingBaseProps.modelState, thinkingLevelMap: { high: "claude thinking" } },
      })),
  );
  assert.ok(html.includes(">claude thinking</span>"), "badge should show mapped label");
});

test("streaming without thinkingLevel hides the badge but keeps Stop", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { ...thinkingBaseProps, isStreaming: true, modelState: { ...thinkingBaseProps.modelState, thinkingLevel: undefined } })),
  );
  assert.ok(!html.includes(">high</span>"), "no badge when thinkingLevel is undefined");
  assert.ok(html.includes(">Stop<"), "stop button still renders");
});

test("clearing an accepted new-session prompt cannot restore its draft", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const clearInputSource = source.slice(
    source.indexOf("const clearInput = useCallback"),
    source.indexOf("useEffect(() =>", source.indexOf("const clearInput = useCallback")),
  );
  const persistStart = source.indexOf("// 发送清空或切换草稿 key 时");
  const persistDraftSource = source.slice(
    persistStart,
    source.indexOf("useEffect(() =>", persistStart + 1),
  );

  assert.match(clearInputSource, /valueRef\.current = "";[\s\S]*?setValue\(""\)/);
  assert.match(clearInputSource, /textareaRef\.current\.value = ""/);
  assert.match(clearInputSource, /clearImages\(revokeImages\)/);
  assert.match(source, /attachedImagesRef\.current = next;\s*setAttachedImagesState\(next\);/);
  assert.doesNotMatch(source, /attachedImagesRef\.current = attachedImages;/);
  assert.match(persistDraftSource, /draftKeyRef\.current !== draftKey \|\| valueRef\.current !== value/);
});

test("运行中消息发送即清空，只有明确未受理才放回输入框", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const queuedSource = source.slice(
    source.indexOf("const sendQueued = useCallback"),
    source.indexOf("const getNextSlashIndex", source.indexOf("const sendQueued = useCallback")),
  );

  assert.match(queuedSource, /queuedSubmitPendingRef\.current\) return/);
  assert.match(queuedSource, /queuedSubmitPendingRef\.current = true/);
  assert.match(queuedSource, /const submittedImages = \[\.\.\.attachedImages\]/);
  // 与服务端回执解耦：清空发生在提交时，失败由 submitOptimistically 连附件一起放回
  // (lib/optimistic-input-submission.ts，其测试覆盖回滚与「等待期间又输入」的合并)。
  assert.match(queuedSource, /await submitOptimistically\(/);
  assert.match(queuedSource, /onQueuedSubmit\(\s*msg,/);
  assert.match(queuedSource, /submittedImages\.length \? submittedImages : undefined/);
  // 旧的「等 ACK 再清空」令牌已移除：命令跑几分钟时它会一直占着输入框。
  assert.doesNotMatch(queuedSource, /queuedSubmitTokenRef/);
  assert.doesNotMatch(queuedSource, /clearInput\(\)/);
  assert.match(source, /readOnly=\{queuedSubmitPending\}/);
});

test("modelSupportsImageInput warns only when modality info is known and lacks image", () => {
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "ollama", input: ["text"] },
    { id: "vision", name: "Vision", provider: "anthropic", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom", input: undefined },
  ];

  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, modelList), false);
  assert.equal(modelSupportsImageInput({ provider: "anthropic", modelId: "vision" }, modelList), true);
  // Unknown modality info never blocks the user.
  assert.equal(modelSupportsImageInput({ provider: "custom", modelId: "unknown" }, modelList), true);
  // Model missing from the list is treated as unknown.
  assert.equal(modelSupportsImageInput({ provider: "x", modelId: "missing" }, modelList), true);
  assert.equal(modelSupportsImageInput(null, modelList), true);
  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, undefined), true);
});

test("renders image warnings for known text-only defaults without an explicit model selection", () => {
  const draftKey = "new:/tmp/image-warning-default";
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "custom", input: ["text"] },
    { id: "vision", name: "Vision", provider: "custom", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom" },
  ];
  setDraft(draftKey, {
    value: "Describe this image",
    images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
  });

  try {
    for (const [modelId, warningExpected] of [["text-only", true], ["vision", false], ["unknown", false], [null, false]]) {
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(ChatInput, {
            onSend() {},
            onAbort() {},
            isStreaming: false,
            modelState: {
              ...emptyModelState,
              model: modelId ? { provider: "custom", modelId } : null,
              isAutoModelSelection: true,
              list: modelList.map((entry) => ({ ...entry, fastAvailable: false })),
            },
            modelActions: emptyModelActions,
            draftKey,
          }),
        ),
      );

      assert.match(html, /<img/);
      assert.equal(html.includes("Images may not be sent"), warningExpected, `default model: ${modelId}`);
      if (warningExpected) {
        assert.match(html, /The selected model \(Text Only\) does not support image input/);
        assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
      }
    }
  } finally {
    clearDraft(draftKey);
  }
});

test("队列为带图和纯图片消息展示图片数量标识，不展示图片数据", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: true,
      modelState: emptyModelState, modelActions: emptyModelActions,
      queuedMessages: {
        steering: [{ text: "检查附件", images: [{ data: "dGVzdA==", mimeType: "image/png" }] }],
        followUp: [{ text: "", images: [
          { data: "dGVzdA==", mimeType: "image/png" },
          { data: "b3RoZXI=", mimeType: "image/png" },
        ] }],
      },
    })),
  );
  assert.match(html, /检查附件/);
  assert.match(html, /Images ×1/);
  assert.match(html, /Images ×2/);
  assert.doesNotMatch(html, /dGVzdA==|b3RoZXI=/);
});

test("多条队列移回的图片在草稿恢复时不被单次上传数量限制截断", () => {
  const key = "queue-recall-many-images";
  setDraft(key, {
    value: "移回的队列",
    images: Array.from({ length: 11 }, () => ({ data: "dGVzdA==", mimeType: "image/png" })),
  });
  try {
    const html = renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, isStreaming: false, draftKey: key,
        modelState: emptyModelState, modelActions: emptyModelActions,
      })),
    );
    assert.equal((html.match(/data:image\/png;base64,dGVzdA==/g) ?? []).length, 11);
  } finally {
    clearDraft(key);
  }
});

test("移回入口恢复完整图片预览并保留现有附件和草稿", async () => {
  const { prependSubmittedInput } = await jiti.import("../lib/optimistic-input-submission.ts");
  const inputSource = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // 执行实际的移回入口和它复用的提交恢复逻辑。
  function findCallback(node, name) {
    if (
      ts.isVariableDeclaration(node)
      && node.name.getText(inputSource) === name
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(inputSource) === "useCallback"
    ) return node.initializer.arguments[0];
    return ts.forEachChild(node, (child) => findCallback(child, name));
  }
  const callback = new Script(ts.transpileModule(`
    const restoreSubmittedInput = ${findCallback(inputSource, "restoreSubmittedInput").getText(inputSource)};
    (${findCallback(inputSource, "prependDraft").getText(inputSource)});
  `, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const existing = { data: "b3RoZXI=", mimeType: "image/png", previewUrl: "blob:existing" };
  const existingReference = { id: "existing-ref", title: "已有引用" };
  const valueRef = { current: "当前文字" };
  const attachedImagesRef = { current: [existing] };
  const attachedReferencesRef = { current: [existingReference] };
  let persisted;
  const prepend = callback.runInNewContext({
    // 两次失败可能在 React 提交前连续到达，输入框 DOM 此时还是旧内容。
    textareaRef: { current: { value: "当前文字", focus() {}, setSelectionRange() {} } }, valueRef, attachedImagesRef,
    textAttachmentRef: { current: "TXT 附件" }, draftKeyRef: { current: "test-session" },
    attachedReferencesRef, setAttachedReferences(references) { attachedReferencesRef.current = references; },
    prependSubmittedInput,
    imageToDraftImage: ({ data, mimeType }) => ({ data, mimeType }),
    draftImageToAttachedImage: (image) => ({ ...image, previewUrl: `data:${image.mimeType};base64,${image.data}` }),
    setValue() {}, setAttachedImages(images) { attachedImagesRef.current = images; }, setAtQuery() {},
    setTextAttachment() {},
    setDraft: (key, draft) => { persisted = { key, draft }; },
    requestAnimationFrame: (callback) => callback(),
    autoGrowTextarea() {},
    scrollTextareaCaretIntoView() {},
  });
  prepend({ value: "排队文字", images: [{ data: "dGVzdA==", mimeType: "image/png" }], references: [{ id: "new-ref", title: "新引用" }] });
  assert.equal(valueRef.current, "排队文字\n\n当前文字");
  assert.equal(attachedImagesRef.current.length, 2);
  assert.equal(attachedImagesRef.current[0].previewUrl, "data:image/png;base64,dGVzdA==");
  assert.equal(attachedImagesRef.current[1], existing);
  assert.deepEqual(attachedReferencesRef.current.map(({ id }) => id), ["new-ref", "existing-ref"]);
  assert.equal(persisted.key, "test-session");
  assert.equal(persisted.draft.images.length, 2);
  assert.equal(persisted.draft.textAttachment, "TXT 附件");
  assert.deepEqual(persisted.draft.references.map(({ id }) => id), ["new-ref", "existing-ref"]);
  prepend({ value: "更早的提交", images: [], textAttachment: "恢复的附件" });
  assert.equal(persisted.draft.value, "更早的提交\n\n排队文字\n\n当前文字");
  assert.equal(persisted.draft.textAttachment, "恢复的附件\n\nTXT 附件");
});

test("a compact error can be dismissed when the composer is given a handler", () => {
  const render = (props) => renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        modelState: emptyModelState,
        modelActions: emptyModelActions,
        compactError: "Nothing to compact (session too small)",
        ...props,
      })),
  );

  assert.match(render({ onDismissCompactError() {} }), /aria-label="Dismiss compaction error"/);
  assert.doesNotMatch(render({}), /Dismiss compaction error/);
});

test("the attach button hands every picked file to the chat, or only images without a handler", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  // 隐藏的 file input 不设 accept：只要设成 image/*，安卓选择器里就只有相机与相册。
  const input = source.slice(source.indexOf('id="chat-attach-input"'), source.indexOf("onChange={handleFilePick}"));
  assert.doesNotMatch(input, /accept=/);
  assert.match(source, /onChange=\{handleFilePick\}/);
  assert.match(source, /if \(onAttachFiles\) onAttachFiles\(files\);\s*else void processImageFiles\(files\);/);
});

test("a capped composer keeps its scroll while it regrows, so a caret at the end stays visible", () => {
  // As a browser does: an "auto" height fits the whole text, which clamps
  // scrollTop to 0.
  const fake = (value, scrollHeight, clientHeight) => {
    let height = "";
    const ta = {
      value,
      style: {
        overflowY: "",
        get height() { return height; },
        set height(next) { height = next; if (next === "auto") ta.scrollTop = 0; },
      },
      scrollTop: 40,
      get scrollHeight() { return scrollHeight; },
      clientHeight,
    };
    return ta;
  };

  const tall = fake("lots of lines", 320, 24);
  autoGrowTextarea(tall);
  assert.equal(tall.style.height, "200px");
  assert.equal(tall.scrollTop, 40, "the auto-height reset does not leave the box scrolled back to the top");
});

test("输入框上限取解析后的 max-height：高视口 30%，最低 200px（#1964）", () => {
  // 与 pi TUI 编辑器一致，最多长到视口高度的 30%；没有窗口或 max-height 不是具体长度时退回 200px。
  const fake = (scrollHeight, maxHeight) => ({
    value: "a long draft",
    style: { height: "", overflowY: "" },
    scrollTop: 0,
    get scrollHeight() { return scrollHeight; },
    clientHeight: 24,
    ownerDocument: maxHeight === undefined ? undefined : { defaultView: { getComputedStyle: () => ({ maxHeight }) } },
  });

  const tallWindow = fake(800, "294px");
  autoGrowTextarea(tallWindow);
  assert.equal(tallWindow.style.height, "294px", "981px 高的视口允许输入框长到 294px");

  const shortText = fake(120, "294px");
  autoGrowTextarea(shortText);
  assert.equal(shortText.style.height, "120px", "没到上限的文本仍按自身高度撑开");

  const noWindow = fake(800);
  autoGrowTextarea(noWindow);
  assert.equal(noWindow.style.height, "200px");

  const unresolved = fake(800, "none");
  autoGrowTextarea(unresolved);
  assert.equal(unresolved.style.height, "200px");
});

test("a programmatic caret at the end scrolls an overflowing box to its bottom, a mid-text caret does not", () => {
  const fake = (value, selectionEnd, scrollHeight) => ({
    value,
    selectionEnd,
    scrollTop: 0,
    get scrollHeight() { return scrollHeight; },
  });

  const atEnd = fake("many\nlines", 10, 320);
  scrollTextareaCaretIntoView(atEnd);
  assert.equal(atEnd.scrollTop, 320, "a caret at the very end scrolls to the bottom");

  const mid = fake("many\nlines", 3, 320);
  scrollTextareaCaretIntoView(mid);
  assert.equal(mid.scrollTop, 0, "a mid-text caret leaves the scroll alone");
});

test("a recall delivered after the composer mounted lands in the input", async () => {
  const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");

  // 取回请求往返期间用户切走再切回：输入框已经挂载并读过草稿，迟到的结果只能靠订阅送进来，
  // 否则下一次编辑会把本地内容写回同一个键，服务端已清除的消息就丢了。
  assert.match(source, /subscribeRecalledDraft\(draftKey, \(draft\) => \{/);
  assert.match(source, /if \(draftKeyRef\.current !== draftKey\) return;\s*prependDraft\(draft\);/);
  // 投递落在读完初始草稿之后、订阅生效之前时不会补发：订阅前先用恢复标记补收一次，
  // 否则首次写回会覆盖刚取回的正文与附件。
  assert.match(source, /if \(firstMount && recallRevision\(draftKey\) !== initialRecallRevisionRef\.current\) \{/);
  // 补收之后这一帧的渲染值还是旧的：附件同样要按引用判一次，别拿旧值写回去。
  assert.match(source, /\|\| attachedImagesRef\.current !== attachedImages\) return;/);
  assert.match(source, /adoptStoredDraft\(draftKey\);/);
  assert.match(source, /const prependDraft = useCallback\(\(draft: ChatDraft\) => \{/);
});
