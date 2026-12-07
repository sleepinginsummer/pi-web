"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("node:os");

const forwardedSignals = ["SIGINT", "SIGTERM"];
const shutdownTimeoutMs = 5_000;

// The app or terminal that started pi-web may close its end of our stdout and
// stderr and go on (a GUI manager that quit, a closed `| tee`). Node ignores
// SIGPIPE, so every later write fails with EPIPE (EIO for a terminal that is
// gone) as an 'error' event on the stream. Unhandled, the first one ended the
// launcher mid-relay, before it could stop Next.js, and the server ran on with
// nobody left to stop it (#1856). Output with nowhere to go is no reason to
// stop serving, so it is dropped.
function ignoreClosedOutput(streams = [process.stdout, process.stderr]) {
  for (const stream of streams) stream.on("error", () => {});
}

function getSignalExitCode(signal) {
  const signalNumber = signal ? os.constants.signals[signal] : undefined;
  return typeof signalNumber === "number" ? 128 + signalNumber : 1;
}

const OUTPUT_DRAIN_TIMEOUT_MS = 2_000;
const LOG_FLUSH_TIMEOUT_MS = 2_000;

/** 启动失败和子进程退出共用；即使 flush 自身挂起也有独立期限。 */
function exitAfterFlush(code, beforeExit, parentProcess = process, log = console.error, timeoutMs = LOG_FLUSH_TIMEOUT_MS) {
  if (!beforeExit) return parentProcess.exit(code);
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(parentProcess.exit(code));
    };
    const timer = setTimeout(finish, timeoutMs);
    void Promise.resolve().then(beforeExit).catch((error) => {
      log(`[pi-web] 日志退出收尾失败: ${error.code ?? error.name}`);
    }).finally(finish);
  });
}

function wireChildProcessLifecycle(
  child,
  parentProcess = process,
  timeoutMs = shutdownTimeoutMs,
  log = console.error,
  beforeExit,
  outputDrainTimeoutMs = OUTPUT_DRAIN_TIMEOUT_MS,
) {
  let exiting = false;
  const exit = (code) => {
    if (exiting) return;
    exiting = true;
    return exitAfterFlush(code, beforeExit, parentProcess, log);
  };
  const signalHandlers = new Map();
  let shutdownTimer;
  let drainTimer;
  let shuttingDown = false;
  const forceKill = () => child.kill("SIGKILL");

  function unwire() {
    if (shutdownTimer) clearTimeout(shutdownTimer);
    for (const [signal, handler] of signalHandlers) parentProcess.removeListener(signal, handler);
    child.removeListener("error", handleError);
  }

  function finishChild(code, signal) {
    if (exiting) return;
    clearTimeout(drainTimer);
    child.removeListener("close", finishChild);
    unwire();
    if (!shuttingDown) {
      log(`[pi-web] Next.js exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`);
    }
    exit(code ?? getSignalExitCode(signal));
  }

  function handleError(error) {
    const failedToSpawn = child.pid === undefined;
    log(`[pi-web] ${failedToSpawn ? "could not run the Next.js process" : "Next.js process error"}: ${error.message}`);
    if (failedToSpawn) {
      unwire();
      exit(1);
    }
  }

  for (const signal of forwardedSignals) {
    const handler = () => {
      if (shutdownTimer) {
        forceKill();
        return;
      }
      shuttingDown = true;
      shutdownTimer = setTimeout(forceKill, timeoutMs);
      shutdownTimer.unref();
      child.kill(signal);
    };
    signalHandlers.set(signal, handler);
    parentProcess.on(signal, handler);
  }
  child.on("error", handleError);
  if (beforeExit) child.once("close", finishChild);
  child.once("exit", (code, signal) => {
    if (!beforeExit) return finishChild(code, signal);
    // Next 已退出，杀 Next 的定时器已无意义；后代继承管道时 close 可能永远不来。
    unwire();
    if (exiting) return;
    drainTimer = setTimeout(() => {
      log("[pi-web] Next.js 已退出，输出管道排空超时；关闭管道后继续日志收尾");
      child.stdout?.destroy();
      child.stderr?.destroy();
      finishChild(code, signal);
    }, outputDrainTimeoutMs);
  });
}

module.exports = { ignoreClosedOutput, wireChildProcessLifecycle, exitAfterFlush };
