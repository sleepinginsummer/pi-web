import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const doc = readFileSync(new URL("../docs/agents/sessions.md", import.meta.url), "utf8");

test("没有最终回答的回合也折叠过程（不再整轮铺开）", () => {
  assert.doesNotMatch(source, /if \(finalAssistantIdx === -1\) \{\s*for \(/);
  assert.match(source, /const processEnd = end - 1;/);
  assert.match(source, /for \(let processIdx = processStart; processIdx <= processEnd; processIdx\+\+\)/);
});

test("最终回答按原位置插入过程段之间，而不是永远排在最后", () => {
  assert.match(source, /const renderFinalAnswer = \(\) =>/);
  assert.match(source, /const segStart = seg\.kind === "process" \? seg\.rangeStart : seg\.index;/);
  // 侧聊分隔线这类结构标记单独成段，不进折叠段（否则用户看不到侧聊边界）。
  assert.match(source, /kind: "solo"/);
  assert.match(source, /if \(seg\.kind === "solo"\) \{/);
  assert.match(source, /if \(finalAnswerMessage && segStart > finalAssistantIdx\) renderFinalAnswer\(\);/);
});

test("最后一组折叠时不再预览最近三条", () => {
  assert.doesNotMatch(source, /renderFoldPreview/);
  assert.match(source, /keepsLastProcessLine/);
  assert.match(source, /!keepsLastProcessLine/);
});

test("运行中的回合不换画法，只在最后一段折叠行下预览最新三条", () => {
  // 运行中曾经整段收成一条「较早的 N 条处理记录」，补页读到用户消息时会从逐段折叠
  // 突然变成纯正文；现在两种状态都逐段折叠，运行中只在最后一段下面露出最新三条过程。
  assert.doesNotMatch(source, /LiveProcessDetailsGroup/);
  assert.match(source, /LIVE_PROCESS_ITEM_LIMIT = 3/);
  assert.match(source, /const livePreview = \(\(\) => \{/);
  assert.match(source, /renderRecent=\{previewOffsets \? renderProcessPreview : undefined\}/);
});

test("文档描述的折叠行为与实现一致", () => {
  assert.match(doc, /no longer previews its newest three process items/);
  assert.match(doc, /A running turn keeps the same per-segment lines/);
  assert.match(doc, /the loop runs to the end of the group/);
});
