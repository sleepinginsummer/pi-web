import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { stabilizeCompletedToolResults } = await jiti.import("./stable-tool-results.ts");

function result(toolCallId, extra = {}) {
  return { role: "toolResult", toolCallId, toolName: "bash", content: [], timestamp: 1, ...extra };
}

test("流式中间态不进入已结束结果子集", () => {
  const active = new Map([
    ["done", result("done")],
    ["live", result("live", { isPartial: true })],
  ]);
  const completed = stabilizeCompletedToolResults(active);
  assert.deepEqual([...completed.keys()], ["done"]);
});

test("只有流式中间态变化时返回同一个 Map", () => {
  const done = result("done");
  const first = stabilizeCompletedToolResults(new Map([["done", done], ["live", result("live", { isPartial: true })]]));
  const second = stabilizeCompletedToolResults(
    new Map([["done", done], ["live", result("live", { isPartial: true, timestamp: 2 })]]),
    first,
  );
  assert.equal(second, first, "中间态更新不能让产物统计重算");
});

test("新完成的工具结果产生新的 Map", () => {
  const done = result("done");
  const first = stabilizeCompletedToolResults(new Map([["done", done]]));
  const second = stabilizeCompletedToolResults(new Map([["done", done], ["next", result("next")]]), first);
  assert.notEqual(second, first);
  assert.deepEqual([...second.keys()], ["done", "next"]);
});
