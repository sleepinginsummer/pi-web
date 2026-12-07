import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, interopDefault: true });
const { POST } = await jiti.import("./route.ts");
const valid = {
  sessionId: "01a22f5d-73a0-711a-a69e-a22f04f18f43", pageId: "page-1", startedAt: Date.now(),
  elapsedMs: 15001, outcome: "timeout", readyState: 0, transport: "broker",
  visibility: "visible", online: true, sharedWorkerSupported: true,
};
const request = (body) => new Request("http://localhost/api/diagnostics/connection", {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
});

test("连接诊断只记录固定元数据，拒绝无效与超大上报", async (t) => {
  const lines = [];
  t.mock.method(console, "info", (line) => lines.push(line));
  assert.equal((await POST(request({ ...valid, message: "private message", apiKey: "private key" }))).status, 200);
  const record = JSON.parse(lines[0].slice(lines[0].indexOf("{")));
  assert.equal(record.outcome, "timeout");
  assert.equal(record.transport, "broker");
  assert.equal(record.elapsedMs, 15001);
  assert.ok(!lines.join("\n").includes("private"));
  for (const body of [null, "{", { ...valid, outcome: "arbitrary text" }, { ...valid, elapsedMs: -1 }, { ...valid, transport: "invalid" }, { ...valid, sessionId: "bad id" }]) {
    assert.equal((await POST(request(body))).status, 400);
  }
  assert.equal((await POST(request("x".repeat(2049)))).status, 413);
  assert.equal(lines.length, 1);
});
