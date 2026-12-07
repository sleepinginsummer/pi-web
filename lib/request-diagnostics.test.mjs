import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { traceRequest } = await jiti.import("./request-diagnostics.ts");

test("连接等待、客户端取消及最终成功共享同一条诊断，结束后不再写等待日志", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const records = [];
  t.mock.method(console, "info", (line) => records.push(JSON.parse(line.slice(line.indexOf("{") ))));
  const controller = new AbortController();
  const trace = traceRequest("event_stream", { sessionId: "test" }, controller.signal);
  trace.stage("runtime_start");
  t.mock.timers.tick(5_000);
  controller.abort();
  trace.stage("replay_preparation");
  trace.finish("connected");
  const count = records.length;
  trace.finish("again");
  trace.stage("late");
  t.mock.timers.tick(15_000);
  assert.equal(records.length, count);
  assert.equal(new Set(records.map((r) => r.traceId)).size, 1);
  assert.ok(records.some((r) => r.event === "waiting" && r.stage === "runtime_start"));
  assert.ok(records.some((r) => r.event === "client_aborted"));
  assert.equal(records.at(-1).event, "connected");
});

test("异常正文不进入诊断日志", (t) => {
  const lines = [];
  t.mock.method(console, "info", (line) => lines.push(line));
  const trace = traceRequest("message_submit", { sessionId: "test" });
  trace.finish("failed", new TypeError("private upstream response"));
  assert.ok(!lines.join("\n").includes("private upstream response"));
  assert.equal(JSON.parse(lines.at(-1).slice(lines.at(-1).indexOf("{"))).errorName, "TypeError");
});
