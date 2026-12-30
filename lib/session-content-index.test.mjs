import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  deleteSessionContentIndex,
  getSessionContentIndex,
  pruneOrphanSessionContentIndexes,
  readIndexedContextPage,
  readIndexedSessionDetails,
  readIndexedSessionFullView,
  readIndexedSessionUsageSummary,
  resetSessionContentIndexesForTests,
} = await jiti.import("./session-content-index.ts");

const line = (value) => `${JSON.stringify(value)}\n`;

test("定位只读取目标附近的索引记录，旁支不读正文，超大工具结果不挤走目标", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-indexed-jump-"));
  const file = join(root, "session.jsonl");
  t.after(() => rm(root, { recursive: true, force: true }));
  // 窗口之外的记录故意指向不存在的正文，误读任何一行都会失败。
  const records = Array.from({ length: 10000 }, (_, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null,
    type: "message", previewRole: "user", offset: 100000, length: 100 }));
  const target = records[5];
  const text = line({ ...target, message: { role: "user", content: "needle" } });
  await writeFile(file, text);
  target.offset = 0;
  target.length = Buffer.byteLength(text);
  for (const index of [4, 6]) Object.assign(records[index], { length: 9 * 1024 * 1024, previewRole: undefined });
  records.push({ ...target, id: "sibling", offset: 100000 });
  const index = { records, leafId: "e9999", ownStats: { tokens: {} } };
  const hit = await readIndexedContextPage(file, { tail: 50, through: "e5" }, index);
  assert.deepEqual(hit.entries.map((entry) => entry.id), ["e5"]);
  assert.equal(hit.newerEntryId, "e7");
  const miss = await readIndexedContextPage(join(root, "missing"), { tail: 50, through: "sibling" }, index);
  assert.equal(miss.targetMissing, true);
  assert.deepEqual(miss.entries, []);
});

test("持久化索引按祖先分页，并在追加和进程缓存重置后保持正确", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-index-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const filePath = join(root, "session.jsonl");
  const rows = [line({ type: "session", version: 3, id: "indexed", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" })];
  let parentId = null;
  for (let index = 0; index < 80; index += 1) {
    const id = `e${index}`;
    rows.push(line({
      type: "message",
      id,
      parentId,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index + 1)).toISOString(),
      message: { role: "user", content: `message ${index}`, timestamp: index + 1 },
    }));
    parentId = id;
  }
  await writeFile(filePath, rows.join(""));
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const first = await readIndexedContextPage(filePath, { tail: 10 });
  assert.deepEqual(first.entries.map((entry) => entry.id), Array.from({ length: 10 }, (_, i) => `e${70 + i}`));
  assert.equal(first.leafId, "e79");
  const older = await readIndexedContextPage(filePath, { before: "e70", tail: 10 });
  assert.deepEqual(older.entries.map((entry) => entry.id), Array.from({ length: 10 }, (_, i) => `e${60 + i}`));

  const beforeAppendVersion = first.version;
  await appendFile(filePath, '{"type":"message","id":"partial"');
  const partial = await getSessionContentIndex(filePath);
  assert.equal(partial.leafId, "e79");
  await appendFile(filePath, ',"parentId":"e79","timestamp":"2026-01-01T00:02:00.000Z","message":{"role":"assistant","content":"done"}}\n');
  const appended = await readIndexedContextPage(filePath, { tail: 1 });
  assert.equal(appended.entries.at(-1).id, "partial");
  assert.notEqual(appended.version, beforeAppendVersion);

  resetSessionContentIndexesForTests();
  const restored = await readIndexedContextPage(filePath, { tail: 1 });
  assert.equal(restored.entries.at(-1).id, "partial");
  assert.equal(restored.version, appended.version);
  const details = await readIndexedSessionDetails(filePath);
  assert.equal(details.leafId, "partial");
  assert.ok(details.tree.length > 0);
});

test("同版同叶重复读尾页不再遍历旧祖先，翻页与换叶单独计数", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-page-reuse-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "branch.jsonl");
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: String(i), parentId: i ? String(i - 1) : null,
    type: "message", message: { role: "user", content: String(i) } }));
  await writeFile(file, rows.map(line).join(""));
  let reads = 0;
  let offset = 0;
  const records = rows.map(row => {
    const length = Buffer.byteLength(line(row));
    const record = { id: row.id, get parentId() { reads++; return row.parentId; }, type: row.type,
      turn: { role: "user" }, previewRole: "user", offset, length };
    offset += length;
    return record;
  });
  const index = { records, leafId: "499", ownStats: { tokens: {} } };
  const page = async (options = {}) => {
    const result = await readIndexedContextPage(file, { tail: 5, ...options }, index);
    return result.turnsBefore(result.entries[0].id);
  };
  assert.equal(await page(), 495);
  reads = 0;
  assert.equal(await page(), 495);
  assert.ok(reads < 50, `重复读取访问了 ${reads} 次父指针`);
  assert.equal(await page({ before: "495" }), 490);
  assert.equal(await page({ leafId: "100" }), 96);
  assert.equal(await page(), 495);
});

test("分支设置、详情版本和整文件重写保持一致", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-branch-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const filePath = join(root, "branch.jsonl");
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(filePath, [
    { type: "session", version: 3, id: "branch", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "model_change", id: "model", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", provider: "openai", modelId: "gpt-test" },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: "2026-01-01T00:00:02.000Z", thinkingLevel: "high" },
    { type: "message", id: "user", parentId: "thinking", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: "question" } },
    { type: "message", id: "left", parentId: "user", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "left" }] } },
    { type: "message", id: "right", parentId: "user", timestamp: "2026-01-01T00:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "right" }] } },
  ].map(line).join(""));

  const page = await readIndexedContextPage(filePath, { leafId: "left", tail: 20 });
  assert.deepEqual(page.entries.map((entry) => entry.id), ["model", "thinking", "user", "left"]);
  assert.deepEqual(page.settings, { thinkingLevel: "high", model: { provider: "openai", modelId: "gpt-test" } });
  const details = await readIndexedSessionDetails(filePath);
  assert.equal(details.version, page.version);
  assert.equal(details.leafId, "right");

  await writeFile(filePath, [
    line({ type: "session", version: 3, id: "branch", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" }),
    line({ type: "message", id: "replacement", parentId: null, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "rewritten" } }),
  ].join(""));
  const rewritten = await readIndexedContextPage(filePath, { tail: 20 });
  assert.deepEqual(rewritten.entries.map((entry) => entry.id), ["replacement"]);
  assert.notEqual(rewritten.version, page.version);
});

test("索引分页按完整祖先链统计页前轮次，规则与聊天分组一致（#791）", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-index-turns-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const filePath = join(root, "session.jsonl");
  const rows = [line({ type: "session", version: 3, id: "turns", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" })];
  let parentId = null;
  const push = (entry) => {
    rows.push(line({ ...entry, parentId, timestamp: "2026-01-01T00:00:01.000Z" }));
    parentId = entry.id;
  };
  // 20 轮：每轮一条用户消息和一条回复；第 5 轮之后插入一条子代理完成通知（同样开启一轮）
  // 和一条 display:false 的自定义消息（不算一轮）。
  for (let turn = 0; turn < 20; turn += 1) {
    push({ type: "message", id: `u${turn}`, message: { role: "user", content: `q${turn}` } });
    push({ type: "message", id: `a${turn}`, message: { role: "assistant", content: [{ type: "text", text: `r${turn}` }] } });
    if (turn === 4) {
      push({ type: "custom_message", id: "notice", customType: "pi-web:subagent-notification", content: "done", display: true });
      push({ type: "custom_message", id: "hidden", customType: "extension-context", content: "for the model", display: false });
    }
  }
  await writeFile(filePath, rows.join(""));
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const page = await readIndexedContextPage(filePath, { tail: 4 });
  assert.deepEqual(page.entries.map((entry) => entry.id), ["u18", "a18", "u19", "a19"]);
  // 页前：u0..u17 共 18 条用户消息，加 1 条显示的子代理通知；隐藏消息不计。
  assert.equal(page.turnsBefore("u18"), 19);
  assert.equal(page.turnsBefore("u0"), 0);
  assert.equal(page.turnsBefore("u5"), 6);
});


test("Shadow 会话开关跨分页、分支和索引重载恢复，并跟随最后一次有效切换", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-shadow-index-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  const filePath = join(root, "shadow.jsonl");
  const rows = [{ type: "session", version: 3, id: "shadow", cwd: root }];
  const toggle = (id, enabled) => ({ type: "custom", customType: "pi-web-shadow-mind-state", id, parentId: null, data: { enabled } });
  rows.push(toggle("off", false));
  for (let i = 0; i < 70; i++) rows.push({ type: "message", id: "u" + i, parentId: i ? "u" + (i - 1) : "off", message: { role: "user", content: "hi" } });
  await writeFile(filePath, rows.map(line).join(""));
  const first = await readIndexedContextPage(filePath, { tail: 1 });
  assert.equal(first.shadowMindEnabled, false);
  assert.equal(first.entries.some((entry) => entry.id === "off"), false, "开关记录已在分页窗口之外");
  resetSessionContentIndexesForTests();
  assert.equal((await readIndexedContextPage(filePath, { tail: 1 })).shadowMindEnabled, false);
  await appendFile(filePath, line(toggle("on", true)));
  assert.equal((await readIndexedContextPage(filePath, { leafId: "u2", tail: 1 })).shadowMindEnabled, true, "查看旧分支不回退会话开关");
  await appendFile(filePath, line(toggle("invalid", "false")));
  assert.equal((await readIndexedContextPage(filePath, { before: "u3", tail: 1 })).shadowMindEnabled, true);
  await appendFile(filePath, line(toggle("off-again", false)));
  assert.equal((await readIndexedContextPage(filePath, { tail: 1 })).shadowMindEnabled, false);
});

test("内容索引在内存里按 LRU 保留有上限，浏览过的会话不会一直驻留", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-index-lru-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  // 每个文件一进一出，跑过上限就好：索引已落盘，淘汰只是下次重新读一遍。
  for (let index = 0; index < 40; index += 1) {
    const filePath = join(root, `session-${index}.jsonl`);
    await writeFile(filePath, line({ type: "session", version: 3, id: `s${index}`, cwd: root, timestamp: "2026-01-01T00:00:00.000Z" })
      + line({ type: "message", id: "e0", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1 } }));
    await getSessionContentIndex(filePath);
  }
  assert.ok(globalThis.__piSessionContentIndexes.size <= 32, `实际 ${globalThis.__piSessionContentIndexes.size} 份`);
  // 最近用过的还在缓存里。
  assert.ok([...globalThis.__piSessionContentIndexes.keys()].some((key) => key.endsWith("session-39.jsonl")));
});

test("一次大纲请求只打开一次会话文件", async () => {
  const source = await readFile(new URL("./session-content-index.ts", import.meta.url), "utf8");
  const outlineReader = source.slice(source.indexOf("export async function readIndexedBranchOutlineRecords"));
  // 一次请求开一个描述符，逐条补读候选回答复用同一个。
  assert.match(outlineReader, /const reader = openRecordReader\(filePath\);/);
  assert.match(outlineReader, /finally \{\s*reader\.close\(\);/);
  assert.match(outlineReader, /entry = reader\.read\(\[record\]\)\[0\];/);
  assert.doesNotMatch(outlineReader, /readRecords\(filePath/);
});


test("索引按需提供用量统计（含 side chat 边界）与完整视图元数据", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-index-meta-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const filePath = join(root, "side.jsonl");
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(filePath, [
    { type: "session", version: 3, id: "side-1", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "custom", customType: "pi-web:side", id: "side-meta", parentId: null, timestamp: "2026-01-01T00:10:00.000Z", data: { version: 1, parentSessionId: "parent-1", createdAt: "2026-01-01T00:10:00.000Z" } },
    // 继承的历史消息（时间戳 <= createdAt），不计入自有统计
    { type: "message", id: "old-u", parentId: "side-meta", timestamp: "2026-01-01T00:05:00.000Z", message: { role: "user", content: "inherited" } },
    { type: "message", id: "old-a", parentId: "old-u", timestamp: "2026-01-01T00:05:30.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "t0", name: "read", arguments: {} }], usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0, cost: { total: 9.9 } } } },
    // 侧聊自有记录（时间戳 > createdAt）
    { type: "session_info", id: "info-1", parentId: "old-a", timestamp: "2026-01-01T00:10:05.000Z", name: "  My Side Chat  " },
    { type: "custom", customType: "test:note", id: "obs-1", parentId: "info-1", timestamp: "2026-01-01T00:10:06.000Z", data: { version: 1 } },
    // 已下线功能的旧交互记录：体积很大，不能当作元数据同步读取。
    { type: "custom", customType: "pi-web:session-observer", id: "obs-legacy", parentId: "obs-1", timestamp: "2026-01-01T00:10:07.000Z", data: { version: 1, sessionId: "side-1", kind: "interaction", interaction: { input: "x".repeat(200_000) } } },
    { type: "message", id: "own-u", parentId: "obs-legacy", timestamp: "2026-01-01T00:11:00.000Z", message: { role: "user", content: "new question" } },
    { type: "message", id: "own-a", parentId: "own-u", timestamp: "2026-01-01T00:11:20.000Z", message: { role: "assistant", content: [{ type: "text", text: "answer" }, { type: "toolCall", id: "t1", name: "grep", arguments: {} }], usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, cost: { total: 0.015 } } } },
  ].map(line).join(""));

  const summary = await readIndexedSessionUsageSummary(filePath);
  assert.deepEqual(summary.tokens, { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, total: 160 });
  assert.equal(summary.cost, 0.015);
  assert.equal(summary.toolCalls, 1);
  assert.equal(summary.totalActiveMs, 20_000);


  const fullView = await readIndexedSessionFullView(filePath, { tail: 10 });
  assert.equal(fullView.sessionName, "My Side Chat");
  assert.equal(fullView.firstUserMessage, "inherited");
  assert.equal(fullView.stats.tokens.total, 160);
  assert.deepEqual((await readIndexedContextPage(filePath, { tail: 1 })).stats, fullView.stats);
  assert.deepEqual(fullView.metaEntries.map((e) => e.id), ["side-meta", "obs-1"], "旧观察员记录不进元数据");
  // 首屏只读尾页，轮次编号要按索引里的完整祖先链算，否则 minimap 从 1 重新编号。
  assert.equal(fullView.turnsBefore("old-u"), 0);
  assert.equal(fullView.turnsBefore("own-u"), 1);

  // 增量追加后缓存与落盘索引同步更新
  await appendFile(filePath, [
    { type: "session_info", id: "info-2", parentId: "own-a", timestamp: "2026-01-01T00:12:00.000Z", name: "Renamed" },
  ].map(line).join(""));
  assert.equal((await readIndexedSessionFullView(filePath, { tail: 10 })).sessionName, "Renamed");
  resetSessionContentIndexesForTests();
  assert.equal((await readIndexedSessionFullView(filePath, { tail: 10 })).sessionName, "Renamed");
});


test("超大的自定义记录行也能建索引，且支持删除与孤儿索引 GC", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-index-gc-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const keepPath = join(root, "keep.jsonl");
  const orphanPath = join(root, "orphan.jsonl");
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const hugePayload = "x".repeat(24 * 1024);
  await writeFile(keepPath, [
    { type: "session", version: 3, id: "keep", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } },
    { type: "custom", customType: "test:big-record", id: "obs-big", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", data: { version: 1, payload: hugePayload } },
    { type: "message", id: "a1", parentId: "obs-big", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
  ].map(line).join(""));
  await writeFile(orphanPath, [
    { type: "session", version: 3, id: "orphan", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "message", id: "o1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "bye" } },
  ].map(line).join(""));

  const keepIndex = await getSessionContentIndex(keepPath);
  assert.deepEqual(keepIndex.records.map((r) => r.id), ["u1", "obs-big", "a1"]);
  assert.equal(keepIndex.records[1].customType, "test:big-record");

  await getSessionContentIndex(orphanPath);
  await rm(orphanPath, { force: true });
  const pruned = pruneOrphanSessionContentIndexes();
  assert.equal(pruned, 1);
  // 原文件仍在的索引不被误删
  assert.equal(pruneOrphanSessionContentIndexes(), 0);

  deleteSessionContentIndex(keepPath);
  assert.equal(globalThis.__piSessionContentIndexes?.has(keepPath) ?? false, false);
});

test("索引构建期间删除索引，不会被在途的异步写入重新发布", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-index-delete-race-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  const filePath = join(root, "session.jsonl");
  await writeFile(filePath, line({ type: "session", version: 3, id: "race", cwd: root })
    + line({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "hi" } }));
  const pending = getSessionContentIndex(filePath);
  deleteSessionContentIndex(filePath);
  await assert.rejects(pending, /构建已失效/);
  assert.equal(globalThis.__piSessionContentIndexes?.has(filePath) ?? false, false);
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(join(root, "pi-web-session-content-index-v1")), []);
  assert.equal((await getSessionContentIndex(filePath)).leafId, "u1");
});

test("平均吐字速度按整条分支算，翻页改不了它", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-content-throughput-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const filePath = join(root, "session.jsonl");
  const rows = [line({ type: "session", version: 3, id: "throughput", cwd: root, timestamp: "2026-01-01T00:00:00.000Z" })];
  const answer = (id, parentId, output, durationMs) => line({
    type: "message",
    id,
    parentId,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, rows.length + 1)).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "hi" }], provider: "p", model: "m", durationMs, usage: { input: 1, output, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
  });
  // 压缩前那条回答不该再计入。
  rows.push(answer("a0", null, 100, 2_000));
  rows.push(line({ type: "compaction", id: "c0", parentId: "a0", timestamp: "2026-01-01T00:00:00.000Z", summary: "s", tokensBefore: 10, firstKeptEntryId: "a0" }));
  let parentId = "c0";
  rows.push(answer("a1", parentId, 50, 1_000));
  parentId = "a1";
  // 中间塞满用户消息：默认一页只看得到最后几条，早期回答被挤出窗口。
  for (let index = 0; index < 20; index += 1) {
    const id = `u${index}`;
    rows.push(line({ type: "message", id, parentId, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString(), message: { role: "user", content: `m${index}`, timestamp: index } }));
    parentId = id;
  }
  rows.push(answer("a2", parentId, 30, 1_500));
  await writeFile(filePath, rows.join(""));
  t.after(async () => {
    resetSessionContentIndexesForTests();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const expected = { outputTokens: 80, generationMs: 2_500 };
  const tailPage = await readIndexedContextPage(filePath, { tail: 1 });
  assert.equal(tailPage.entries.length, 1);
  assert.deepEqual(tailPage.throughput, expected);

  // 放大窗口与向上翻页都只改展示，速度不变。
  for (const page of [
    await readIndexedContextPage(filePath, { tail: 50 }),
    await readIndexedContextPage(filePath, { before: tailPage.entries[0].id, tail: 50 }),
  ]) {
    assert.deepEqual(page.throughput, expected);
  }
});
