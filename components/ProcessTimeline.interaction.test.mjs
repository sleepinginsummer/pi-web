import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: dom.window }, document: { configurable: true, value: dom.window.document },
  navigator: { configurable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, value: dom.window.HTMLElement },
  Node: { configurable: true, value: dom.window.Node },
  requestAnimationFrame: { configurable: true, value: (callback) => { callback(); return 1; } },
  cancelAnimationFrame: { configurable: true, value: () => {} },
});
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
const scrolled = [];
dom.window.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this); };
const { render, fireEvent, cleanup } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { ProcessDetailsGroup } = await jiti.import("./ProcessDetailsGroup.tsx");
const { MessageView } = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { clearExpandedToolCalls } = await jiti.import("../lib/tool-call-expansion.ts");
const { buildProcessTimeline, collectProcessTimelineSteps } = await jiti.import("../lib/process-tool-summary.ts");
const { ProcessTimeline } = await jiti.import("./ProcessTimeline.tsx");
const h = React.createElement;
const t = (key) => ({ "i18n.thinking": "思考", "chat.processGeneration": "生成（含思考）", "chat.processDurationEstimate": "约 ", "chat.processDurationUnknown": "耗时未知" })[key] ?? key;
afterEach(() => { cleanup(); clearExpandedToolCalls(); scrolled.length = 0; });
function fixture() {
  const message = { role: "assistant", durationMs: 8000, content: [
    { type: "thinking", thinking: "检查入口及边界" },
    ...["first", "second"].map((id) => ({ type: "toolCall", toolCallId: id, toolName: "bash", input: { command: id } })),
  ] };
  const results = new Map(["first", "second"].map((id) => [id, { role: "toolResult", toolCallId: id, content: [{ type: "text", text: id + " output" }], durationMs: 1200 }]));
  return h(ProcessDetailsGroup, { messageCount: 1, toolCallCount: 2, toolSteps: collectProcessTimelineSteps(message.content, results, message, "entry"), t,
    renderChildren: () => h(MessageView, { message, toolResults: results, entryId: "entry" }),
  });
}
function setup() { return render(h(I18nProvider, null, fixture())); }

test("点击时间条会先挂载折叠过程，再打开准确的同名工具卡片，重复点击也可展开", () => {
  const view = setup();
  const nodes = view.container.querySelectorAll(".process-timeline-node");
  assert.equal(view.container.querySelector("[data-tool-status]"), null);
  fireEvent.click(nodes[2]);
  let cards = view.container.querySelectorAll("[data-tool-status]");
  assert.equal(cards.length, 2);
  assert.equal(cards[0].querySelector("button").getAttribute("aria-expanded"), "false");
  assert.equal(cards[1].querySelector("button").getAttribute("aria-expanded"), "true");
  assert.equal(cards[1].dataset.processSelected, "true");
  assert.equal(scrolled.at(-1), cards[1]);
  fireEvent.click(cards[1].querySelector("button"));
  fireEvent.click(nodes[2]);
  cards = view.container.querySelectorAll("[data-tool-status]");
  assert.equal(cards[1].querySelector("button").getAttribute("aria-expanded"), "true");
  assert.equal(scrolled.at(-1), cards[1]);
});

test("思考节点显示估算耗时，点击展开思考正文并定位，工具计数不包含思考", () => {
  const view = setup();
  const node = view.container.querySelector(".process-timeline-node");
  fireEvent.focus(node);
  assert.match(view.getByRole("tooltip").textContent, /生成（含思考） · 约 8\.0s/);
  fireEvent.click(node);
  const card = view.container.querySelector("[data-thinking-block]");
  assert.equal(card.querySelector("button").getAttribute("aria-expanded"), "true");
  assert.match(card.textContent, /检查入口及边界/);
  assert.equal(scrolled.at(-1), card);
  assert.equal(view.queryByRole("tooltip"), null);
});

test("指针按位置命中细节点，聚焦支持方向键和 Escape", () => {
  const view = setup();
  const track = view.container.querySelector(".process-tool-timeline");
  const nodes = [...track.querySelectorAll("button")];
  nodes.forEach((node, index) => { node.getBoundingClientRect = () => ({ left: index * 10, right: index * 10 + 5, width: 5 }); });
  fireEvent.mouseMove(track, { clientX: 22 });
  // jsdom 没有 PointerEvent；点击仍验证指针路径，不依赖先发生过悬浮。
  fireEvent.click(track, { clientX: 22, detail: 1 });
  assert.equal(view.container.querySelectorAll("[data-tool-status]")[1].dataset.processSelected, "true");
  fireEvent.keyDown(nodes[0], { key: "ArrowRight" });
  assert.equal(document.activeElement, nodes[1]);
  assert.match(view.getByRole("tooltip").textContent, /bash/);
  fireEvent.keyDown(nodes[1], { key: "Escape" });
  assert.equal(view.queryByRole("tooltip"), null);
});


test("缺计时、补齐计时和新增待完成步骤时，彩条始终单行等宽且可定位", () => {
  const selected = [];
  const steps = [
    { name: "bash", failed: false, targetId: "tool:a", startedAt: 0, durationMs: 10000 },
    { name: "read", failed: false, targetId: "tool:b", startedAt: 0 },
  ];
  const props = (items) => ({ timeline: buildProcessTimeline(items), onSelect: (id) => selected.push(id), t });
  const view = render(h(ProcessTimeline, props(steps)));
  const checkSequence = (ids) => {
    const track = view.container.querySelector(".process-tool-timeline");
    assert.equal(track.getAttribute("aria-label"), "chat.processSequence");
    assert.equal(track.style.height, "", "高度固定使用 CSS，不随计时切换");
    const nodes = [...track.querySelectorAll("button")];
    assert.equal(nodes.length, ids.length);
    nodes.forEach((node, index) => {
      assert.equal(node.style.position, "", "节点使用单行 flex 布局");
      assert.equal(node.style.top, "");
      assert.equal(node.style.flexGrow, "1");
      node.getBoundingClientRect = () => ({ left: index * 10, right: index * 10 + 10, top: 0, bottom: 4, width: 10 });
      fireEvent.click(track, { clientX: index * 10 + 5, detail: 1 });
      assert.equal(selected.at(-1), ids[index]);
    });
    return nodes;
  };
  checkSequence(["tool:a", "tool:b"]);
  const complete = [steps[0], { ...steps[1], durationMs: 5000 }];
  view.rerender(h(ProcessTimeline, props(complete)));
  let nodes = checkSequence(["tool:a", "tool:b"]);
  fireEvent.focus(nodes[1]);
  assert.match(view.getByRole("tooltip").textContent, /read · 5\.0s/);
  view.rerender(h(ProcessTimeline, props([...complete, { name: "bash", failed: false, targetId: "tool:c" }])));
  nodes = checkSequence(["tool:a", "tool:b", "tool:c"]);
  fireEvent.focus(nodes[2]);
  assert.match(view.getByRole("tooltip").textContent, /bash · 耗时未知/);
});
