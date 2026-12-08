import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { openRuntimeSessionManager, getRuntimeEntryStorage, attachRuntimeEntryStorage } = await jiti.import("./runtime-entry-storage.ts");
const { SessionDiskInspector } = await jiti.import("./session-disk-freshness.ts");
const { patchPiSdkEntryStorage, patchPiSdkEntryStatistics } = await import("./pi-sdk-entry-storage-patch.mjs");
const timestamp = "2026-01-01T00:00:00.000Z";
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };
const message = (id, parentId, role, content) => ({ type: "message", id, parentId, timestamp,
  message: { role, content: role === "assistant" ? [{ type: "text", text: content }] : content, timestamp: 1,
    ...(role === "assistant" ? { provider: "test", model: "model", usage, stopReason: "stop" } : {}) } });
const plain = (value) => JSON.parse(JSON.stringify(value));
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function fixture(t, { compacted = true, large = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-runtime-storage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl");
  const old = large ? "旧正文🤔中文".repeat(200_000) : "旧正文".repeat(400);
  const entries = [
    { type: "session", version: 3, id: "storage-test", cwd: root, timestamp },
    { type: "model_change", id: "model", parentId: null, timestamp, provider: "test", modelId: "model" },
    message("u1", "model", "user", old),
    message("a1", "u1", "assistant", "old answer"),
    message("side", "u1", "assistant", "旧分支"),
    message("kept", "a1", "user", "保留消息"),
    ...(compacted ? [{ type: "compaction", id: "compact", parentId: "kept", timestamp, firstKeptEntryId: "kept", summary: "压缩摘要", tokensBefore: 50000 }] : []),
    message("latest", compacted ? "compact" : "kept", "assistant", "最新回复"),
  ];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return { path, root, old, entries };
}

test("压缩后冷正文移出常驻条目，文件、完整历史及模型投影保持一致", (t) => {
  const { path, old } = fixture(t, { large: true });
  const original = SessionManager.open(path);
  const before = hash(path);
  const manager = openRuntimeSessionManager(path, 0);
  const storage = getRuntimeEntryStorage(manager);
  assert.ok(storage.stats().coldEntries >= 4);
  assert.ok(storage.stats().retainedPayloadBytes < 10_000);
  assert.deepEqual(plain(manager.getEntries()), plain(original.getEntries()));
  assert.deepEqual(plain(manager.buildSessionProjection()), plain(original.buildSessionProjection()));
  assert.equal(manager.getEntry("u1").message.content, old);
  assert.equal(manager.getEntry("side").message.content[0].text, "旧分支");
  assert.equal(hash(path), before);
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("读取冷历史后的对象改动不会污染后续读取、旧分支和磁盘校验", (t) => {
  const { path } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const before = hash(path);
  const content = manager.getEntry("a1").message.content;
  content[0].text = "外部调用方修改";
  assert.equal(manager.getEntry("a1").message.content[0].text, "old answer");
  manager.branch("a1");
  assert.ok(manager.buildSessionProjection().messages.some((message) => JSON.stringify(message).includes("old answer")));
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
  assert.equal(hash(path), before);
});

test("冷元数据保留 JSON 自有的特殊键，不通过原型 setter 写属性", (t) => {
  const { path, entries } = fixture(t);
  const entry = entries.find((entry) => entry.id === "a1");
  Object.defineProperty(entry, "__proto__", { value: "entry marker", enumerable: true });
  Object.defineProperty(entry.message, "__proto__", { value: "message marker", enumerable: true });
  entry.message.usage = { ...entry.message.usage, extra: { nested: [{ value: 1 }] } };
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const manager = openRuntimeSessionManager(path, 0);
  assert.deepEqual(plain(manager.getEntry("a1")), entry);
  assert.throws(() => { manager.getEntry("a1").message.usage.extra.nested[0].value = 2; }, TypeError);
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("连续压缩推进热区，旧分支仍能导航，追加不重写原文件前缀", (t) => {
  const { path } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const before = readFileSync(path);
  const user = manager.appendMessage({ role: "user", content: "第二轮", timestamp: 2 });
  const second = manager.appendCompaction("第二份摘要", user, 60000);
  const storage = getRuntimeEntryStorage(manager);
  assert.ok(storage.stats().coldEntries >= 7);
  assert.ok(readFileSync(path).subarray(0, before.length).equals(before));
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
  manager.branch("side");
  assert.ok(manager.buildSessionProjection().messages.some((message) => JSON.stringify(message).includes("旧分支")));
  manager.branch(second);
  assert.ok(manager.buildSessionProjection().messages.some((message) => JSON.stringify(message).includes("第二份摘要")));
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("切到未压缩旧分支时，保留量估算包含完整的有效模型输入", (t) => {
  const { path, old } = fixture(t, { large: true });
  const manager = openRuntimeSessionManager(path, 0);
  const storage = getRuntimeEntryStorage(manager);
  assert.ok(storage.stats().retainedPayloadBytes < 10_000);
  manager.branch("side");
  assert.ok(storage.stats().retainedPayloadBytes >= Buffer.byteLength(old));
  assert.ok(storage.estimatedRetainedBytes() >= Buffer.byteLength(old));
  manager.branch("latest");
  assert.ok(storage.stats().retainedPayloadBytes < 10_000);
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("同 ID 的冷正文外部改写会被识别，不能从新磁盘自证正确或继续写入", (t) => {
  const { path } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const inspector = new SessionDiskInspector(manager, true);
  assert.equal(inspector.inspect(path), "current");
  writeFileSync(path, readFileSync(path, "utf8").replace("旧正文", "新正文"));
  assert.equal(inspector.inspect(path), "changed");
  const before = hash(path);
  assert.throws(() => manager.appendMessage({ role: "user", content: "不得发送", timestamp: 2 }), /冷历史快照/);
  assert.equal(hash(path), before);
  assert.equal(manager.getEntryCount(), 7);
});

test("外部追加不会被当成自己的追加登记", (t) => {
  const { path } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  appendFileSync(path, JSON.stringify(message("foreign", "latest", "user", "external")) + "\n");
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "changed");
  assert.throws(() => manager.appendCustomEntry("test", {}), /冷历史快照/);
});

test("登记的文件头改写经完整验证后更新偏移，冷正文和后续追加仍正确", (t) => {
  const { path, old } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const inspector = new SessionDiskInspector(manager, true);
  assert.equal(inspector.inspect(path), "current");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  const header = { ...JSON.parse(lines[0]), parentSession: "/long/".repeat(30) + "parent.jsonl" };
  lines[0] = JSON.stringify(header);
  writeFileSync(path, lines.join("\n") + "\n");
  inspector.adoptSelfAuthoredRewrite({ header });
  assert.equal(inspector.inspect(path), "current");
  assert.equal(manager.getEntry("u1").message.content, old);
  manager.appendMessage({ role: "user", content: "after rewrite", timestamp: 3 });
  assert.equal(inspector.inspect(path), "current");
});

test("热区对象意外改变仍会触发冲突，不能被持久化指纹遮蔽", (t) => {
  const { path } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  manager.getEntry("latest").message.content[0].text = "mutated";
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "changed");
});

test("SDK 文件级分支通过原子重写完整保存冷历史，不截断源文件", (t) => {
  const { path, old } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const before = hash(path);
  const branched = manager.createBranchedSession("latest");
  assert.ok(branched && branched !== path);
  assert.equal(hash(path), before);
  assert.equal(manager.getEntry("u1").message.content, old);
  assert.equal(new SessionDiskInspector(manager, true).inspect(branched), "current");
  assert.equal(SessionManager.open(branched).getEntry("u1").message.content, old);
});

test("同一源文件原子重写不会先清空冷正文的 backing file", (t) => {
  const { path, old } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const before = hash(path);
  getRuntimeEntryStorage(manager).rewriteFile([manager.getHeader(), ...manager.getEntries()], path);
  assert.equal(hash(path), before);
  assert.equal(manager.getEntry("u1").message.content, old);
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("重置和重新打开会话继续使用正常 SDK 生命周期", (t) => {
  const { path } = fixture(t);
  const manager = openRuntimeSessionManager(path, 0);
  const newPath = manager.newSession();
  manager.appendMessage({ role: "user", content: "new session", timestamp: 4 });
  assert.equal(SessionManager.open(newPath).getEntries().length, 1);
  manager.setSessionFile(path);
  assert.equal(manager.getSessionId(), "storage-test");
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("未压缩会话仍保留完整模型输入，首次压缩后可卸载旧正文", (t) => {
  const { path } = fixture(t, { compacted: false });
  const normal = SessionManager.open(path);
  const manager = openRuntimeSessionManager(path, 0);
  assert.deepEqual(plain(manager.buildSessionProjection()), plain(normal.buildSessionProjection()));
  manager.appendCompaction("retain none", null, 90000);
  assert.ok(getRuntimeEntryStorage(manager).stats().coldEntries >= 6);
  assert.equal(new SessionDiskInspector(manager, true).inspect(path), "current");
});

test("新建后逐渐长大的会话也在压缩边界启用存储，不只优化重开", (t) => {
  const { root } = fixture(t);
  const manager = SessionManager.create(root, root);
  attachRuntimeEntryStorage(manager, 0);
  manager.appendMessage({ role: "user", content: "old".repeat(1000), timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: 2, provider: "test", model: "model", usage, stopReason: "stop" });
  manager.appendCompaction("summary", null, 50000);
  assert.ok(getRuntimeEntryStorage(manager).stats().coldEntries >= 2);
  assert.equal(new SessionDiskInspector(manager, true).inspect(manager.getSessionFile()), "current");
});

test("SDK 补丁可幂等验证，源代码不匹配时拒绝应用", () => {
  const source = readFileSync(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js", import.meta.url), "utf8");
  assert.equal(patchPiSdkEntryStorage(source).status, "already-patched");
  assert.throws(() => patchPiSdkEntryStorage("export class SessionManager {}"), /differs/);
  const statisticsSource = readFileSync(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js", import.meta.url), "utf8");
  assert.equal(patchPiSdkEntryStatistics(statisticsSource).status, "already-patched");
  assert.throws(() => patchPiSdkEntryStatistics("export class AgentSession {}"), /differs/);
});


test("真实 SDK 提示与手动压缩使用相同上下文，连续运行不破坏冷目录", async (t) => {
  const { path, root, entries } = fixture(t, { large: true });
  entries.find((entry) => entry.id === "a1").message.content = [
    { type: "text", text: "old assistant payload".repeat(60_000) },
    { type: "toolCall", id: "old-call", name: "read", arguments: {} },
  ];
  entries.find((entry) => entry.id === "side").message.content.push({ type: "toolCall", id: "side-call", name: "read", arguments: {} });
  entries.splice(5, 0, message("no-tools", "u1", "assistant", "assistant without tools"));
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const before = readFileSync(path);
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const faux = fauxProvider({ models: [{ id: "cold-runtime", contextWindow: 128000 }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 0, reserveTokens: 128 }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const sessionManager = openRuntimeSessionManager(path, 0);
  const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime,
    model: faux.getModel(), sessionManager, settingsManager, resourceLoader, tools: [] });
  t.after(() => session.dispose());
  const { computeSessionStats } = await jiti.import("./session-stats.ts");
  const { POST } = await jiti.import("../app/api/sessions/stats/route.ts");
  const previousRegistry = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[session.sessionId, { isAlive: () => true, inner: session }]]);
  t.after(() => { globalThis.__piSessions = previousRegistry; });
  const expected = () => computeSessionStats(SessionManager.open(path).getEntries());
  const baseline = expected();
  assert.equal(baseline.toolCalls, 2);
  let reads = 0;
  const storage = getRuntimeEntryStorage(sessionManager);
  const body = storage.body;
  const spy = t.mock.method(storage, "body", function (...args) { reads++; return body.apply(this, args); });
  assert.ok(Array.isArray(sessionManager.getEntry("a1").message.content));
  assert.ok(reads > 0, "探针必须捕捉真实冷正文读取");
  reads = 0;
  const poll = async () => {
    const response = await POST(new Request("http://localhost/api/sessions/stats", { method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify({ ids: [session.sessionId] }) }));
    assert.equal(response.status, 200);
    return (await response.json()).stats[session.sessionId];
  };
  const first = await poll();
  assert.equal(first.toolCalls, baseline.toolCalls);
  assert.deepEqual(first.tokens, baseline.tokens);
  assert.equal(reads, 0, "首次统计不读取压缩前的助手正文");
  sessionManager.appendSessionInfo("invalidate stats cache");
  const second = await poll();
  assert.equal(second.toolCalls, baseline.toolCalls);
  assert.deepEqual(second.tokens, baseline.tokens);
  assert.equal(reads, 0, "新增条目使统计缓存失效后仍不读取旧助手正文");
  const sdkStats = session.getSessionStats();
  assert.equal(sdkStats.toolCalls, baseline.toolCalls);
  assert.deepEqual(sdkStats.tokens, baseline.tokens);
  assert.equal(reads, 0, "SDK 统计同样不读取旧助手正文");
  spy.mock.restore();
  const contexts = [];
  faux.setResponses([(context) => { contexts.push(plain(context.messages)); return fauxAssistantMessage("new answer"); }]);
  await session.prompt("new request");
  assert.equal(contexts.length, 1);
  assert.match(JSON.stringify(contexts[0]), /压缩摘要/);
  assert.match(JSON.stringify(contexts[0]), /保留消息/);
  assert.doesNotMatch(JSON.stringify(contexts[0]), /旧正文/);
  faux.setResponses([fauxAssistantMessage("second summary"), fauxAssistantMessage("turn prefix summary")]);
  await session.compact("test compaction");
  assert.ok(getRuntimeEntryStorage(sessionManager).stats().coldEntries > 4);
  assert.equal(new SessionDiskInspector(sessionManager, true).inspect(path), "current");
  assert.ok(readFileSync(path).subarray(0, before.length).equals(before));
});
