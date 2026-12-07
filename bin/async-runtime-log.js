"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Worker } = require("node:worker_threads");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");

const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_CHUNK_BYTES = 256 * 1024;
const FLUSH_TIMEOUT_MS = 2_000;

/** 主线程不访问文件系统。未确认的数据（含 worker 消息队列）共同受 4MiB 上限约束。 */
function createAsyncRuntimeLog(file, {
  maxPendingBytes = MAX_PENDING_BYTES,
  maxPendingMessages = 1_024,
  flushTimeoutMs = FLUSH_TIMEOUT_MS,
  createWorker = (workerFile, options) => new Worker(workerFile, options),
  onError = () => {},
} = {}) {
  const worker = createWorker(path.join(__dirname, "runtime-log-worker.js"), { workerData: { file } });
  let failed = false;
  let pendingBytes = 0;
  let sequence = 0;
  let acknowledged = 0;
  let droppedBytes = 0;
  let idleTimer;
  const pending = new Map();
  const waiters = new Set();

  const settleWaiters = () => {
    for (const waiter of waiters) {
      if (failed || acknowledged >= waiter.target) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(!failed);
      }
    }
  };
  const keepAliveWhileWriting = () => {
    worker.ref();
    clearTimeout(idleTimer);
    // 卡死的磁盘不能因为一个日志线程让服务无限期无法退出。
    idleTimer = setTimeout(() => worker.unref(), flushTimeoutMs);
    idleTimer.unref();
  };
  const fail = (error) => {
    if (failed) return;
    failed = true;
    pending.clear();
    pendingBytes = 0;
    clearTimeout(idleTimer);
    worker.unref();
    settleWaiters();
    onError(error);
  };

  const send = (data, omittedBytes = 0) => {
    const id = ++sequence;
    pending.set(id, data.byteLength);
    pendingBytes += data.byteLength;
    keepAliveWhileWriting();
    // 独立 ArrayBuffer 后转移所有权，避免 subarray/Buffer 池让小日志复制整块底层大缓冲区。
    const owned = new Uint8Array(data.byteLength);
    owned.set(data);
    try { worker.postMessage({ type: "write", id, data: owned, omittedBytes }, [owned.buffer]); }
    catch (error) { fail(error); return false; }
    return true;
  };

  worker.on("message", (message) => {
    if (message.type === "error") { fail({ code: message.code }); void worker.terminate(); return; }
    if (message.type !== "written" || !pending.has(message.id)) return;
    pendingBytes -= pending.get(message.id);
    pending.delete(message.id);
    acknowledged = message.id;
    if (droppedBytes > 0 && pending.size < maxPendingMessages) {
      const omitted = droppedBytes;
      droppedBytes = 0;
      send(Buffer.alloc(0), omitted);
      for (const waiter of waiters) if (waiter.target >= message.id) waiter.target = sequence;
    }
    settleWaiters();
    if (pending.size === 0) {
      clearTimeout(idleTimer);
      worker.unref();
    } else keepAliveWhileWriting();
  });
  worker.on("error", fail);
  worker.on("exit", (code) => {
    if (!failed) fail({ code: `log_worker_exit_${code}` });
  });
  worker.unref();

  return {
    write(chunk, encoding) {
      if (failed) return false;
      // 先限长再复制，避免超大单次输出在主线程创建同样大的消息副本。
      const originalBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
      if (originalBytes === 0) return true;
      const limit = Math.min(MAX_CHUNK_BYTES, maxPendingBytes);
      let data = Buffer.isBuffer(chunk) ? chunk.subarray(-limit) : Buffer.from(chunk.slice(-limit), encoding);
      if (data.length > limit) data = data.subarray(-limit);
      droppedBytes += originalBytes - data.length;
      if (pendingBytes + data.length > maxPendingBytes || pending.size >= maxPendingMessages) {
        droppedBytes += data.length;
        return false;
      }
      const omitted = droppedBytes;
      droppedBytes = 0;
      return send(data, omitted);
    },
    flush() {
      if (failed) return Promise.resolve(false);
      if (pending.size === 0) return Promise.resolve(true);
      const target = sequence;
      return new Promise((resolve) => {
        const waiter = { target, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter);
          worker.unref();
          resolve(false);
        }, flushTimeoutMs);
        waiters.add(waiter);
      });
    },
    async close() {
      const flushed = await this.flush();
      failed = true;
      clearTimeout(idleTimer);
      settleWaiters();
      await worker.terminate();
      return flushed;
    },
    snapshot() { return { pendingBytes, droppedBytes, failed }; },
  };
}

module.exports = { createAsyncRuntimeLog, MAX_PENDING_BYTES, FLUSH_TIMEOUT_MS };
