"use client";

import { useEffect, useRef } from "react";
import { createStreamSource } from "@/lib/sse-broker-client";
import { attentionNeedsReply, type AttentionEvent } from "@/lib/attention-events";
import { compactNotificationText } from "@/lib/notification-text";
import type { SessionNotificationOptions } from "@/lib/session-notifications";

type NotifySession = (
  title: string,
  body: string,
  sessionId?: string | null,
  options?: SessionNotificationOptions,
) => Promise<void>;

type GlobalAttentionNotificationOptions = {
  notifySession: NotifySession;
  attentionTitle: string;
  attentionBody: string;
};

function getAskQuestion(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const questions = (args as { questions?: unknown }).questions;
  if (!Array.isArray(questions)) return undefined;
  const first = questions[0];
  if (!first || typeof first !== "object") return undefined;
  const question = (first as { question?: unknown }).question;
  return typeof question === "string" ? question : undefined;
}

/** 在应用生命周期内持续订阅所有会话的交互事件，不依赖当前 ChatWindow。 */
export function useGlobalAttentionNotifications({
  notifySession,
  attentionTitle,
  attentionBody,
}: GlobalAttentionNotificationOptions): void {
  const notifySessionRef = useRef(notifySession);
  notifySessionRef.current = notifySession;

  useEffect(() => {
    // 长连接经由同源 SharedWorker broker：连接数与窗口数解耦（不可用时自动直连）。
    const eventSource = createStreamSource("/api/agent/attention/events");
    eventSource.onmessage = (message) => {
      let event: AttentionEvent;
      try {
        event = JSON.parse(message.data) as AttentionEvent;
      } catch (error) {
        console.error("交互通知事件解析失败", { data: message.data, error });
        return;
      }
      if (event.type !== "attention" || !event.sessionId || !event.requestId) return;

      const title = event.kind === "dialog" || event.kind === "notify"
        ? compactNotificationText(event.title ?? "", 48) || attentionTitle
        : attentionTitle;
      const body = event.kind === "ask"
        ? getAskQuestion(event.args) ?? attentionBody
        : event.kind === "dialog"
          ? compactNotificationText(event.body ?? "", 80) || attentionBody
          : event.kind === "notify"
            ? compactNotificationText(event.body, 120) || attentionBody
            : attentionBody;
      // Leader 的主动通知（notify）要在当前会话也弹出来；其余都卡着一轮运行、
      // 在等用户回答，带黄色色条，和「已经完事」的通知分开。
      const options: SessionNotificationOptions = attentionNeedsReply(event.kind)
        ? { tone: "attention" }
        : { showWhenActive: true, report: true };
      void notifySessionRef.current(title, body, event.sessionId, options);
    };
    eventSource.onerror = (error) => {
      // EventSource 会自动重连；记录异常但不主动关闭。
      console.error("交互通知事件流异常", error);
    };
    return () => eventSource.close();
  }, [attentionBody, attentionTitle]);
}
