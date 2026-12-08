import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { sinceCompactionThroughput, sinceCompactionThroughputFromEntries } = await jiti.import("./session-throughput.ts");
const { formatTokensPerSecond } = await jiti.import("./session-stats-format.ts");

const assistant = (output, durationMs, extra = {}) => ({
  role: "assistant",
  content: [],
  provider: "openai",
  model: "gpt-test",
  timestamp: 1_000,
  usage: { input: 10, output, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  ...(durationMs === undefined ? {} : { durationMs }),
  ...extra,
});

const compaction = { role: "custom", customType: "compaction", content: "摘要", display: true, timestamp: 2_000 };
const user = { role: "user", content: "hi", timestamp: 500 };

test("压缩之后从零累计，压缩前的回答不进速度", () => {
  const messages = [
    user,
    assistant(100, 2_000),
    compaction,
    assistant(60, 2_000),
    assistant(40, 2_000),
  ];
  assert.deepEqual(sinceCompactionThroughput(messages), { outputTokens: 100, generationMs: 4_000 });
});

test("没有压缩卡片时按整个消息列表累计", () => {
  const messages = [user, assistant(30, 1_000), assistant(30, 2_000)];
  assert.deepEqual(sinceCompactionThroughput(messages), { outputTokens: 60, generationMs: 3_000 });
});

test("只有最后一次压缩之后的部分算数", () => {
  const messages = [
    assistant(500, 9_000),
    compaction,
    assistant(80, 4_000),
    compaction,
    assistant(20, 1_000),
  ];
  assert.deepEqual(sinceCompactionThroughput(messages), { outputTokens: 20, generationMs: 1_000 });
});

test("没有 pi 记录的耗时、工具结果和空回答都不参与，且不退化成零耗时", () => {
  const messages = [
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [], usage: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    assistant(200, undefined),
    assistant(0, 3_000),
    assistant(50, 2_500),
  ];
  assert.deepEqual(sinceCompactionThroughput(messages), { outputTokens: 50, generationMs: 2_500 });
});

test("一条可用的回答都没有时不显示速度", () => {
  assert.equal(sinceCompactionThroughput([]), undefined);
  assert.equal(sinceCompactionThroughput([user, compaction, assistant(120, undefined)]), undefined);
  assert.equal(formatTokensPerSecond(undefined), null);
  assert.equal(formatTokensPerSecond({ outputTokens: 0, generationMs: 1_000 }), null);
  assert.equal(formatTokensPerSecond({ outputTokens: 90, generationMs: 0 }), null);
});

test("速度按输出 token 除以生成耗时格式化", () => {
  assert.equal(formatTokensPerSecond({ outputTokens: 246, generationMs: 20_000 }), "12.3 t/s");
  assert.equal(formatTokensPerSecond({ outputTokens: 100, generationMs: 1_000 }), "100.0 t/s");
});

test("按分支回溯统计：压缩点截断，叶子不存在时不显示", () => {
  // 条目按分支链接：leaf 往上回溯，遇到第一条压缩记录就停。
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "t", message });
  const compactionEntry = (id, parentId) => ({ type: "compaction", id, parentId, timestamp: "t", summary: "s", tokensBefore: 1 });
  const entries = [
    entry("a1", null, assistant(100, 2_000)),
    entry("a2", "a1", assistant(500, 9_000)),
    compactionEntry("c1", "a2"),
    entry("a3", "c1", assistant(60, 2_000)),
    entry("a4", "a3", user),
    entry("a5", "a4", assistant(40, 2_000)),
    // 另一条分支上的回答不该算进来。
    entry("b1", "a2", assistant(900, 9_000)),
  ];
  assert.deepEqual(sinceCompactionThroughputFromEntries(entries, "a5"), { outputTokens: 100, generationMs: 4_000 });
  assert.deepEqual(sinceCompactionThroughputFromEntries(entries, "b1"), { outputTokens: 1_500, generationMs: 20_000 });
  assert.deepEqual(sinceCompactionThroughputFromEntries(entries, "a1"), { outputTokens: 100, generationMs: 2_000 });
  assert.equal(sinceCompactionThroughputFromEntries(entries, "missing"), undefined);
  assert.equal(sinceCompactionThroughputFromEntries(entries, null), undefined);
});
