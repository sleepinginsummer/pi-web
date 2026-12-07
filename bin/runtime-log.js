"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createAsyncRuntimeLog } = require("./async-runtime-log");

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const ROTATE_BYTES = 10 * 1024 * 1024;

/** 只管理指定文件及本模块的轮转文件；不扫描或删除同目录下的其他文件。 */
function createRuntimeLog(file, { now = Date.now, maxBytes = MAX_TOTAL_BYTES, rotateBytes = ROTATE_BYTES, retentionMs = RETENTION_MS } = {}) {
  const directory = path.dirname(file);
  const basename = path.basename(file);
  const escaped = basename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const archivePattern = new RegExp(`^${escaped}\\.\\d{13}-\\d+-\\d+$`);
  let sequence = 0;
  let activeDay;
  let lastSweep = 0;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  function entries() {
    return fs.readdirSync(directory).filter((name) => name === basename || name === `${basename}.1` || archivePattern.test(name))
      .flatMap((name) => {
        const fullPath = path.join(directory, name);
        try {
          const stat = fs.lstatSync(fullPath);
          // 不跟随符号链接，清理范围始终是日志自身。
          return stat.isFile() ? [{ file: fullPath, size: stat.size, modified: stat.mtimeMs }] : [];
        } catch (error) {
          if (error.code === "ENOENT") return [];
          throw error;
        }
      });
  }

  function sweep(reservedBytes = 0) {
    const cutoff = now() - retentionMs;
    const logs = entries().sort((a, b) => a.modified - b.modified || a.file.localeCompare(b.file));
    let total = logs.reduce((sum, entry) => sum + entry.size, reservedBytes);
    for (const entry of logs) {
      if (entry.file === file) continue;
      // 按日志所属 UTC 日期计龄，避免一天最早的记录因晚间追加而额外多留近一天。
      if (Math.floor(entry.modified / 86_400_000) * 86_400_000 <= cutoff || total > maxBytes) {
        fs.unlinkSync(entry.file);
        total -= entry.size;
      }
    }
    lastSweep = now();
  }

  function rotate() {
    try {
      fs.renameSync(file, `${file}.${now()}-${process.pid}-${sequence++}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  function prepare(bytes = 0) {
    const today = new Date(now()).toISOString().slice(0, 10);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (stat && !stat.isFile()) throw new Error("运行日志路径不是普通文件");
    const previousDay = activeDay ?? (stat ? new Date(stat.mtimeMs).toISOString().slice(0, 10) : today);
    // 按天切分保证持续写入的日志也不会把七天前的内容一直留在活动文件里。
    if (stat && (previousDay !== today || stat.size + bytes > Math.min(rotateBytes, maxBytes))) {
      rotate();
      stat = undefined;
    }
    activeDay = today;
    // 为活动文件预留完整一段额度，后续追加不用每行扫描目录也不会突破总上限。
    if (!stat || now() - lastSweep >= 60_000) sweep(Math.max(0, Math.min(rotateBytes, maxBytes) - (stat?.size ?? 0)));
  }

  prepare();
  sweep();
  return {
    write(chunk, encoding) {
      let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      // 单次异常巨量输出也不能突破总预算，保留末尾以便看到最终报错。
      const limit = Math.min(rotateBytes, maxBytes);
      if (data.length > limit) data = data.subarray(data.length - limit);
      prepare(data.length);
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    },
    sweep() { prepare(); sweep(); },
  };
}

/** 正式服务在 launcher 捕获子进程输出；开发服务由 instrumentation 安装，避免重复落盘。 */
function installRuntimeLogging(file = process.env.PI_WEB_LOG_FILE) {
  const key = Symbol.for("pi-web.runtimeLogging");
  if (globalThis[key]) return globalThis[key];
  if (!file) {
    const configured = process.env.PI_CODING_AGENT_DIR;
    const agentDir = configured ? configured.replace(/^~(?=$|[\\/])/, os.homedir()) : path.join(os.homedir(), ".pi", "agent");
    // 默认日志目录跟随 agentDir，开发环境的独立数据目录也有独立日志。
    file = path.join(agentDir, "logs", "pi-web.log");
  }
  let log;
  const originals = [process.stdout, process.stderr].map((stream) => [stream, stream.write]);
  const reportFailure = (error) => {
    originals[1][1].call(process.stderr, `[pi-web] 运行日志写入/清理失败: ${error.code ?? error.name}\n`);
  };
  try { log = createAsyncRuntimeLog(file, { onError: reportFailure }); } catch (error) { reportFailure(error); return; }
  let lastErrorAt = -Infinity;
  const safely = (operation) => {
    try { operation(); } catch (error) {
      // 磁盘故障不能让请求失败，也不能因递归写日志刷屏。
      if (Date.now() - lastErrorAt >= 60_000) { lastErrorAt = Date.now(); reportFailure(error); }
    }
  };
  for (const [stream, original] of originals) {
    stream.write = function (chunk, encoding, callback) {
      safely(() => log.write(chunk, typeof encoding === "string" ? encoding : undefined));
      return original.call(this, chunk, encoding, callback);
    };
  }
  globalThis[key] = { file, flush: () => log.flush() };
  return globalThis[key];
}

module.exports = { createRuntimeLog, installRuntimeLogging, RETENTION_MS, MAX_TOTAL_BYTES };
