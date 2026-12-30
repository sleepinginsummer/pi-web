"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { noteRunningPoll } from "@/lib/page-debug";
import { notifyAwaitingInput } from "@/lib/pending-ui-recovery";
import { stabilizeStringSet } from "@/lib/stable-string-set";
import type { SessionCompletionSummary } from "@/lib/session-completion-summaries";
import { isSignedOutResponse, loginUrlFor } from "@/lib/web-auth-redirect";
import type { SessionBackgroundActivity } from "@/lib/session-background-activity";

export type BackgroundActivityMap = ReadonlyMap<string, SessionBackgroundActivity>;

/** 内容不变时复用原 Map，轮询不重渲染整棵侧栏。 */
function stabilizeBackgroundActivity(current: BackgroundActivityMap, entries: SessionBackgroundActivity[]): BackgroundActivityMap {
  const same = current.size === entries.length && entries.every((entry) => {
    const previous = current.get(entry.sessionId);
    return previous !== undefined && previous.commands === entry.commands && previous.nextTaskAt === entry.nextTaskAt;
  });
  return same ? current : new Map(entries.map((entry) => [entry.sessionId, entry]));
}

const RUNNING_SESSIONS_POLL_MS = 2500;

/** 轮询运行会话，并在服务端集合未变化时保持 Set 引用稳定。 */
export function useRunningSessions() {
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  // 运行中但停在扩展阻塞对话框上的会话（select/confirm/input/editor/自定义面板），侧栏显示为等待输入。
  const [awaitingInputSessionIds, setAwaitingInputSessionIds] = useState<Set<string>>(() => new Set());
  // 首条消息还在等待初始化的会话及其正文，侧栏显示“创建会话中”。
  const [startingSessions, setStartingSessions] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Sessions whose subagents can still report back with a run there: not done yet (#1434).
  const [subagentsActiveSessionIds, setSubagentsActiveSessionIds] = useState<Set<string>>(() => new Set());
  // 列表可能还没收录新子代理，保留上次轮询的身份，覆盖完成前实例已被回收的情况。
  const previousSubagentsRef = useRef<string[]>([]);
  const [recentSubagentSessionIds, setRecentSubagentSessionIds] = useState<Set<string>>(() => new Set());
  // 不触发完成通知的会话（子代理、侧聊、团队普通成员等）。
  const [suppressedCompletionSessionIds, setSuppressedCompletionSessionIds] = useState<Set<string>>(() => new Set());
  // 后台命令与待触发定时任务：侧栏单独显示，不参与运行中、完成通知和未读。
  const [backgroundActivity, setBackgroundActivity] = useState<BackgroundActivityMap>(() => new Map());
  const [sessionListVersion, setSessionListVersion] = useState<number | null>(null);
  // 放在 ref 里：只有完成通知读取，轮询不应因此重渲染。
  const [readAt, setReadAt] = useState<Readonly<Record<string, number>>>({});
  const lastRunningAtRef = useRef(new Map<string, number>());
  const finishedAtRef = useRef(new Map<string, number>());
  const getUnreadMarkTime = useCallback((id: string) => finishedAtRef.current.get(id) ?? 0, []);
  const completionSummariesRef = useRef<ReadonlyMap<string, SessionCompletionSummary>>(new Map());
  const getCompletionSummary = useCallback((sessionId: string) => completionSummariesRef.current.get(sessionId), []);
  // 服务端时钟的估计：轮询每次带回 serverNow，消息时间必须和已读回执（readAt，服务端时钟）
  // 在同一个时间域，否则「另一台设备已经看过」会因为本机时钟快慢而误判。
  const serverClockRef = useRef<{ at: number; local: number } | null>(null);
  const getServerNow = useCallback(() => {
    const clock = serverClockRef.current;
    return clock ? clock.at + (Date.now() - clock.local) : Date.now();
  }, []);

  const commitSnapshot = useCallback((ids: string[], awaitingIds: string[], subagentsActiveIds: string[], suppressedIds: string[]) => {
    setRunningSessionIds((current) => stabilizeStringSet(current, ids));
    setAwaitingInputSessionIds((current) => stabilizeStringSet(current, awaitingIds));
    setSubagentsActiveSessionIds((current) => stabilizeStringSet(current, subagentsActiveIds));
    setSuppressedCompletionSessionIds((current) => stabilizeStringSet(current, suppressedIds));
  }, []);


  useEffect(() => {
    let stopped = false;
    let leftToSignIn = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const schedule = () => {
      clearTimer();
      if (stopped || document.visibilityState !== "visible") return;
      timer = setTimeout(() => void poll(), RUNNING_SESSIONS_POLL_MS);
    };

    const poll = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      clearTimer();
      const current = new AbortController();
      controller?.abort();
      controller = current;
      // 下一轮在 finally 才排期，连接占满或响应体中断不能让整个页面永久停轮询。
      const deadline = setTimeout(() => current.abort(), 15_000);
      // The debug panel's record of this poll: the request alone, up to its answer.
      const startedAt = Date.now();
      let answeredAt: number | null = null;
      let outcome: "ok" | "error" | "aborted" = "error";
      let httpStatus: number | null = null;
      try {
        const response = await fetch("/api/agent/running", {
          cache: "no-store",
          signal: current.signal,
        });
        httpStatus = response.status;
        if (!response.ok) {
          // 用户可能为保留未保存的编辑而取消离开。一次挂载只尝试跳转一次。
          if (!leftToSignIn && await isSignedOutResponse(response)
            && !stopped && controller === current && !current.signal.aborted) {
            leftToSignIn = true;
            window.location.replace(loginUrlFor(window.location));
          }
          return;
        }
        leftToSignIn = false;
        const data = await response.json() as {
          runningSessionIds?: string[];
          awaitingInputSessionIds?: string[];
          startingSessions?: Array<{ sessionId: string; firstMessage: string }>;
          subagentsActiveSessionIds?: string[];
          subagentSessionIds?: string[];
          completionNotificationSuppressedSessionIds?: string[];
          sessionListVersion?: number;
          completionSummaries?: SessionCompletionSummary[];
          backgroundActivity?: SessionBackgroundActivity[];
          serverNow?: number;
          readAt?: Record<string, number>;
        };
        answeredAt = Date.now();
        if (stopped || controller !== current || current.signal.aborted) return;
        outcome = "ok";
        // 先于集合提交：集合变化触发的完成通知要读到同一次响应的摘要。
        completionSummariesRef.current = new Map((data.completionSummaries ?? []).map((summary) => [summary.sessionId, summary]));
        if (typeof data.serverNow === "number") {
          serverClockRef.current = { at: data.serverNow, local: Date.now() };
          const active = new Set([...(data.runningSessionIds ?? []), ...(data.subagentsActiveSessionIds ?? [])]);
          finishedAtRef.current = new Map([...lastRunningAtRef.current].filter(([id]) => !active.has(id)));
          const now = data.serverNow;
          lastRunningAtRef.current = new Map([...active].map((id) => [id, now]));
        }
        if (data.readAt) setReadAt((previous) => {
          const entries = Object.entries(data.readAt!);
          return entries.length === Object.keys(previous).length && entries.every(([id, at]) => previous[id] === at) ? previous : data.readAt!;
        });
        const subagents = data.subagentSessionIds ?? [];
        const recent = [...previousSubagentsRef.current, ...subagents];
        previousSubagentsRef.current = subagents;
        setRecentSubagentSessionIds((current) => stabilizeStringSet(current, recent));
        commitSnapshot(
          data.runningSessionIds ?? [],
          data.awaitingInputSessionIds ?? [],
          data.subagentsActiveSessionIds ?? [],
          data.completionNotificationSuppressedSessionIds ?? [],
        );
        notifyAwaitingInput(data.awaitingInputSessionIds ?? [], answeredAt);
        setBackgroundActivity((previous) => stabilizeBackgroundActivity(previous, data.backgroundActivity ?? []));
        const starting = data.startingSessions ?? [];
        // 内容不变时保持引用稳定，轮询不重渲染整棵侧栏。
        setStartingSessions((previous) => previous.size === starting.length
          && starting.every(({ sessionId, firstMessage }) => previous.get(sessionId) === firstMessage)
          ? previous
          : new Map(starting.map(({ sessionId, firstMessage }) => [sessionId, firstMessage])));
        if (typeof data.sessionListVersion === "number") setSessionListVersion(data.sessionListVersion);
      } catch {
        // 保留最后一次成功状态；下一个可见页轮询会重试。
        outcome = controller !== current || stopped ? "aborted" : "error";
      } finally {
        clearTimeout(deadline);
        // 切回前台后旧请求才结束时，不能让它的定时器打断新一轮。
        if (controller === current) {
          controller = null;
          schedule();
        }
        noteRunningPoll(startedAt, outcome, httpStatus, answeredAt);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void poll();
        return;
      }
      clearTimer();
      controller?.abort();
      controller = null;
    };

    void poll();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      stopped = true;
      clearTimer();
      controller?.abort();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [commitSnapshot]);

  return { runningSessionIds, awaitingInputSessionIds, startingSessions, subagentsActiveSessionIds, recentSubagentSessionIds, suppressedCompletionSessionIds, backgroundActivity, sessionListVersion, getCompletionSummary, readAt, getUnreadMarkTime, getServerNow };
}
