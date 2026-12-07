"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parentPort, workerData } = require("node:worker_threads");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRuntimeLog } = require("./runtime-log");

// 同步文件操作只存在于工作线程中；主线程不会等待 mkdir/stat/write/轮转/清理。
const log = createRuntimeLog(workerData.file);
const reportFailure = (error) => parentPort.postMessage({ type: "error", code: error.code ?? error.name });
parentPort.on("message", (message) => {
  if (message.type !== "write") return;
  try {
    if (message.omittedBytes > 0) {
      log.write(`[pi-web] 日志写入积压，已省略 ${message.omittedBytes} 字节，业务请求继续执行\n`);
    }
    if (message.data.byteLength > 0) log.write(Buffer.from(message.data));
    parentPort.postMessage({ type: "written", id: message.id });
  } catch (error) {
    reportFailure(error);
  }
});
const timer = setInterval(() => {
  try { log.sweep(); } catch (error) { reportFailure(error); }
}, 60_000);
timer.unref();
