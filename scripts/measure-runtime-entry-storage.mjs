#!/usr/bin/env node
// 在合成 JSONL 上比较普通 SDK 与冷正文存储的保留堆；不打开或改写用户会话。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, mkdtempSync, openSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url);
const { openRuntimeSessionManager, getRuntimeEntryStorage } = await jiti.import("../lib/runtime-entry-storage.ts");
const child = process.argv.indexOf("--child");
if (child >= 0) {
  if (!global.gc) throw new Error("子进程需要 --expose-gc");
  const [mode, path] = process.argv.slice(child + 1);
  global.gc(); global.gc();
  const before = process.memoryUsage().heapUsed;
  const startedAt = performance.now();
  const manager = mode === "plain" ? SessionManager.open(path) : openRuntimeSessionManager(path);
  const context = manager.buildSessionProjection();
  const loadMs = performance.now() - startedAt;
  global.gc(); global.gc();
  const memory = process.memoryUsage();
  console.log(JSON.stringify({ mode, entries: manager.getEntryCount(), contextMessages: context.messages.length,
    retainedHeapBytes: memory.heapUsed - before, rss: memory.rss, loadMs: Number(loadMs.toFixed(1)),
    storage: getRuntimeEntryStorage(manager)?.stats() }));
} else {
  const sizeOption = process.argv.indexOf("--megabytes");
  const megabytes = sizeOption < 0 ? 128 : Number(process.argv[sizeOption + 1]);
  if (!Number.isInteger(megabytes) || megabytes < 32 || megabytes > 512) throw new Error("--megabytes 必须是 32～512 的整数");
  const artifacts = mkdtempSync(join(tmpdir(), "pi-web-runtime-memory-"));
  const path = join(artifacts, "session.jsonl");
  const fd = openSync(path, "wx", 0o600);
  const expected = createHash("sha256");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };
  const write = (value) => { const line = JSON.stringify(value) + "\n"; expected.update(line); writeFileSync(fd, line); };
  try {
    write({ type: "session", version: 3, id: "memory-bench", cwd: artifacts, timestamp });
    let parentId = null;
    const payload = "x".repeat(256 * 1024);
    for (let index = 0; index < megabytes * 4; index++) {
      const id = "old-" + index;
      const role = index % 2 ? "assistant" : "user";
      write({ type: "message", id, parentId, timestamp, message: { role,
        content: role === "user" ? payload + index : [{ type: "text", text: payload + index }], timestamp: index,
        ...(role === "assistant" ? { provider: "test", model: "model", usage, stopReason: "stop" } : {}) } });
      parentId = id;
    }
    write({ type: "message", id: "keep", parentId, timestamp, message: { role: "user", content: "保留消息", timestamp: 1 } });
    write({ type: "compaction", id: "compact", parentId: "keep", timestamp, firstKeptEntryId: "keep", summary: "测试摘要", tokensBefore: 100000 });
    write({ type: "message", id: "latest", parentId: "compact", timestamp,
      message: { role: "assistant", content: [{ type: "text", text: "最新回复" }], timestamp: 2, provider: "test", model: "model", usage, stopReason: "stop" } });
  } finally { closeSync(fd); }
  const results = ["plain", "cold"].map((mode) => {
    const result = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--child", mode, path], {
      encoding: "utf8", timeout: 120_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return JSON.parse(result.stdout.trim());
  });
  const actual = createHash("sha256");
  for await (const bytes of createReadStream(path)) actual.update(bytes);
  const sourceFilePreserved = actual.digest("hex") === expected.digest("hex");
  console.log(JSON.stringify({ artifacts, fileBytes: statSync(path).size, sourceFilePreserved, results }, null, 2));
  if (!sourceFilePreserved || results[1].retainedHeapBytes >= results[0].retainedHeapBytes * 0.5) process.exitCode = 1;
}
