"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LatestRequestGate } from "@/lib/latest-request-gate";
import { fetchInitialSessionResource } from "@/lib/session-boot-client";
import { withRequestDeadline } from "@/lib/request-deadline";
import { pruneSessionContextCache } from "@/lib/session-load-client";
import type { SessionInfo } from "@/lib/types";

interface UseSessionListOptions {
  refreshKey?: number;
  onSessionsChange?: (sessions: SessionInfo[]) => void;
}

interface UseSessionListResult {
  sessions: SessionInfo[];
  loading: boolean;
  error: string | null;
  refreshDone: boolean;
  loadSessions: (showInitialLoading?: boolean) => Promise<void>;
  removeSessions: (sessionIds: Iterable<string>) => void;
}

export function useSessionList({ refreshKey, onSessionsChange }: UseSessionListOptions): UseSessionListResult {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const sessionsRef = useRef<SessionInfo[]>([]);
  const directoryVersionRef = useRef<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshDone, setRefreshDone] = useState(false);
  const requestGateRef = useRef(new LatestRequestGate());
  const activeLoadRef = useRef<{ controller: AbortController; refreshAgain: boolean } | null>(null);
  const summaryLoadedRef = useRef(false);
  const refreshDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSessionsChangeRef = useRef(onSessionsChange);
  onSessionsChangeRef.current = onSessionsChange;

  const commitSessions = useCallback((nextSessions: SessionInfo[]) => {
    sessionsRef.current = nextSessions;
    setSessions(nextSessions);
    onSessionsChangeRef.current?.(nextSessions);
    pruneSessionContextCache(nextSessions.map((session) => session.id));
  }, []);

  const removeSessions = useCallback((sessionIds: Iterable<string>) => {
    const removedIds = new Set(sessionIds);
    if (removedIds.size === 0) return;
    requestGateRef.current.invalidate("session-list");
    activeLoadRef.current?.controller.abort();
    activeLoadRef.current = null;
    // 本地行已不同于服务端上次的快照。若会话被立即还原，沿用旧版本会漏掉它。
    directoryVersionRef.current = null;
    setLoading(false);
    commitSessions(sessionsRef.current.filter((session) => !removedIds.has(session.id)));
  }, [commitSessions]);

  const loadSessions = useCallback(async (showInitialLoading = false) => {
    // 运行状态、会话完成和手动刷新可能同时触发。让在途读取先显示结果，
    // 再合并补读一次，避免每次轮询都把慢请求作废。
    if (activeLoadRef.current) {
      activeLoadRef.current.refreshAgain = true;
      return;
    }
    const active = { controller: new AbortController(), refreshAgain: false };
    activeLoadRef.current = active;
    const requestKey = "session-list";
    const requestGate = requestGateRef.current;
    const generation = requestGate.begin(requestKey);
    if (showInitialLoading) setLoading(true);
    const summary = showInitialLoading && !summaryLoadedRef.current;

    try {
      const params = new URLSearchParams();
      if (summary) params.set("summary", "1");
      else if (directoryVersionRef.current !== null) params.set("since", String(directoryVersionRef.current));
      const data = await withRequestDeadline(summary ? 15_000 : 30_000, async (signal) => {
        const url = `/api/sessions${params.size > 0 ? `?${params}` : ""}`;
        const response = await (summary ? fetchInitialSessionResource : fetch)(url, { cache: "no-store", signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json() as Promise<{
          sessions?: SessionInfo[];
          upserts?: SessionInfo[];
          removed?: string[];
          sessionDirectoryVersion?: number;
        }>;
      }, active.controller.signal);
      if (!requestGate.isLatest(requestKey, generation)) return;

      const nextSessions = data.sessions ?? (() => {
        // 没变化时保留原数组，不重排整个会话树，也不重复清理上下文缓存。
        if (!data.removed?.length && !data.upserts?.length) return sessionsRef.current;
        const removed = new Set(data.removed ?? []);
        const byId = new Map(sessionsRef.current.filter((session) => !removed.has(session.id)).map((session) => [session.id, session]));
        for (const session of data.upserts ?? []) byId.set(session.id, session);
        return [...byId.values()].sort((left, right) => Date.parse(right.modified) - Date.parse(left.modified));
      })();
      if (summary) {
        // 摘要和完整列表不能共享增量版本，完整扫描必须重新取全量。
        summaryLoadedRef.current = true;
        directoryVersionRef.current = null;
      } else if (typeof data.sessionDirectoryVersion === "number") {
        directoryVersionRef.current = data.sessionDirectoryVersion;
      }
      if (nextSessions !== sessionsRef.current) commitSessions(nextSessions);
      setError(null);
      setLoading(false);
      if (summary) queueMicrotask(() => void loadSessions(false));
      if (!showInitialLoading) {
        setRefreshDone(true);
        if (refreshDoneTimerRef.current) clearTimeout(refreshDoneTimerRef.current);
        refreshDoneTimerRef.current = setTimeout(() => setRefreshDone(false), 2000);
      }
    } catch (cause) {
      if (requestGate.isLatest(requestKey, generation)) {
        if (summary) {
          // 没有可信的首屏列表。保持 loading 直到完整请求结束，否则侧栏会按空列表删除未读标记。
          summaryLoadedRef.current = true;
          queueMicrotask(() => void loadSessions(false));
        } else {
          setError(String(cause));
          setLoading(false);
        }
      }
    } finally {
      requestGate.finish(requestKey);
      if (activeLoadRef.current === active) {
        activeLoadRef.current = null;
        // 摘要无论成功、失败都会补完整列表，其间的刷新合并到这一次。
        if (active.refreshAgain && !summary) void loadSessions(false);
      }
    }
  }, [commitSessions]);

  useEffect(() => {
    void loadSessions(!summaryLoadedRef.current);
  }, [loadSessions, refreshKey]);

  useEffect(() => () => {
    requestGateRef.current.invalidate("session-list");
    activeLoadRef.current?.controller.abort();
    activeLoadRef.current = null;
    if (refreshDoneTimerRef.current) clearTimeout(refreshDoneTimerRef.current);
  }, []);

  return {
    sessions,
    loading,
    error,
    refreshDone,
    loadSessions,
    removeSessions,
  };
}
