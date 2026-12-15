import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { CompactionSummaryDetails, MessageView, ThinkingBlock, formatToolDuration, getTokenEstimateText, getToolCallInputText, replaceUserMessageText, customMessagePreview } = await jiti.import("./MessageView.tsx");
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);
const { StreamingReply } = await jiti.import("./StreamingReply.tsx");
const { createStreamingStore } = await jiti.import("../lib/streaming-message.ts");
const { splitFinalAssistantBlocks } = await jiti.import("../lib/message-display.ts");
const { clearExpandedToolCalls, setToolCallExpanded } = await jiti.import("../lib/tool-call-expansion.ts");
const source = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
const { buildReferenceBlock } = await jiti.import("../lib/session-reference.ts");
const { sessionToMarkdown } = await jiti.import("../lib/session-markdown.ts");

function renderMessage(message, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, { message, ...props }),
    ),
  );
}

test("模型名悬停才出现，时间常驻在页脚右下角", () => {
  const timestamp = Date.now();
  const html = renderMessage({ role: "assistant", provider: "openai", model: "gpt-test", timestamp, content: [{ type: "text", text: "done" }], usage: { input: 1200, output: 34, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }, { showTimestamp: true });
  assert.match(html, /class="usage-numbers"/);
  assert.match(html, /1\.2k/);
  // 模型名不再单独占一行：它挪到页脚，由 CSS 在悬停/聚焦时显现。
  assert.doesNotMatch(html, /data-model-line/);
  assert.match(html, /class="model-name"/);
  assert.match(html, /openai\/gpt-test/);
  assert.ok(html.indexOf('class="model-name"') > html.indexOf("done"), "模型名在回答下方，和用量同一行");
  // 时间固定在页脚最右，排在动作后面。
  assert.match(html, /class="message-time"/);
  assert.ok(html.indexOf('class="message-time"') > html.indexOf('data-message-actions'), "时间排在页脚最右");
  assert.match(html, /margin-left:auto/);
  // 窄屏（320–390px）放不下整行时页脚可以换行，时间不参与收缩：被 overflow-x:hidden 裁掉的正是它。
  assert.match(html, /display:flex;flex-wrap:wrap[^"]*margin-top:4px/, "页脚行允许换行");
  assert.match(html, /class="usage-numbers" style="display:flex;flex-wrap:wrap/, "用量数字可换行，才能收缩");
  assert.match(html, /class="message-time" style="[^"]*flex-shrink:0/, "时间不收缩");
});
test("流式输出的模型名与速度一起常驻，结束后恢复普通页脚", () => {
  const message = { role: "assistant", provider: "openai", model: "gpt-test", content: [{ type: "text", text: "正在输出" }] };
  assert.match(renderMessage(message, { isStreaming: true }), /class="model-name is-streaming"/);
  assert.match(renderMessage(message), /class="model-name"/);
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.ok(css.includes(".assistant-message .model-name.is-streaming {\n  display: inline !important;\n  opacity: 1;"));
});

test("同轮后续消息可以不画模型行与页脚，间距收紧到 8px", () => {
  const message = { role: "assistant", provider: "openai", model: "gpt-test", content: [{ type: "text", text: "接着做" }], usage: { input: 1200, output: 34, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } };
  const full = renderMessage(message);
  assert.match(full, /class="model-name"/);
  assert.match(full, /data-message-actions/);

  const quiet = renderMessage(message, { showModelLine: false, showFooter: false, tightGap: true });
  assert.doesNotMatch(quiet, /class="model-name"/, "过程消息不重复画模型名");
  assert.doesNotMatch(quiet, /data-message-actions/, "页脚只在回合末尾出现");
  assert.doesNotMatch(quiet, /usage-numbers/, "用量跟着页脚一起移到回合末尾");
  assert.match(quiet, /margin-bottom:8px/, "同轮相邻消息之间是 8px");
  assert.doesNotMatch(full, /margin-bottom:8px/);
});

test("后台命令与 review 默认显示事件条，外部展开时才渲染原始报告", () => {
  const message = { role: "custom", customType: "session-review-report", display: true, content: "unique review content", timestamp: Date.now() };
  const collapsed = renderMessage(message);
  assert.match(collapsed, /class="task-return-row"/);
  assert.match(collapsed, /review/);
  assert.ok(!collapsed.includes("unique review content"));
  const expanded = renderMessage(message, { taskReturnExpanded: true, onToggleTaskReturn() {} });
  assert.ok(expanded.includes("unique review content"));
  assert.match(expanded, /aria-expanded="true"/);
});

test("真实用户消息组件保留引用长度边界，再归一化 CRLF 与独立 CR", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  for (const ending of ["\r\n", "\r", "\n"]) {
    const transcript = sessionToMarkdown([{ type: "message", id: "source", parentId: null,
      message: { role: "user", content: `引用第一行${ending}引用第二行` } }], "source");
    const raw = buildReferenceBlock({ id, title: "换行引用", path: "/tmp/source.jsonl", ...transcript }, "换行引用");
    for (const content of [`之前${ending}${raw}${ending}之后`, [{ type: "text", text: raw }]]) {
      const html = renderMessage({ role: "user", content });
      assert.ok(html.includes(`href="?session=${id}"`), "必须保留可展开的引用卡片和会话链接");
      assert.ok(!html.includes("引用第一行"), "引用正文默认收起，不能泄漏到普通用户正文");
    }
    const expandedSkill = `<skill name="review" location="/skills/review/SKILL.md">${ending}References are relative to /skills/review.${ending}${ending}Review files.${ending}</skill>${ending}${ending}${raw}`;
    const html = renderMessage({ role: "user", content: expandedSkill });
    assert.ok(html.includes(`href="?session=${id}"`), "技能参数中的引用也须保留原始长度");
    assert.match(html, /Skill:[\s\S]*review/);
  }
});

test("引用里的技能示例不会参与当前用户消息的技能转换", () => {
  const id = "22222222-2222-4222-8222-222222222222";
  const raw = buildReferenceBlock({ id, title: "引用技能示例", path: "/tmp/source.jsonl", messageCount: 1, omittedMessages: 0,
    markdown: '<skill name="example" location="/tmp/SKILL.md">\n引用中的技能内容\n</skill>' }, "引用技能示例");
  const html = renderMessage({ role: "user", content: raw });
  assert.ok(html.includes(`href="?session=${id}"`));
  assert.ok(!html.includes("引用中的技能内容"));
});

test("历史回复和流式回复把会话 ID 传给本地正文图片", () => {
  const sessionId = "01a1d7e2-ba81-70dd-bc02-ce2a84d02a3b";
  const message = {
    role: "assistant",
    content: [{ type: "text", text: "![二维码](/tmp/tencent-location-login-qr.png)" }],
  };
  const store = createStreamingStore();
  store.dispatch({ type: "snapshot", message });
  const streamingHtml = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(StreamingReply, {
      store, sessionId, cwd: "/project", messageRef: { current: null }, toolResults: new Map(), modelNames: {},
    }),
  ));
  for (const html of [renderMessage(message, { sessionId, cwd: "/project" }), streamingHtml]) {
    assert.ok(html.includes('src="/api/files/tmp/tencent-location-login-qr.png?type=read&amp;sessionId=' + sessionId + '"'));
  }
});

test("a collapsed grep card shows what was searched for", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "toolCall", toolCallId: "grep-preview", toolName: "grep", input: { path: "src", pattern: "TODO" } }] });
  assert.match(html, />TODO<\/span>/);
  assert.doesNotMatch(html, />src<\/span>/);
});
test("updates a reused message when its written files change", () => {
  const props = { message: { role: "assistant", content: [] } };
  assert.equal(MessageView.compare(props, props), true);
  assert.equal(MessageView.compare(props, { ...props, writtenFiles: [{ path: "/tmp/result.txt" }] }), false);
});

test("previews the first thinking line and reveals the full text with the saved default", () => {
  const previousWindow = globalThis.window;
  try {
    for (const expanded of [false, true]) {
      globalThis.window = { localStorage: { getItem: () => String(expanded) } };
      const html = renderToStaticMarkup(React.createElement(
        I18nProvider,
        null,
        React.createElement(ThinkingBlock, {
          block: { type: "thinking", thinking: "**Independent reasoning**\n\nDetailed second line." },
          blockIndex: 2,
          duration: 3,
        }),
      ));
      assert.match(html, new RegExp(`aria-expanded="${expanded}"`));
      assert.equal((html.match(/>[^<]*Independent reasoning[^<]*</g) ?? []).length, 1);
      assert.equal(html.includes("Detailed second line."), expanded);
      assert.match(html, /aria-label="Thinking: /);
      assert.match(html, /3s/);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("运行中的思考在框内限高滚动，不再只露一行预览", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => "false" } };
  try {
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      null,
      React.createElement(ThinkingBlock, {
        block: { type: "thinking", thinking: "第一行推理\n第二行推理\n第三行推理" },
        blockIndex: 0,
        streaming: true,
        duration: 5,
      }),
    ));
    assert.match(html, /data-streaming="true"/);
    assert.match(html, /max-height:calc\(1\.5em \* 8\)/, "运行中限高 8 行，多的在框内滚动");
    assert.match(html, /overflow-y:auto/);
    assert.match(html, /第三行推理/, "折叠时也显示正文，不再只剩一行省略预览");
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, /5s/);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
test("renders long expanded thinking in pieces and short thinking as one text node (#1196)", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => "true" } };
  const contentOf = (thinking) => {
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      null,
      React.createElement(ThinkingBlock, { block: { type: "thinking", thinking }, blockIndex: 0 }),
    ));
    return html.match(/overflow-wrap:anywhere">([\s\S]*)<\/div><\/div>$/)[1];
  };
  const piecesOf = (thinking) => {
    const content = contentOf(thinking);
    const pieces = [...content.matchAll(/<div>([^<]*)<\/div>/g)].map((match) => match[1]);
    assert.equal(pieces.map((piece) => `<div>${piece}</div>`).join(""), content);
    assert.ok(pieces.length > 1);
    return pieces;
  };
  try {
    assert.equal(contentOf("First <b>line</b>\n\nSecond line."), "First &lt;b&gt;line&lt;/b&gt;\n\nSecond line.");

    // The block boundary stands in for the line break at a cut; a line with
    // no break is cut with nothing left out.
    const thinking = "Wait, let me check settings.json again.\n".repeat(2_000);
    assert.equal(piecesOf(thinking).join("\n"), thinking);
    const oneLine = "Wait, let me check settings.json again. ".repeat(2_000);
    assert.equal(piecesOf(oneLine).join(""), oneLine);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("shows deferred thinking previews without loading the full content", () => {
  const html = renderMessage({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Historical first line", deferred: true }],
  });
  assert.match(html, />Historical first line<\/span>/);
  assert.match(html, /aria-expanded="false"/);
});

test("keys an assistant message's blocks by their place, not the entry id (#1184)", () => {
  // A message of the running turn gets its entry id when the file is read again.
  // A block keyed by it remounted then: open thinking closed, a tool output's
  // scroll went back to the top. ThinkingBlock drops what it loaded for another id.
  const source = ts.createSourceFile("MessageView.tsx", readFileSync(new URL("./MessageView.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const keys = [];
  (function visit(node) {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText(source) === "BlockView") {
      const key = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === "key");
      keys.push(key?.initializer?.expression?.getText(source));
    }
    ts.forEachChild(node, visit);
  })(source);
  assert.deepEqual(keys, ["originalIndex"]);
});

test("marks only the matched text block after splitting thinking and the final answer", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "Thinking about the result" },
      { type: "text", text: "Process text" },
      { type: "toolCall", toolCallId: "read-1", toolName: "read", input: {} },
      { type: "text", text: "First answer" },
      { type: "text", text: "Matched pi-cwd-spark answer" },
    ],
  };
  const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(message);
  for (const index of [2, 4, 5]) {
    const searchBlock = message.content[index];
    for (const content of [processBlocks, answerBlocks]) {
      const html = renderMessage({ ...message, content }, { searchBlockIndex: content.indexOf(searchBlock) });
      assert.equal((html.match(/data-search-target="true"/g) ?? []).length, content.includes(searchBlock) ? 1 : 0);
      if (content.includes(searchBlock)) {
        assert.match(html, new RegExp(`data-search-target="true">(?:(?!data-message-text)[\\s\\S])*${searchBlock.text}`));
      }
    }
  }
});

test("keeps streamed tool input out of collapsed markup while counting it", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-write-1",
    toolName: "write",
    input: {},
    rawInput: '{"path":"/tmp/file","content":"secret-stream-fragment',
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { isStreaming: true });

  assert.match(html, /write/);
  assert.match(html, /Generating parameters/);
  assert.doesNotMatch(html, /secret-stream-fragment/);
  assert.equal(getToolCallInputText(block), block.rawInput);
  assert.equal(getTokenEstimateText(block), block.rawInput);
});

test("renders write tool content as readable file text", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-write-file",
    toolName: "write",
    input: { path: "src/example.ts", content: "first line\nsecond line\n" },
  };
  clearExpandedToolCalls();
  setToolCallExpanded(block.toolCallId, true);
  try {
    const html = renderMessage({
      role: "assistant",
      provider: "anthropic",
      model: "claude-test",
      content: [block],
    });

    assert.ok(html.includes("src/example.ts"));
    assert.match(html, /first line\nsecond line\n/);
    assert.doesNotMatch(html, /"content":/);
  } finally {
    clearExpandedToolCalls();
  }
});

test.skip("keeps the input JSON for a write with another argument, an empty file or streamed input", () => {
  const cases = [
    { id: "call-write-mode", input: { path: "notes.md", content: "text", mode: "append" } },
    { id: "call-write-empty", input: { path: "empty.txt", content: "" } },
    { id: "call-write-streaming", input: {}, rawInput: "{\"path\":\"a.ts\",\"content\":\"one\\ntwo" },
  ];
  for (const { id, input, rawInput } of cases) {
    const block = { type: "toolCall", toolCallId: id, toolName: "write", input, ...(rawInput === undefined ? {} : { rawInput }) };
    clearExpandedToolCalls();
    setToolCallExpanded(id, true);
    try {
      const html = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [block] });
      assert.equal(textOf(html).includes(getToolCallInputText(block)), true, id);
    } finally {
      clearExpandedToolCalls();
    }
  }
});

test("renders subagents as standard tool calls with only an extra side-panel button", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-agent-1",
    toolName: "Agent",
    input: {
      subagent_type: "Explore",
      prompt: "Find the parser",
      description: "Find parser",
    },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Parser is in lib/parser.ts" }],
    details: {
      kind: "pi-web-subagent",
      sessionId: "child-session",
      profile: "Explore",
      description: "Find parser",
      status: "completed",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, result]]),
    onOpenSubagent() {},
  });

  assert.match(html, /class="tool-call-row" data-tool-status="completed"/);
  assert.match(html, />Agent</);
  assert.match(html, />Explore</);
  assert.match(html, /aria-label="View sub-agent work in side panel"/);
  assert.doesNotMatch(html, />completed</);
  assert.doesNotMatch(html, />Find parser</);

  const ordinaryHtml = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ ...block, toolCallId: "call-extension-1", toolName: "extension_tool" }],
  }, {
    toolResults: new Map(),
    onOpenSubagent() {},
  });
  assert.doesNotMatch(ordinaryHtml, /View sub-agent work in side panel/);
});

test("工具时间显示开始时刻与 SDK 耗时，短操作不隐藏，缺失信息不猜测", () => {
  const block = { type: "toolCall", toolCallId: "call-duration-1", toolName: "bash", arguments: { command: "make" } };
  const message = { role: "assistant", provider: "anthropic", model: "claude-test", content: [block], timestamp: 1_000_000, durationMs: 4_000 };
  const header = (result) => renderMessage(message, { toolResults: new Map([[block.toolCallId, result]]) });
  const result = { role: "toolResult", toolCallId: block.toolCallId, toolName: "bash", content: [], isError: false };
  // pi 1.1 records the execution itself; the timestamps would count the model's 4 s of generation too.
  assert.match(header({ ...result, timestamp: 1_006_400, durationMs: 2_400 }), / · <\/span>2\.4s</);
  // 旧结果没有执行计时时，不拿模型请求的时间冒充工具耗时。
  assert.match(header({ ...result, timestamp: 1_006_400 }), /—<\/time> · <\/span>—</);
  assert.match(header({ ...result, timestamp: 1_006_400, durationMs: 40 }), / · <\/span>0\.0s</);

  assert.equal(formatToolDuration(400), "0.4s");
  assert.equal(formatToolDuration(59_940), "59.9s");
  assert.equal(formatToolDuration(185_000), "3m 5s");
  assert.equal(formatToolDuration(3_725_000), "1h 2m 5s");
});

const COMPLETE_SKILL_EXPANSION = `<skill name="review" location="/skills/review/SKILL.md">
References are relative to /skills/review.

Review the supplied files.
</skill>

src/main.ts`;

test("renders a provider error when the assistant message has no content", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "error",
    errorMessage: "OpenAI API error (403): <html>request forbidden</html>",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /Error: OpenAI API error \(403\)/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
});

test("renders a truncation notice for stopReason length", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "thinking", thinking: "Long reasoning chain" }],
    stopReason: "length",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /output limit was reached before an answer/i);
  assert.doesNotMatch(html, /follow-up/i);
});

test("keeps the follow-up hint when a truncated response already has text", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "text", text: "Partial answer" }],
    stopReason: "length",
  });

  assert.match(html, /Partial answer/);
  assert.match(html, /follow-up/i);
  assert.doesNotMatch(html, /Compact context/);
});

test("offers compaction on an unanswered truncation and keeps its error with the reply", () => {
  let compacted = 0;
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [],
    stopReason: "length",
  }, {
    onCompact: () => { compacted += 1; },
    compactError: "Summarization failed: generation hit the token cap",
  });

  assert.match(html, /Compact context/);
  assert.match(html, /generation hit the token cap/);
  assert.equal(compacted, 0);
  // 点击事件不能被当作压缩提示词传给 handleCompact(customInstructions)。
  const status = readFileSync(new URL("./AssistantMessageStatus.tsx", import.meta.url), "utf8");
  assert.match(status, /onClick=\{\(\) => onCompact\(\)\}/);
});

test("renders the provider error card before partial assistant content", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Partial response" }],
    stopReason: "error",
    errorMessage: "Connection closed",
  });

  assert.match(html, /Partial response/);
  assert.match(html, /Error: Connection closed/);
  assert.ok(html.indexOf("data-assistant-status") < html.indexOf("Partial response"));
});

test("a stopped reply says Stopped, never the abort error its provider's client threw", () => {
  for (const errorMessage of ["Request aborted", "This operation was aborted", "OpenAI Responses stream ended before a terminal response event"]) {
    const html = renderMessage({
      role: "assistant",
      provider: "openai",
      model: "gpt-test",
      content: [{ type: "text", text: "Partial response" }],
      stopReason: "aborted",
      errorMessage,
    });
    assert.match(html, /Partial response/);
    assert.match(html, />Stopped</);
    assert.ok(!html.includes(errorMessage), errorMessage);
  }

  // Stopped while it streamed a tool call's arguments: the call never ran, so
  // its card has no result, and the line under it says why.
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [
      { type: "text", text: "Writing the file." },
      { type: "toolCall", toolCallId: "call-stopped-write", toolName: "write", input: { path: "a.txt" } },
    ],
    stopReason: "aborted",
    errorMessage: "This operation was aborted",
  }, { toolResults: new Map() });
  assert.ok(html.indexOf(">Stopped<") < html.indexOf("a.txt"));
  assert.match(html, /data-assistant-status="aborted"/);
});

test("中止状态单独成卡放在正文前，用量数字不再包含状态文字", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "text", text: "Partial response" }],
    stopReason: "aborted",
    errorMessage: "This operation was aborted",
    usage: { input: 1200, output: 34, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  }, { turnDurationMs: 12_000 });
  assert.match(html, /class="assistant-status-card is-aborted"/);
  assert.ok(html.indexOf(">Stopped<") < html.indexOf("Partial response"));
  assert.ok(html.indexOf(">Stopped<") < html.indexOf('class="usage-numbers"'));
  assert.equal(html.split(">Stopped<").length, 2);
});

test("工具运行期间点 Stop 后，空正文的中止消息仍显示标记", () => {
  const message = {
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
  };
  const stopped = renderMessage({ ...message, stopReason: "aborted" });
  assert.equal(stopped.split(">Stopped<").length, 2);
  assert.equal(renderMessage({ ...message, stopReason: "stop" }), "");
});


test("回合顶端已有状态卡时，正文副本隐藏提示但保留内容与用量", () => {
  for (const stopReason of ["aborted", "error", "length"]) {
    const html = renderMessage({ role: "assistant", content: [{ type: "text", text: "Partial response" }], stopReason, errorMessage: "Connection closed",
      usage: { input: 1200, output: 34, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }, { hideStatus: true });
    assert.doesNotMatch(html, /data-assistant-status/);
    assert.match(html, /Partial response/);
    assert.match(html, /class="usage-numbers"/);
  }
});

test("marks persisted assistant messages with their source entry", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Select this response" }],
  }, { entryId: "assistant-entry" });

  assert.match(html, /data-message-role="assistant"/);
  assert.match(html, /data-entry-id="assistant-entry"/);
});

test("renders a complete SDK skill expansion as a compact command", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION,
  });

  assert.match(html, /Skill:[\s\S]*review/);
  assert.match(html, /src\/main\.ts/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("does not collapse incomplete skill-looking user text", () => {
  const html = renderMessage({
    role: "user",
    content: '<skill name="review" location="/skills/review/SKILL.md">\nordinary user text',
  });

  assert.match(html, /ordinary user text/);
  assert.doesNotMatch(html, /aria-expanded/);
});

test("shows every line of pasted plain text in a user message (#680)", () => {
  const lines = [
    "第1题（看门狗）",
    "嵌入式系统中，看门狗（WatchDog）的基本工作原理是（ ）",
    "A. 监控系统温度，过热时自动降频",
    "B. 计数器自动计数，程序定期将其重置；若程序跑飞计数器溢出，则系统复位重启",
  ];
  const expected = `<p>${lines.join("<br/>")}</p>`;

  for (const lineEnding of ["\n", "\r\n", "\r"]) {
    const html = renderMessage({ role: "user", content: lines.join(lineEnding) });
    assert.ok(html.includes(expected), JSON.stringify(lineEnding));
    assert.doesNotMatch(html, /\r/);
  }

  const listHtml = renderMessage({
    role: "user",
    content: [{ type: "text", text: "1. 看门狗的原理是（ ）\nA. 监控温度\nB. 计数器" }],
  });
  assert.match(listHtml, /<li>(?:<span[^>]*>1\. <\/span>)?看门狗的原理是（ ）<br\/>A\. 监控温度<br\/>B\. 计数器<\/li>/);
});

test("keeps assistant soft line breaks as Markdown paragraphs", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "text", text: "one\ntwo" }] });

  assert.match(html, /<p>one\ntwo<\/p>/);
  assert.doesNotMatch(html, /<br/);
});

test("renders lone carriage returns in compact command arguments as line breaks", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION.replace("src/main.ts", "src/main.ts\rsrc/app.ts"),
  });

  assert.match(html, /Skill:[\s\S]*review/);
  assert.match(html, /src\/main\.ts<br\/>src\/app\.ts/);
  assert.doesNotMatch(html, /\r/);
});

test("keeps attached images when restoring a compact command for editing", () => {
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const restored = replaceUserMessageText({
    role: "user",
    content: [{ type: "text", text: COMPLETE_SKILL_EXPANSION }, image],
  }, "/skill:review src/main.ts");

  assert.deepEqual(restored.content, [
    { type: "text", text: "/skill:review src/main.ts" },
    image,
  ]);
});

test("renders user-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "user",
    content: [
      { type: "text", text: "inspect this" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("marks apply_patch returned failures as errors even when isError is unset", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-patch-1",
    toolName: "apply_patch",
    input: {
      input: "*** Begin Patch\n*** Update File: src/a.ts\n-old\n+new\n*** End Patch",
    },
  };
  const failed = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "apply_patch failed.\nRecovery: MUST read src/a.ts before retrying." }],
    details: {
      result: { appliedFiles: [], failures: [{ filePath: "src/a.ts", message: "context mismatch" }] },
    },
  };
  const html = renderMessage({ role: "assistant", content: [block] }, { toolResults: new Map([[block.toolCallId, failed]]) });
  assert.match(html, /data-tool-status="error"/);
  assert.match(html, /title="apply_patch" style="color:#f87171/);
});

test("does not render completed todo-only assistant messages", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "toolCall", toolCallId: "call-todo", toolName: "todo", input: {} }],
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  });

  assert.equal(html, "");
});

test("does not render completed whitespace-only assistant messages", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: " \n " }],
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  });

  assert.equal(html, "");
});

test("renders image-only assistant messages", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{
      type: "image",
      source: { type: "url", url: "https://example.com/generated.png" },
    }],
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  });

  assert.match(html, /<img/);
  assert.match(html, /src="https:\/\/example\.com\/generated\.png"/);
});

test("does not render image-only assistant messages without a usable source", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "image", source: { type: "url", url: "" } }],
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  });

  assert.equal(html, "");
});

test("does not render image-only user messages without a usable source", () => {
  const html = renderMessage({
    role: "user",
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }],
  });

  assert.equal(html, "");
});

test("用户与已完成助手消息都显示新会话动作", () => {
  const onFork = () => {};
  const userHtml = renderMessage(
    { role: "user", content: "问题" },
    { entryId: "user-1", onFork },
  );
  const assistantHtml = renderMessage(
    { role: "assistant", provider: "openai", model: "test", content: [{ type: "text", text: "回答" }] },
    { entryId: "assistant-1", onFork },
  );

  assert.match(userHtml, />New session</);
  assert.match(assistantHtml, />New session</);
  assert.doesNotMatch(userHtml, /Edit from here/);
});

test("流式或工具调用未完成的助手消息不显示新会话动作", () => {
  const message = {
    role: "assistant",
    provider: "openai",
    model: "test",
    content: [{ type: "toolCall", toolCallId: "call-1", toolName: "read", input: {} }],
  };

  const streamingHtml = renderMessage(message, { entryId: "assistant-1", onFork: () => {}, isStreaming: true });
  const unfinishedHtml = renderMessage(message, { entryId: "assistant-1", onFork: () => {}, toolResults: new Map() });

  assert.doesNotMatch(streamingHtml, />New session</);
  assert.doesNotMatch(unfinishedHtml, />New session</);
});

test("guards oversized assistant markdown behind plain-text reveal", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "test",
    content: [{ type: "text", text: "x".repeat(100_001) }],
  });
  assert.match(html, /Message content is very large/);
  assert.doesNotMatch(html, /<p>x{100}/);
});

test("shows streamed tool input state and keeps raw input available", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "test",
    content: [{ type: "toolCall", toolCallId: "call-1", toolName: "write", input: {}, rawInput: '{"path":' }],
  }, { isStreaming: true });
  assert.match(html, /Generating parameters/);
  assert.equal(getToolCallInputText({ input: {}, rawInput: '{"path":' }), '{"path":');
});

test("connects written files, tool-result images, previews, and CJK token estimates", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "test",
    content: [{ type: "text", text: "完成" }],
  }, { writtenFiles: [{ filePath: "/repo/output.txt" }] });
  assert.match(html, /output\.txt/);
  setToolCallExpanded("image-result", true);
  try {
    const imageHtml = renderMessage({ role: "assistant", content: [{ type: "toolCall", toolCallId: "image-result", toolName: "read", input: {} }] }, {
      toolResults: new Map([["image-result", { role: "toolResult", toolCallId: "image-result", content: [{ type: "image", data: "YWJj", mimeType: "image/png" }] }]]),
    });
    assert.match(imageHtml, /src="data:image\/png;base64,YWJj"/);
  } finally { clearExpandedToolCalls(); }
  assert.match(source, /CJK_PATTERN/);
  assert.match(source, /estimateUpdatedTokens/);
});

test("运行态处理窗口从渲染前裁掉较早内容块", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "test",
    content: [
      { type: "text", text: "较早处理" },
      { type: "text", text: "最近处理一" },
      { type: "text", text: "最近处理二" },
    ],
  }, { visibleBlockOffset: 1 });

  assert.doesNotMatch(html, /较早处理/);
  assert.match(html, /最近处理一/);
  assert.match(html, /最近处理二/);
  assert.match(source, /prev\.visibleBlockOffset === next\.visibleBlockOffset/);
});

test("uses the unanswered truncation notice for an empty length reply", () => {
  // A nearly full context can clamp the output so far that nothing, not even
  // thinking, comes back; the notice must not blame thinking alone.
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [],
    stopReason: "length",
  });

  assert.match(html, /output limit was reached before an answer/i);
  assert.match(html, /nearly full context/i);
  assert.doesNotMatch(html, /follow-up/i);
});

function textOf(html) {
  return html.replace(/<[^>]+>/g, "").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
}

function codemodeCall(toolCallId, code) {
  return { type: "toolCall", toolCallId, toolName: "codemode", input: { code } };
}

function renderCodemode(block, result) {
  return renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map(result ? [[block.toolCallId, result]] : []) });
}

const CODEMODE_SCRIPT = "// @options: {\"timeoutMs\": 5000}\nconst files = await tools.ls({ path: \".\" });\nreturn files.length;";

test("collapses a codemode call to its first script line and call count", (t) => {
  const block = codemodeCall("call-codemode-collapsed", CODEMODE_SCRIPT);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }, { type: "text", text: "3" }],
    details: {
      calls: [
        { id: "call-codemode-collapsed/1", name: "ls", args: "{\"path\":\".\"}", status: "ok", durationMs: 4 },
        { id: "call-codemode-collapsed/2", name: "read", args: "{\"path\":\"a\"}", status: "ok", durationMs: 2 },
      ],
    },
  });
  const text = textOf(html);
  assert.match(text, /codemode/);
  assert.match(text, /const files = await tools\.ls\(\{ path: "\." \}\);/);
  assert.match(text, /2 calls/);
  assert.doesNotMatch(text, /@options/);
  assert.doesNotMatch(text, /"code"/);
  assert.doesNotMatch(text, /Tool calls/);
});

test("expands a codemode call into its script, its calls, and the output without the header", (t) => {
  const block = codemodeCall("call-codemode-expanded", CODEMODE_SCRIPT);
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const calls = Array.from({ length: 23 }, (_, index) => ({
    id: `call-codemode-expanded/${index + 1}`,
    name: index === 22 ? "bash" : "read",
    args: `{"path":"file-${index + 1}"}`,
    status: index === 22 ? "error" : "ok",
    durationMs: 1500,
    ...(index === 22 ? { error: "exit code 2" } : {}),
  }));
  calls.push(
    { id: "call-codemode-expanded/24", name: "models.classify", args: "", status: "ok", cost: 0.004 },
    { id: "call-codemode-expanded/25", name: "models.classify", args: "", status: "ok", cost: 0.006 },
  );
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    isError: true,
    content: [
      { type: "text", text: "Script failed\nWall time 4.2 seconds\nOutput:\n" },
      { type: "text", text: "Script error:\nError: exit code 2" },
    ],
    details: { calls },
  });
  const text = textOf(html);

  // The script sits in the plain box any tool's input uses, not a highlighted code block.
  assert.doesNotMatch(html, /markdown-code-block/);
  assert.equal(textOf(html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)[1]), CODEMODE_SCRIPT);
  assert.match(text, /Tool calls/);
  assert.match(text, /Show 5 earlier calls/);
  // The newest 20 of 25 calls are listed; the 5 oldest are folded.
  assert.doesNotMatch(text, /"file-5"/);
  assert.match(text, /"file-6"/);
  assert.match(text, /bash\{"path":"file-23"\}— · 1\.5s/);
  assert.match(text, /exit code 2/);
  assert.match(html, /aria-label="Failed"/);
  assert.match(text, /Model calls: \$0\.01/);
  assert.match(text, /Script error:\nError: exit code 2/);
  assert.doesNotMatch(text, /Wall time/);
  assert.doesNotMatch(text, /"code":/);
});

test("shows a running script's calls without an empty output", (t) => {
  const block = codemodeCall("call-codemode-running", "await tools.read({ path: \"a\" })");
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [],
    details: {
      calls: [{ id: "call-codemode-running/201", name: "read", args: "{\"path\":\"a\"}", status: "running" }],
      omittedCalls: 200,
    },
  });
  const text = textOf(html);
  assert.match(text, /201 calls/);
  assert.match(text, /200 earlier calls not shown/);
  assert.match(html, /aria-label="Running"/);
  assert.doesNotMatch(text, /No output/i);
});

test.skip("keeps the generic view for a codemode call whose input is still streaming or has no script", (t) => {
  const streaming = { ...codemodeCall("call-codemode-streaming", ""), input: {}, rawInput: "{\"code\":\"const secret" };
  setToolCallExpanded(streaming.toolCallId, true);
  t.after(() => setToolCallExpanded(streaming.toolCallId, false));
  const streamingText = textOf(renderCodemode(streaming));
  assert.match(streamingText, /Generating parameters/);
  assert.match(streamingText, /\{"code":"const secret/);
  assert.doesNotMatch(streamingText, /Tool calls/);

  const other = { type: "toolCall", toolCallId: "call-codemode-other", toolName: "codemode", input: { script: "x" } };
  setToolCallExpanded(other.toolCallId, true);
  t.after(() => setToolCallExpanded(other.toolCallId, false));
  assert.match(textOf(renderCodemode(other)), /"script": "x"/);
});

test("labels an MCP call server/tool and indents a JSON result", (t) => {
  const block = {
    type: "toolCall",
    toolCallId: "call-mcp-1",
    toolName: "mcp__docs_v2__search",
    input: { query: "codemode" },
  };
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, {
      role: "toolResult",
      toolCallId: block.toolCallId,
      content: [{ type: "text", text: "{\"hits\":[{\"title\":\"Code mode\"}]}" }],
      details: { server: "docs.v2", tool: "search" },
    }]]),
  });
  const text = textOf(html);
  assert.match(text, /docs\.v2\/search/);
  assert.match(html, /title="mcp__docs_v2__search"/);
  assert.match(text, /\{\n {2}"hits": \[\n {4}\{\n {6}"title": "Code mode"/);
});

test("keeps the registered name where no result names the server and tool", (t) => {
  // Sanitizing maps docs.v2/search.pages and docs_v2/search_pages to one name, so it is not split.
  const block = { type: "toolCall", toolCallId: "call-mcp-running", toolName: "mcp__docs_v2__search_pages", input: {} };
  const running = textOf(renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map() }));
  assert.match(running, /mcp__docs_v2__search_pages/);
  assert.doesNotMatch(running, /docs_v2\//);

  // A codemode script's calls carry only that name, which is also what the script calls.
  const script = codemodeCall("call-codemode-mcp", "await tools.mcp__docs_v2__search_pages({})");
  setToolCallExpanded(script.toolCallId, true);
  t.after(() => setToolCallExpanded(script.toolCallId, false));
  const html = renderCodemode(script, {
    role: "toolResult",
    toolCallId: script.toolCallId,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
    details: { calls: [{ id: "call-codemode-mcp/1", name: "mcp__docs_v2__search_pages", args: "{}", status: "ok" }] },
  });
  assert.match(textOf(html), /mcp__docs_v2__search_pages\{\}/);
});

test("collapses the compaction summary to its title and token count, as pi's TUI does (#1026)", () => {
  const summary = "## Goal\n\nShip the parser fix.\n\n<read-files>\nlib/read.ts\n</read-files>\n\n<modified-files>\nlib/changed.ts\n</modified-files>";
  const message = {
    role: "custom",
    customType: "compaction",
    content: summary,
    display: true,
    details: { tokensBefore: 123456, firstKeptEntryId: "kept0001" },
  };
  const html = renderMessage(message);

  assert.match(html, /<button type="button" aria-expanded="false" title="Expand"/);
  assert.match(html, /Conversation compacted/);
  assert.ok(html.includes(`Compacted from ${(123456).toLocaleString()} tokens`));
  assert.doesNotMatch(html, /Ship the parser fix|following summary|File context|lib\/read\.ts|lib\/changed\.ts/);
  assert.doesNotMatch(renderMessage({ ...message, details: undefined }), /Compacted from/);

  // What the toggle reveals.
  const details = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(CompactionSummaryDetails, { summary }),
  ));
  // The header already says it was compacted; the summary follows with no sentence restating that.
  assert.doesNotMatch(details, /following summary/);
  assert.match(details, /Ship the parser fix/);
  assert.match(details, /File context: 1 read, 1 modified/);
  assert.match(details, /lib\/read\.ts/);
  assert.match(details, /lib\/changed\.ts/);
});

test("collapses a displayed custom message from its header alone", () => {
  const custom = (props) => renderMessage({
    role: "custom",
    customType: "extension",
    display: true,
    timestamp: Date.now(),
    ...props,
  });
  // The header is the card's first button and the only one holding the title.
  const header = (html) => html.slice(0, html.indexOf("</button>"));

  // The header is the toggle, so a message with no `details` can collapse too.
  const shown = custom({ content: [{ type: "text", text: "a message with no details" }] });
  assert.match(header(shown), /aria-expanded="true"/);
  assert.match(header(shown), />extension</);
  // The footer is for details only; it is not a second way to collapse.
  assert.doesNotMatch(shown, /Show details|Hide details/);

  // It starts expanded, as pi's TUI draws a displayed custom message in full.
  assert.match(shown, /a message with no details/);
  // A message with no text (images only) can collapse too.
  assert.match(header(custom({ content: [] })), /aria-expanded="true"/);

  // A message that does carry details keeps that button, for its details.
  assert.match(
    custom({ content: [{ type: "text", text: "a message with details" }], details: { files: ["a.ts"] } }),
    /Show details/,
  );
});

test("工具时间显示开始时刻与 SDK 耗时，短操作不隐藏，缺失信息不猜测", () => {
  const block = { type: "toolCall", toolCallId: "call-duration-1", toolName: "bash", arguments: { command: "make" } };
  const message = { role: "assistant", provider: "anthropic", model: "claude-test", content: [block], timestamp: 1_000_000, durationMs: 4_000 };
  const header = (result) => renderMessage(message, { toolResults: new Map([[block.toolCallId, result]]) });
  const result = { role: "toolResult", toolCallId: block.toolCallId, toolName: "bash", content: [], isError: false };
  // pi 1.1 records the execution itself; the timestamps would count the model's 4 s of generation too.
  assert.match(header({ ...result, timestamp: 1_006_400, durationMs: 2_400 }), / · <\/span>2\.4s</);
  // 旧结果没有执行计时时，不拿模型请求的时间冒充工具耗时。
  assert.match(header({ ...result, timestamp: 1_006_400 }), /—<\/time> · <\/span>—</);
  assert.match(header({ ...result, timestamp: 1_006_400, durationMs: 40 }), / · <\/span>0\.0s</);

  assert.equal(formatToolDuration(400), "0.4s");
  assert.equal(formatToolDuration(59_940), "59.9s");
  assert.equal(formatToolDuration(185_000), "3m 5s");
  assert.equal(formatToolDuration(3_725_000), "1h 2m 5s");
});

test("最终回答的顶层标题带大纲跳转标记，过程副本不带", async () => {
  const { getFinalAnswerViews } = await jiti.import("../lib/turn-views.ts");
  const message = {
    role: "assistant",
    content: [
      { type: "text", text: "## 过程里的标题" },
      { type: "thinking", thinking: "先想一想" },
      { type: "text", text: "## 最终回答\n\n正文。" },
    ],
  };
  const views = getFinalAnswerViews(new WeakMap(), message);

  const answer = renderMessage(views.answer, { markAnswerHeadings: true });
  assert.match(answer, /<h2 data-answer-heading="1">最终回答<\/h2>/, "最终回答的标题要带标记");
  assert.doesNotMatch(answer, /过程里的标题/);

  const process = renderMessage(views.process, {});
  assert.match(process, /<h2>过程里的标题<\/h2>/, "过程副本不标记");
  assert.doesNotMatch(process, /data-answer-heading/);

  assert.doesNotMatch(renderMessage(views.answer, {}), /data-answer-heading/, "没要求时不标记");
});

test("一条消息被切成多片渲染时只有整条那一次带模型行", () => {
  const message = {
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "过程段落的正文" }],
    timestamp: 1,
  };
  // 一轮的正文段落会按块切片渲染：同一条消息出现多次时，模型名只在整条渲染里出现一次。
  assert.doesNotMatch(renderMessage(message, { visibleBlockLimit: 1 }), /gpt-test/);
  assert.doesNotMatch(renderMessage(message, { visibleBlockOffset: 1, visibleBlockLimit: 1 }), /gpt-test/);
  assert.match(renderMessage(message), /gpt-test/);
});

test("折叠态的工具调用仍保留状态边框（成功绿 / 失败红 / 运行中琥珀）", () => {
  const block = { type: "toolCall", id: "call-bash", toolCallId: "call-bash", toolName: "bash", input: { command: "echo hi" } };
  const ok = { role: "toolResult", toolCallId: "call-bash", toolName: "bash", content: [{ type: "text", text: "hi" }], isError: false };
  const failed = { ...ok, isError: true };
  const render = (result) => renderMessage(
    { role: "assistant", content: [block] },
    { toolResults: new Map([["call-bash", result]]), onOpenSubagent() {} },
  );

  const completed = render(ok);
  assert.match(completed, /class="tool-call-row"/);
  assert.match(completed, /rgba\(34,197,94,0\.25\)/, "成功的折叠行保留绿框");
  assert.match(completed, /rgba\(34,197,94,0\.04\)/, "成功的折叠行保留淡绿底");
  assert.doesNotMatch(completed, /1px solid transparent/);

  const errored = render(failed);
  assert.match(errored, /rgba\(248,113,113,0\.45\)/, "失败的折叠行保留红框");

  const running = render({ ...ok, isPartial: true });
  assert.match(running, /rgba\(245,158,11,0\.45\)/, "运行中的折叠行用琥珀框");
  assert.match(running, /rgba\(245,158,11,0\.05\)/, "运行中的折叠行保留淡琥珀底");
  assert.match(running, /background:#f59e0b/, "运行中的状态点是琥珀色");
});

test("工具卡片在拿到最终结果前保持待定态，与 pi 的 TUI 一致（#2064）", () => {
  const block = { type: "toolCall", toolCallId: "call-bash-state", toolName: "bash", input: { command: "sleep 5" } };
  const message = { role: "assistant", provider: "anthropic", model: "claude-test", content: [block] };
  const stateOf = (props) => renderMessage(message, props).match(/data-tool-state="(\w+)"/)?.[1];
  const output = (isError) => ({ role: "toolResult", toolCallId: block.toolCallId, toolName: "bash", content: [{ type: "text", text: "out" }], isError });

  assert.equal(stateOf({ toolResults: new Map() }), "pending", "还没有结果");
  // shell 的实时输出只是部分结果，计时器仍在走时还是待定态。
  assert.equal(stateOf({ toolResults: new Map([[block.toolCallId, output(false)]]), toolClocks: new Map([[block.toolCallId, { startedAt: 0 }]]) }), "pending");
  assert.equal(stateOf({ toolResults: new Map([[block.toolCallId, output(false)]]), toolClocks: new Map([[block.toolCallId, { durationMs: 5000 }]]) }), "done");
  assert.equal(stateOf({ toolResults: new Map([[block.toolCallId, output(false)]]) }), "done");
  assert.equal(stateOf({ toolResults: new Map([[block.toolCallId, output(true)]]) }), "error");
  // 中止的消息不会执行它的工具调用：没有结果也不会变成待定态。
  assert.equal(stateOf({ toolResults: new Map(), message: { ...message, stopReason: "aborted", errorMessage: "stop" } }), "done");
});

test("折叠自定义消息预览不会以半个 emoji 结尾（#2052）", () => {
  // 299 个字母后跟一个 emoji，其两个 UTF-16 码元跨过第 300 个位置。
  const preview = customMessagePreview(`${"a".repeat(299)}\u{1F680} and more`);
  assert.equal(preview, "a".repeat(299));
  assert.equal(preview.isWellFormed(), true);
  assert.equal(customMessagePreview(`${"a".repeat(298)}\u{1F680} and more`), `${"a".repeat(298)}\u{1F680}`);
});

test("apply_patch 头部的文件列表不会以半个 emoji 结尾（#2052）", () => {
  // 拼接后的路径在第 120 个码元处截断：119 个字母后紧跟 emoji。
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{
      type: "toolCall",
      toolCallId: "call-patch-emoji",
      toolName: "apply_patch",
      input: { input: `*** Begin Patch\n*** Add File: ${"a".repeat(119)}\u{1F680}.md\n+x\n*** End Patch` },
    }],
  });
  assert.match(html, new RegExp(`${"a".repeat(119)}<`));
  assert.doesNotMatch(html, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});
