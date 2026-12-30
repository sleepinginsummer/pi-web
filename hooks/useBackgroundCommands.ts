"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePolledJson } from "@/hooks/usePolledJson";
import type { BackgroundCommandListResponse } from "@/lib/types";

const IDLE_POLL_MS = 6000;
const BUSY_POLL_MS = 2000;

/** The project's background commands, polled while the tab is visible; faster while one runs. */
export function useBackgroundCommands(cwd: string | null | undefined, autoPoll = true) {
  // 操作失败单独记：轮询刷新只清读取错误，不该把「移除失败」这类提示一并抹掉。
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // 操作可能在切项目之后才完成：错误提示只能落在发起它的那个项目上。
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const { data, error, refresh } = usePolledJson<BackgroundCommandListResponse>(
    cwd ? `/api/background-commands?cwd=${encodeURIComponent(cwd)}` : null,
    (snapshot) => snapshot?.commands.some((command) => command.status === "running" || command.status === "stopping")
      ? BUSY_POLL_MS : snapshot ? 30_000 : IDLE_POLL_MS,
    autoPoll,
  );

  useEffect(() => {
    setActionError(null);
  }, [cwd]);

  const act = useCallback(async (id: string, action: "stop" | "dismiss") => {
    // 这次操作属于发起时的项目：收尾只按它自己的项目落地提示，
    // 于是回调不必依赖 cwd，切换项目后也没有过期闭包可以读到。
    const requestCwd = cwdRef.current;
    setPending((current) => new Set(current).add(id));
    try {
      const response = await fetch(`/api/background-commands/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${response.status}`);
      }
      // 成功也只清自己项目的提示：A 的删除成功不能抹掉 B 刚出现的失败。
      if (cwdRef.current === requestCwd) setActionError(null);
    } catch (cause) {
      if (cwdRef.current === requestCwd) setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      await refresh();
    }
  }, [refresh]);

  return { data, error, actionError, pending, refresh, act };
}

/** A command's latest output while its row is expanded; refreshed while it runs. */
export function useBackgroundCommandOutput(id: string | null, running: boolean) {
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    setLines(null);
    if (!id) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const response = await fetch(`/api/background-commands/${encodeURIComponent(id)}/output?lines=60`, { cache: "no-store" });
        const body = await response.json() as { lines?: string[] };
        if (!stopped && Array.isArray(body.lines)) setLines(body.lines);
      } catch {
        // The next poll tries again.
      }
      if (!stopped && running) timer = setTimeout(load, 2000);
    };
    void load();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [id, running]);
  return lines;
}
