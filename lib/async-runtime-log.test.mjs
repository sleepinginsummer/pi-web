import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { createAsyncRuntimeLog, MAX_PENDING_BYTES } = require("../bin/async-runtime-log.js");

class FakeWorker extends EventEmitter {
  messages = [];
  referenced = false;
  ref() { this.referenced = true; }
  unref() { this.referenced = false; }
  postMessage(message, transfer) { this.messages.push(structuredClone(message, { transfer })); }
  ack(index) { this.emit("message", { type: "written", id: this.messages[index].id }); }
  async terminate() { this.emit("exit", 0); }
}
function fakeLog(t, options = {}) {
  const worker = new FakeWorker();
  const errors = [];
  const log = createAsyncRuntimeLog("/unused/log", { createWorker: () => worker, onError: e => errors.push(e), ...options });
  t.after(() => log.close());
  return { log, worker, errors };
}

test("主线程写入不调用文件系统；磁盘未确认时业务回调仍可继续", async (t) => {
  for (const method of ["mkdirSync", "lstatSync", "openSync", "writeFileSync", "renameSync", "unlinkSync"]) {
    t.mock.method(fs, method, () => { throw new Error("主线程不应访问磁盘"); });
  }
  const { log, worker } = fakeLog(t);
  assert.equal(log.write("pending"), true);
  let ran = false;
  await new Promise(resolve => setImmediate(() => { ran = true; resolve(); }));
  assert.equal(ran, true);
  assert.equal(log.snapshot().pendingBytes, 7);
  worker.ack(0);
  assert.equal(await log.flush(), true);
  assert.equal(worker.referenced, false);
});

test("字节和条数共同限制积压；恢复后记省略量，flush 等这条标记写完", async (t) => {
  const { log, worker } = fakeLog(t, { maxPendingBytes: 8, maxPendingMessages: 2 });
  assert.equal(log.write("1234"), true);
  assert.equal(log.write("5678"), true);
  assert.equal(log.write("dropped"), false);
  assert.equal(log.snapshot().pendingBytes, 8);
  let flushed = false;
  const pending = log.flush().then(result => { flushed = result; });
  worker.ack(0);
  assert.equal(worker.messages[2].omittedBytes, 7);
  worker.ack(1);
  await Promise.resolve();
  assert.equal(flushed, false);
  worker.ack(2);
  await pending;
  assert.equal(flushed, true);
  assert.equal(log.snapshot().pendingBytes, 0);
});

test("大量极短日志也不会让消息元数据无限增长", async (t) => {
  const { log, worker } = fakeLog(t, { maxPendingMessages: 4 });
  for (let i = 0; i < 100; i++) log.write("a");
  assert.equal(worker.messages.length, 4);
  assert.equal(log.snapshot().pendingBytes, 4);
  for (let index = 0; index < worker.messages.length; index++) worker.ack(index);
  assert.equal(await log.flush(), true);
});

test("巨量 Buffer 只转移截断后的独立内存，不转移原始业务缓冲区", async (t) => {
  const { log, worker } = fakeLog(t);
  const original = Buffer.alloc(10 * 1024 * 1024, "x");
  log.write(original);
  const message = worker.messages[0];
  assert.equal(message.data.buffer.byteLength, 256 * 1024);
  assert.equal(original.length, 10 * 1024 * 1024);
  assert.ok(log.snapshot().pendingBytes <= MAX_PENDING_BYTES);
  assert.equal(message.omittedBytes, original.length - message.data.byteLength);
  worker.ack(0);
  assert.equal(await log.flush(), true);
});

test("线程失败不抛到业务调用方，也不回退同步磁盘写入", async (t) => {
  const { log, worker, errors } = fakeLog(t);
  log.write("pending");
  const flushed = log.flush();
  worker.emit("error", new Error("worker failed"));
  assert.equal(await flushed, false);
  assert.equal(log.write("later"), false);
  assert.equal(errors.length, 1);
});

test("停止收尾有期限，磁盘无响应也不会无限等待", async (t) => {
  const { log, worker } = fakeLog(t, { flushTimeoutMs: 10 });
  log.write("pending");
  assert.equal(await log.flush(), false);
  assert.equal(worker.referenced, false);
  worker.ack(0);
});

test("真实 worker 按顺序落盘并能排空关闭", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pi-async-log-"));
  const file = join(dir, "prod.log");
  const log = createAsyncRuntimeLog(file);
  t.after(async () => { await log.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  log.write("first\n");
  log.write("second\n");
  assert.equal(await log.flush(), true);
  assert.equal(fs.readFileSync(file, "utf8"), "first\nsecond\n");
});
