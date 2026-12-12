import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React from "react";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
  },
});

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { ProcessDetailsGroup, PROCESS_TIMELINE_DENSE_STEPS } = await jiti.import("./ProcessDetailsGroup.tsx");
const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);

test("折叠的过程详情不构造子节点，展开或需要露出时才构造", () => {
  let built = 0;
  const renderChildren = () => {
    built += 1;
    return React.createElement("span", null, "child");
  };

  const collapsed = renderToStaticMarkup(React.createElement(ProcessDetailsGroup, {
    messageCount: 3, toolCallCount: 2, t, renderChildren,
  }));
  assert.equal(built, 0, "折叠时不构造，所以 ChatWindow 可以把 JSX 推迟到回调里");
  assert.doesNotMatch(collapsed, /child/);

  const revealed = renderToStaticMarkup(React.createElement(ProcessDetailsGroup, {
    messageCount: 3, toolCallCount: 2, t, reveal: true, renderChildren,
  }));
  assert.equal(built, 1);
  assert.match(revealed, /child/);
});

const renderSteps = (count) => renderToStaticMarkup(React.createElement(ProcessDetailsGroup, {
  messageCount: count,
  toolCallCount: count,
  toolSteps: Array.from({ length: count }, (_, index) => ({ name: "bash", failed: index === count - 1, durationMs: 100 })),
  renderChildren: () => null,
  t,
}));

test("步骤多时时间条改紧凑画法，每一步都映射进容器，末尾的失败段不被裁掉", () => {
  assert.doesNotMatch(renderSteps(PROCESS_TIMELINE_DENSE_STEPS), /is-dense/);
  const dense = renderSteps(120);
  assert.match(dense, /class="process-tool-timeline is-dense"/);
  assert.equal(dense.match(/class="process-timeline-node"/g).length, 120);
  assert.match(dense, /background:#ef4444/, "最后一步（失败）仍在条里");
  // 紧凑画法去掉间距和最小宽度，否则 120 段至少 359px，超出 300px 宽的条。
  assert.match(css, /\.process-tool-timeline\.is-dense \{\s*gap: 0;\s*\}/);
  assert.match(css, /\.process-tool-timeline\.is-dense > \.process-timeline-node \{\s*min-width: 0;\s*\}/);
  // 不紧凑时最坏情况也放得下：60 段 × 2px + 59 × 1px < 300px。
  assert.ok(PROCESS_TIMELINE_DENSE_STEPS * 2 + (PROCESS_TIMELINE_DENSE_STEPS - 1) < 300);
});


test("局部过程不使用整轮耗时，计时完整时仍显示单行等宽步骤", () => {
  const html = renderToStaticMarkup(React.createElement(ProcessDetailsGroup, {
    messageCount: 2, toolCallCount: 1, durationMs: 405000,
    toolSteps: [
      { name: "thinking", kind: "thinking", failed: false, startedAt: 1000, durationMs: 50900 },
      { name: "bash", failed: false, startedAt: 51900, durationMs: 1000 },
    ], renderChildren: () => null, t,
  }));
  assert.match(html, /chat.processDuration.*51s/);
  assert.doesNotMatch(html, /6m 45s/);
  assert.match(html, /chat.processGeneration/);
  assert.match(html, /chat.processSequenceShort/);
  assert.equal(html.match(/flex-grow:1/g).length, 2);
  assert.doesNotMatch(html, /position:absolute|left:0%/);
});

test("计时不完整时显示步骤顺序与未单独计时，不画伪造的耗时比例", () => {
  const html = renderToStaticMarkup(React.createElement(ProcessDetailsGroup, {
    messageCount: 2, toolCallCount: 1,
    toolSteps: [{ name: "thinking", kind: "thinking", failed: false }, { name: "bash", durationMs: 999999, failed: false }],
    renderChildren: () => null, t,
  }));
  assert.match(html, /chat.processSequenceShort/);
  assert.match(html, /chat.processThinkingUnrecorded/);
  assert.equal(html.match(/flex-grow:1/g).length, 2);
  assert.doesNotMatch(html, /chat.processDuration:/);
});
