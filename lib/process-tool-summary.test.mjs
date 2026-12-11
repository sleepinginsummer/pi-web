import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildProcessTimeline, collectProcessToolSteps, collectProcessTimelineSteps, countProcessTools, processToolColor, processToolWeights, toolChipName } = await jiti.import("./process-tool-summary.ts");

const call = (id, toolName) => ({ type: "toolCall", toolCallId: id, toolName, input: {} });

test("过程折叠行按工具统计次数与失败，MCP 只留工具名", () => {
  const blocks = [
    { type: "thinking", thinking: "x" },
    call("1", "bash"), call("2", "read"), call("3", "bash"), call("4", "mcp__github__list_issues"), call("5", "bash"),
  ];
  const results = new Map([
    ["1", { role: "toolResult", toolCallId: "1", content: [], durationMs: 400 }],
    ["3", { role: "toolResult", toolCallId: "3", content: [], isError: true, toolTiming: { durationMs: 6100 } }],
  ]);
  const steps = collectProcessToolSteps(blocks, results);
  assert.deepEqual(steps.map((step) => step.name), ["bash", "read", "bash", "list_issues", "bash"]);
  assert.deepEqual(steps.map((step) => step.durationMs), [400, undefined, 6100, undefined, undefined]);
  assert.deepEqual(steps.map((step) => step.failed), [false, false, true, false, false]);

  const counts = countProcessTools(steps, 2);
  assert.deepEqual(counts.chips, [{ name: "bash", count: 3 }, { name: "read", count: 1 }]);
  assert.equal(counts.otherKinds, 1);
  assert.equal(counts.failed, 1);
  assert.equal(toolChipName("mcp__srv__tool"), "tool");
});

test("缺少完整坐标的时间条只表达顺序，不用已知中位数伪造未知耗时", () => {
  assert.deepEqual(processToolWeights([{ durationMs: 100 }, {}, { durationMs: 300 }, { durationMs: 0 }]), [1, 1, 1, 1]);
  assert.deepEqual(processToolWeights([{}, {}]), [1, 1]);
  assert.equal(processToolColor("bash", true), "#ef4444");
  assert.equal(processToolColor("unknown"), "#94a3b8");
});

test("apply_patch 的逐文件失败（未设 isError）也算失败，与工具卡片一致", () => {
  const blocks = [call("p1", "apply_patch"), call("p2", "apply_patch"), call("b1", "bash")];
  const results = new Map([
    // 与 components/MessageView.test.mjs 里卡片标红用的同一种结果。
    ["p1", { role: "toolResult", toolCallId: "p1", content: [{ type: "text", text: "apply_patch failed." }],
      details: { result: { appliedFiles: [], failures: [{ filePath: "src/a.ts", message: "context mismatch" }] } } }],
    ["p2", { role: "toolResult", toolCallId: "p2", content: [], details: { result: { appliedFiles: ["src/b.ts"], failures: [] } } }],
    // 别的工具带同样字段不算：只有 apply_patch 这么报告失败。
    ["b1", { role: "toolResult", toolCallId: "b1", content: [], details: { result: { failures: [{}] } } }],
  ]);
  const steps = collectProcessToolSteps(blocks, results);
  assert.deepEqual(steps.map((step) => step.failed), [true, false, false]);
  assert.equal(countProcessTools(steps).failed, 1);
  assert.equal(processToolColor(steps[0].name, steps[0].failed), "#ef4444");
});


test("思考按原顺序加入时间条并保留块索引，不计作工具调用", () => {
  const thinking = { type: "thinking", thinking: "分析" };
  const message = { content: [{ type: "text", text: "说明" }, thinking, call("1", "bash")], durationMs: 8500 };
  const steps = collectProcessTimelineSteps(message.content.slice(1), undefined, message, "entry-1");
  assert.deepEqual(steps.map((step) => step.targetId), ["thinking:entry-1:1", "tool:1"]);
  assert.equal(steps[0].durationMs, 8500);
  assert.equal(steps[0].estimated, true);
  assert.deepEqual(countProcessTools(steps), { chips: [{ name: "bash", count: 1 }], otherKinds: 0, failed: 0 });
  assert.equal(processToolColor("thinking"), "#a078db");
});

test("历史无计时或一条消息有多块思考时，不编造或重复计算思考耗时", () => {
  for (const durationMs of [undefined, -1, NaN, Infinity]) {
    const message = { content: [{ type: "thinking", thinking: "x" }], durationMs };
    assert.equal(collectProcessTimelineSteps(message.content, undefined, message)[0].durationMs, undefined);
  }
  const message = { content: [{ type: "thinking", thinking: "x" }, { type: "thinking", thinking: "", deferred: true }], durationMs: 12000 };
  assert.deepEqual(collectProcessTimelineSteps(message.content, undefined, message).map((step) => step.durationMs), [undefined, undefined]);
});


test("6分45秒内只有50.9秒生成时，真实空档保留在时间轴中，不拉伸已知步骤", () => {
  const steps = [
    { name: "thinking", kind: "thinking", failed: false, startedAt: 1000, durationMs: 50900 },
    { name: "bash", failed: false, startedAt: 405000, durationMs: 1000 },
  ];
  const layout = buildProcessTimeline(steps);
  assert.equal(layout.durationMs, 405000);
  assert.equal(layout.lanes, 1);
  assert.equal(layout.steps[2].kind, "other");
  assert.equal(layout.steps[2].durationMs, 353100);
  assert.equal(layout.positions[0].width, 50900 / 405000 * 100);
  assert.equal(layout.positions[2].width, 353100 / 405000 * 100);
  assert.equal(countProcessTools(layout.steps).chips.length, 1, "空档不计为工具调用");
  assert.deepEqual(steps.map((step) => step.name), ["thinking", "bash"], "不修改原步骤");
});

test("并行工具保留同一时间比例，分轨展示，不重复累加为整段耗时", () => {
  const layout = buildProcessTimeline([
    { name: "bash", failed: false, startedAt: 1000, durationMs: 10000 },
    { name: "read", failed: false, startedAt: 1000, durationMs: 5000 },
    { name: "read", failed: false, startedAt: 12000, durationMs: 1000 },
  ]);
  assert.equal(layout.durationMs, 12000);
  assert.equal(layout.lanes, 2);
  assert.deepEqual(layout.positions.slice(0, 2).map(({ left, width, lane }) => [left, width, lane]), [
    [0, 10000 / 12000 * 100, 0], [0, 5000 / 12000 * 100, 1],
  ]);
  assert.equal(layout.steps[3].durationMs, 1000, "只填并行区间之外的一秒空档");
});

test("历史或未完成步骤缺坐标时明确退回顺序，不推测时间；零耗时和乱序输入也能处理", () => {
  for (const step of [{}, { startedAt: 0 }, { durationMs: 10 }, { startedAt: NaN, durationMs: 10 }, { startedAt: 0, durationMs: -1 }]) {
    assert.equal(buildProcessTimeline([step]).positions, undefined);
    assert.equal(buildProcessTimeline([step]).durationMs, undefined);
  }
  assert.equal(buildProcessTimeline([]).positions, undefined);
  assert.equal(buildProcessTimeline([{ startedAt: 10, durationMs: 0 }]).positions, undefined);
  const layout = buildProcessTimeline([{ startedAt: 100, durationMs: 0 }, { startedAt: 0, durationMs: 50 }]);
  assert.equal(layout.durationMs, 100);
  assert.equal(layout.positions[0].left, 100);
  assert.equal(layout.positions[0].width, 0);
  assert.equal(layout.steps[2].durationMs, 50);
});

test("工具开始时刻沿用展示计时，旧结果按同口径的结束时刻和执行时长还原", () => {
  const steps = collectProcessToolSteps([call("1", "bash"), call("2", "read")], new Map([
    ["1", { timestamp: 5000, durationMs: 1000, toolTiming: { startedAt: 2000, durationMs: 3000 } }],
    ["2", { timestamp: 9000, durationMs: 500 }],
  ]));
  assert.deepEqual(steps.map(({ startedAt, durationMs }) => [startedAt, durationMs]), [[2000, 3000], [8500, 500]]);
});
