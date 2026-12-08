// 在独立生产构建运行：E2E_SERVER_MODE=start node e2e/runtime-entry-storage.mjs。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, createReadStream, createWriteStream, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { newContext } from "./browser-context.mjs";
import { startLayoutModel } from "./responsive-layout.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const artifacts = mkdtempSync(join(tmpdir(), "pi-web-runtime-storage-e2e-"));
const agentDir = join(artifacts, "agent");
const project = join(artifacts, "project");
const sessionDir = join(agentDir, "sessions", "test");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(project);
const requests = [];
const model = await startLayoutModel(agentDir, { onRequest(request) {
  const json = JSON.stringify(request);
  assert.doesNotMatch(json, /OLD_COLD_PAYLOAD/);
  assert.ok(json.length < 100_000, "真实 HTTP 模型请求只携带摘要与保留段");
  requests.push(json);
} });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "layout-fixture", defaultModel: "layout-model", retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 0, reserveTokens: 128 } }));
const id = "00000000-0000-4000-8000-000000000201";
const file = join(sessionDir, `2026-12-08T00-00-00-000Z_${id}.jsonl`);
const timestamp = "2026-12-08T00:00:00.000Z";
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd: project, timestamp }) + "\n");
let parentId = null;
function append(entry) {
  appendFileSync(file, JSON.stringify({ ...entry, parentId, timestamp }) + "\n");
  parentId = entry.id;
}
const assistant = (content) => ({ role: "assistant", content, timestamp: 1, api: "openai-completions", provider: "layout-fixture", model: "layout-model", usage, stopReason: "stop" });
append({ type: "session_info", id: "name", name: "大会话冷存储" });
append({ type: "custom", id: "tools", customType: "pi-web:tool-selection", data: { version: 1, tools: [] } });
append({ type: "model_change", id: "model", provider: "layout-fixture", modelId: "layout-model" });
append({ type: "message", id: "old-user", message: { role: "user", content: "旧问题", timestamp: 1 } });
const payload = "OLD_COLD_PAYLOAD_".repeat(32768);
for (let index = 0; index < 80; index++) {
  append({ type: "message", id: `call-${index}`, message: assistant([{ type: "toolCall", id: `tool-${index}`, name: "read", arguments: { path: "synthetic" } }]) });
  append({ type: "message", id: `result-${index}`, message: { role: "toolResult", toolCallId: `tool-${index}`, toolName: "read", content: [{ type: "text", text: payload }], isError: false, timestamp: 1 } });
}
append({ type: "message", id: "kept", message: { role: "user", content: "大会话压缩后的保留问题", timestamp: 1 } });
append({ type: "compaction", id: "compact", summary: "大会话已压缩摘要", firstKeptEntryId: "kept", tokensBefore: 50000 });
append({ type: "message", id: "answer", message: assistant([{ type: "text", text: "大会话压缩后的可见回复" }]) });
const originalBytes = statSync(file).size;
assert.ok(originalBytes > 32 * 1024 * 1024);
async function prefixHash() {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file, { end: originalBytes - 1 })) hash.update(part);
  return hash.digest("hex");
}
const originalHash = await prefixHash();
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const base = `http://127.0.0.1:${port}`;
const log = createWriteStream(join(artifacts, "server.log"));
const server = spawn(process.execPath, [join(root, "bin/production-server.js"), "start", "-H", "127.0.0.1", "-p", String(port)], {
  cwd: root, env: { ...process.env, NODE_ENV: "production", PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.pipe(log, { end: false });
server.stderr.pipe(log, { end: false });
const exited = once(server, "exit");
let browser;
try {
  console.log("Artifacts:", artifacts);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(base + "/api/sessions?summary=1").catch(() => null);
    if (response?.ok) break;
    assert.ok(attempt < 120 && server.exitCode === null);
    await delay(500);
  }
  browser = await chromium.launch(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {});
  const context = await newContext(browser, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(30_000);
  await page.goto(base + "/?session=" + id);
  await page.getByText("大会话压缩后的可见回复", { exact: true }).waitFor();
  await page.locator(".chat-input-textarea").fill("runtime memory prompt");
  await page.locator(".chat-input-textarea").press("Enter");
  await page.getByText("Layout response ready.", { exact: true }).first().waitFor();
  await page.waitForFunction(async (sessionId) => {
    const snapshot = await (await fetch(`/api/agent/${sessionId}?systemPrompt=0`)).json();
    return snapshot.alive && !snapshot.busy;
  }, id);
  const response = await fetch(base + `/api/agent/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "compact", customInstructions: "runtime storage regression" }) });
  assert.equal(response.status, 200, await response.text());
  const latest = await fetch(base + `/api/sessions/${id}/context`);
  assert.equal(latest.status, 200);
  const projection = await latest.text();
  assert.doesNotMatch(projection, /OLD_COLD_PAYLOAD/);
  assert.ok(requests.length >= 2, "发送与手动压缩经过实际模型传输");
  assert.equal(await prefixHash(), originalHash);
  assert.ok(statSync(file).size > originalBytes);
  assert.deepEqual(errors, []);
  console.log("PASS: 大于32MiB会话的真实发送、压缩、上下文与源文件前缀", { originalBytes, modelRequests: requests.length, sourceFilePreserved: true });
} finally {
  await browser?.close();
  model.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timer);
  }
  log.end();
}
