"use client";

import { useCallback, useEffect, useState } from "react";
import { useWorkspaceGit } from "./useWorkspaceGit";
import { useDevServers } from "./useDevServers";
import { useScheduledTasks } from "./useScheduledTasks";
import { useBackgroundCommands } from "./useBackgroundCommands";

// 草稿页可以原地更换目录。首次调度完成后，前台恢复和轮询交给各自的 hook。
export function useWorkspaceData(cwd: string | undefined, ready: boolean, panel: boolean, gitRefreshTick: number) {
  const [startedCwd, setStartedCwd] = useState<string>();
  const started = Boolean(cwd && startedCwd === cwd);
  const start = useCallback(() => setStartedCwd(cwd), [cwd]);

  useEffect(() => {
    if (!cwd || !ready || started) return;
    let frame: number | undefined;
    let idle: number | undefined;
    let timer: number | undefined;
    let disposed = false;
    const cancel = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
    };
    const run = () => {
      if (!disposed && document.visibilityState === "visible") start();
    };
    const schedule = () => {
      cancel();
      if (document.visibilityState !== "visible") return;
      // effect 可能早于绘制，先让出一帧。空闲等待设上限，不支持时让到下一次任务。
      frame = window.requestAnimationFrame(() => {
        if (typeof window.requestIdleCallback === "function") {
          idle = window.requestIdleCallback(run, { timeout: 1000 });
        } else {
          timer = window.setTimeout(run, 0);
        }
      });
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      disposed = true;
      cancel();
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [cwd, ready, start, started]);

  const workspaceGit = useWorkspaceGit(panel ? null : cwd, gitRefreshTick, started);
  const sharedDevServers = useDevServers(cwd, started);
  const sharedScheduled = useScheduledTasks(cwd, started);
  const sharedBackground = useBackgroundCommands(cwd, started);
  return { started, start, workspaceGit, sharedDevServers, sharedScheduled, sharedBackground };
}
