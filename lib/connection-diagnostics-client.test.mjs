import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { reportConnectionOutcome } = await jiti.import("./connection-diagnostics-client.ts");

test("连接超时报告包含浏览器实际传输，诊断失败不向握手调用方抛错", async (t) => {
  for (const [key, value] of Object.entries({ document: { visibilityState: "visible" }, navigator: { onLine: true } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key]; });
  }
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const warnings = [];
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  let report;
  globalThis.fetch = async (_url, init) => { report = JSON.parse(init.body); return new Response(null, { status: 200 }); };
  const source = { readyState: 0, transport: "broker" };
  reportConnectionOutcome("session", Date.now() - 15_000, "timeout", source);
  await new Promise(setImmediate);
  assert.equal(report.outcome, "timeout");
  assert.equal(report.transport, "broker");
  assert.equal(report.readyState, 0);
  assert.equal(report.visibility, "visible");
  assert.ok(report.elapsedMs >= 15_000);
  assert.equal(warnings.length, 0);
  globalThis.fetch = () => { throw new Error("synchronous transport failure"); };
  assert.doesNotThrow(() => reportConnectionOutcome("session", Date.now(), "closed", source));
  await new Promise(setImmediate);
  assert.equal(warnings.length, 1);
  globalThis.fetch = async () => { throw new Error("asynchronous transport failure"); };
  reportConnectionOutcome("session", Date.now(), "connected", source);
  await new Promise(setImmediate);
  assert.equal(warnings.length, 2);
});
