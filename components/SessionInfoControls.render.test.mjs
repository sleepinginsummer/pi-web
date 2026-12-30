import assert from "node:assert/strict";
import "./__fixtures__/css-modules.mjs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { SessionInfoPopover, SessionStatsButton } = await jiti.import("./SessionInfoControls.tsx");

const translate = (key) => key;
const contextUsage = { percent: 10, contextWindow: 1_000, tokens: 100 };
const baseStats = {
  sessionId: "s1",
  userMessages: 1,
  assistantMessages: 2,
  toolCalls: 0,
  toolResults: 0,
  totalMessages: 3,
  tokens: { input: 100, output: 200, cacheRead: 50, cacheWrite: 0, total: 350 },
  cost: 0.04,
};

function statsBar(sessionStats, isMobile = false) {
  return renderToStaticMarkup(React.createElement(SessionStatsButton, {
    active: false, contextUsage, isMobile, locale: "en", onClick() {}, sessionStats, translate,
  }));
}

function infoPopover(sessionStats) {
  return renderToStaticMarkup(React.createElement(SessionInfoPopover, {
    contextUsage, copiedSessionField: null, isMobile: false, locale: "en", onCopy() {}, sessionStats, selectedSession: null, translate,
  }));
}

test("顶栏统计条与信息面板都显示压缩后的平均吐字速度", () => {
  const stats = { ...baseStats, throughput: { outputTokens: 246, generationMs: 20_000 } };

  const bar = statsBar(stats);
  // PC 顶栏不再铺 in/out/cache：它们留在点开的信息面板里，条上只留速度、花费、上下文占比。
  assert.doesNotMatch(bar, />in 100</);
  assert.doesNotMatch(bar, />out 200</);
  assert.doesNotMatch(bar, />cache 50</);
  assert.match(bar, />\$0\.04</);
  assert.match(bar, />12\.3 t\/s</);
  assert.match(bar, /session\.avgOutputSpeed: 12\.3 t\/s/, "悬停提示里也要有");

  const popover = infoPopover(stats);
  assert.match(popover, /session\.avgOutputSpeed/);
  assert.match(popover, /12\.3 t\/s/);
});

test("没有吞吐数据时两处都不留占位", () => {
  assert.doesNotMatch(statsBar(baseStats), /t\/s/);
  assert.doesNotMatch(infoPopover(baseStats), /t\/s/);
  // 移动端统计条正文本来就没有这几项数字；悬停提示仍然带上速度。
  assert.doesNotMatch(statsBar({ ...baseStats, throughput: { outputTokens: 246, generationMs: 20_000 } }, true), />12\.3 t\/s</);
});
