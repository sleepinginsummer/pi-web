"use client";

import { useEffect, useRef } from "react";
import type { RunningSessionTransitionEvent } from "@/hooks/useRunningSessionTransitions";
import type { SessionNotificationOptions } from "@/lib/session-notifications";
import { consumeManualStopNotificationSuppression } from "@/lib/manual-stop-notification";
import type { SessionCompletionSummary } from "@/lib/session-completion-summaries";

type NotifySession = (
  title: string,
  body: string,
  sessionId?: string | null,
  options?: SessionNotificationOptions,
) => Promise<void>;

/** 消费一次性后台完成 transition，避免重渲染或语言切换重复通知。 */
export function useBackgroundCompletionNotifications(
  transition: RunningSessionTransitionEvent,
  notifySession: NotifySession,
  title: string,
  body: string,
  getFolderName: (sessionId: string) => string | undefined,
  getSummary: (sessionId: string) => SessionCompletionSummary | undefined,
  failureBody: string,
  suppressedSessionIds?: ReadonlySet<string>,
  subagentSessionIds?: ReadonlySet<string>,
): void {
  const consumedRevisionRef = useRef(0);

  useEffect(() => {
    if (transition.revision <= consumedRevisionRef.current) return;
    consumedRevisionRef.current = transition.revision;
    for (const sessionId of transition.completedInBackground) {
      if (suppressedSessionIds?.has(sessionId) || subagentSessionIds?.has(sessionId)) continue;
      if (consumeManualStopNotificationSuppression(sessionId)) continue;
      // 服务端重启后没有摘要，退回固定文案。
      const summary = getSummary(sessionId);
      void notifySession(summary?.title || title, summary?.failed ? failureBody : summary?.preview || body, sessionId, { folderName: getFolderName(sessionId) });
    }
  }, [body, failureBody, getFolderName, getSummary, notifySession, suppressedSessionIds, subagentSessionIds, title, transition]);
}
