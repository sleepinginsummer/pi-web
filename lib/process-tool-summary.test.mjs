import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { collectProcessToolSteps, countProcessTools, processToolColor, processToolWeights, toolChipName } = await jiti.import("./process-tool-summary.ts");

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

test("时间条按耗时分宽度，缺计时按已知中位数，全缺时等宽", () => {
  assert.deepEqual(processToolWeights([{ durationMs: 100 }, {}, { durationMs: 300 }, { durationMs: 0 }]), [100, 100, 300, 1]);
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
