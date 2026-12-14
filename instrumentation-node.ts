import { configureHttpDispatcherFromSettings } from "@/lib/http-dispatcher";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";
import { applyCodemodeWorkerDefault } from "@/lib/codemode-workers";
import { exitWithLauncher, ignoreClosedOutput } from "@/lib/server-process";
import { createRequire } from "node:module";
import { join } from "node:path";

export async function registerNodeInstrumentation(): Promise<void> {
  // Before anything else: a dead stdout or stderr must not become an
  // uncaughtException loop, and a server whose launcher is gone shuts down.
  ignoreClosedOutput();
  const hasLauncher = process.env.PI_WEB_LAUNCHER_IPC === "1";
  exitWithLauncher();
  if (!hasLauncher) {
    try {
      // 配置文件在运行时登记真实项目根；不依赖调用者 cwd 或构建产物中的源码绝对路径。
      const packageRoot = process.env.PI_WEB_RUNTIME_PACKAGE_ROOT;
      if (!packageRoot) throw new Error("运行日志未取得项目根目录");
      const { installRuntimeLogging } = createRequire(join(packageRoot, "package.json"))("./bin/runtime-log.js");
      installRuntimeLogging();
    } catch (error) {
      console.warn("[pi-web] 运行日志初始化失败，继续启动服务", error instanceof Error ? error.message : String(error));
    }
  }
  // Before any session can run a codemode script (lib/codemode-workers.ts).
  applyCodemodeWorkerDefault();

  // The pi CLI applies settings' `httpIdleTimeoutMs` to the same undici
  // body/header timeouts, so a Web UI session gets the timeout the user
  // configured. Without it the built-in five minutes aborts a provider stream
  // that stays quiet for longer, which a CLI session tolerates.
  configureHttpDispatcherFromSettings();

  try {
    const { recoverTeamRebuildCommits } = await import("@/lib/teams");
    await recoverTeamRebuildCommits();
  } catch (error) {
    console.warn("[pi-web] 恢复团队重建提交凭据失败", error);
  }

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => closeAllAgentEventStreams();
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);

  // Next evaluates a route's code on its first request, so the first
  // /api/sessions used to pay for importing the whole pi SDK, seconds on
  // Windows (#964). Start that import now, unawaited so register() stays fast:
  // the launcher opens the browser only once the first page is served, after
  // it (bin/browser-opener.js), and the routes reuse Node's cached module.
  // A failure is left for the routes' own import to report.
  import("@earendil-works/pi-coding-agent").catch(() => {});

  // Background commands left running by the previous process are reported as interrupted.
  import("@/lib/background-commands")
    .then(({ recoverBackgroundCommands }) => { recoverBackgroundCommands(); })
    .catch((error: unknown) => {
      console.warn("[pi-web] background command recovery failed:", error instanceof Error ? error.message : error);
    });

  // 上一进程未结算的轮次只恢复一次，最多四个会话并发；启动间隔由恢复调度统一控制。
  // 同一进程里 instrumentation 被重复登记时共用这一个启动任务，避免两轮恢复同时唤醒同一会话。
  const restartRecoveryStartupKey = "__piWebRestartRecoveryStartup";
  const restartRecoveryHost = globalThis as typeof globalThis & {
    [restartRecoveryStartupKey]?: Promise<void>;
  };
  if (!restartRecoveryHost[restartRecoveryStartupKey]) {
    const startup = import("@/lib/restart-recovery")
      .then(({ recoverInterruptedSessionRuns }) => recoverInterruptedSessionRuns())
      .then((result) => {
        if (result.recovered > 0 || result.failed > 0 || (result.pending ?? 0) > 0) {
          console.info("[pi-web] 重启恢复", result);
        }
      })
      .catch((error: unknown) => {
        console.warn("[pi-web] restart recovery failed:", error instanceof Error ? error.message : error);
      })
      .finally(() => {
        delete restartRecoveryHost[restartRecoveryStartupKey];
      });
    restartRecoveryHost[restartRecoveryStartupKey] = startup;
  }

  // Scheduled tasks must fire with no page open, including right after a
  // restart (overdue tasks catch up once). The routes and the extension call
  // the same idempotent start, which installs their current tick on HMR.
  import("@/lib/scheduled-task-scheduler")
    .then(({ ensureScheduledTaskScheduler }) => ensureScheduledTaskScheduler())
    .catch((error: unknown) => {
      console.warn("[pi-web] scheduled task scheduler did not start:", error instanceof Error ? error.message : error);
    });
}
