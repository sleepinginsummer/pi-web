"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import type { RunningSessionTransitionEvent } from "@/hooks/useRunningSessionTransitions";
import { subscribeAttentionEvents } from "@/lib/attention-events";
import { loadSidebarMessages, mergeSidebarMessages, saveSidebarMessages, trimSidebarMessages, type SidebarMessage, type SidebarMessageBucket } from "@/lib/sidebar-messages";

/**
 * 侧栏「消息」的数据层：把未读、等你回答、完成、Leader 主动通知都落成事件记录。
 *
 * 每条消息按事件而不是按会话生成 id（ask 进入时间、未读标记时间、完成轮次、通知 requestId），
 * 所以同一个会话再次产生消息时是新记录：旧的「已读 / 移除」不会盖住后来的消息。
 * 记录存在本机浏览器（未读全留，已读保留最近 30 条），侧栏角标与消息列表共用同一份 state。
 */
export type { SidebarMessage, SidebarMessageBucket, SidebarMessageKind } from "@/lib/sidebar-messages";

interface SessionSnapshot {
  title: string;
  project: string;
}

export interface SidebarMessagesResult {
  messages: SidebarMessage[];
  /** 未读条数（ask 另算，见调用方的等待回答角标）。 */
  unreadCount: number;
  markRead: (ids: readonly string[]) => void;
  markAllRead: () => void;
  remove: (ids: readonly string[]) => void;
  clearAll: () => void;
}

export function useSidebarMessages({
  sessions,
  unreadSessionIds,
  getUnreadMarkTime,
  awaitingInputSessionIds,
  completedTransitions,
  teamMemberSessionIds,
  leaderSessionIds,
  resolveBucket,
  describeSession,
}: {
  sessions: readonly SessionInfo[];
  unreadSessionIds: ReadonlySet<string>;
  getUnreadMarkTime: (sessionId: string) => number;
  awaitingInputSessionIds: ReadonlySet<string>;
  completedTransitions: RunningSessionTransitionEvent | null;
  teamMemberSessionIds: ReadonlySet<string>;
  leaderSessionIds: ReadonlySet<string>;
  resolveBucket: (sessionId: string) => SidebarMessageBucket;
  describeSession: (session: SessionInfo | undefined) => SessionSnapshot;
}): SidebarMessagesResult {
  // 首帧（含 SSR）必须是空列表，读 localStorage 放在 effect 里，否则会破坏 hydration。
  const [messages, setMessages] = useState<SidebarMessage[]>([]);
  const skipFirstSaveRef = useRef(true);

  // 事件回调里要读最新的会话表与归属规则，用 ref 避免重复订阅。
  const sessionByIdRef = useRef<Map<string, SessionInfo>>(new Map());
  const resolveBucketRef = useRef(resolveBucket);
  const describeRef = useRef(describeSession);
  const teamMemberIdsRef = useRef(teamMemberSessionIds);
  const leaderIdsRef = useRef(leaderSessionIds);
  sessionByIdRef.current = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  resolveBucketRef.current = resolveBucket;
  describeRef.current = describeSession;
  teamMemberIdsRef.current = teamMemberSessionIds;
  leaderIdsRef.current = leaderSessionIds;

  useEffect(() => {
    setMessages(loadSidebarMessages());
  }, []);

  useEffect(() => {
    // 首次运行跳过：那时的 messages 还是首帧的空数组，写回会覆盖已存记录。
    if (skipFirstSaveRef.current) {
      skipFirstSaveRef.current = false;
      return;
    }
    saveSidebarMessages(messages);
  }, [messages]);

  const addMessages = useCallback((incoming: readonly SidebarMessage[]) => {
    if (incoming.length === 0) return;
    setMessages((current) => mergeSidebarMessages(current, incoming));
  }, []);

  const describe = useCallback((sessionId: string): SessionSnapshot => {
    return describeRef.current(sessionByIdRef.current.get(sessionId));
  }, []);

  // ask：会话每次进入「等你回答」都是一条新消息，事件时间作为 id 的一部分。
  const askSinceRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const since = askSinceRef.current;
    const now = Date.now();
    const fresh: SidebarMessage[] = [];
    for (const sessionId of awaitingInputSessionIds) {
      if (since.has(sessionId)) continue;
      since.set(sessionId, now);
      fresh.push({
        id: `ask:${sessionId}:${now}`,
        kind: "ask",
        sessionId,
        bucket: resolveBucketRef.current(sessionId),
        ...describe(sessionId),
        createdAt: now,
        read: false,
      });
    }
    for (const sessionId of [...since.keys()]) {
      if (!awaitingInputSessionIds.has(sessionId)) since.delete(sessionId);
    }
    addMessages(fresh);
  }, [awaitingInputSessionIds, addMessages, describe]);

  // 未读：按未读标记的时间区分事件，同一个会话再来新消息就是新记录。
  // 团队里只有 Leader 的动静进消息，普通成员跑完不加红点（ask 不受这条限制，见上一段）。
  const unreadSinceRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const now = Date.now();
    const since = unreadSinceRef.current;
    const fresh: SidebarMessage[] = [];
    for (const sessionId of unreadSessionIds) {
      if (teamMemberIdsRef.current.has(sessionId) && !leaderIdsRef.current.has(sessionId)) continue;
      // 有完成时间就用它；没有时用「第一次看到这条未读」的时间，未读消失后再出现会换新 id。
      let stamp = getUnreadMarkTime(sessionId);
      if (stamp <= 0) {
        if (!since.has(sessionId)) since.set(sessionId, now);
        stamp = since.get(sessionId)!;
      }
      fresh.push({
        id: `unread:${sessionId}:${stamp}`,
        kind: "unread",
        sessionId,
        bucket: resolveBucketRef.current(sessionId),
        ...describe(sessionId),
        createdAt: stamp,
        read: false,
      });
    }
    for (const sessionId of [...since.keys()]) {
      if (!unreadSessionIds.has(sessionId)) since.delete(sessionId);
    }
    addMessages(fresh);
  }, [unreadSessionIds, getUnreadMarkTime, addMessages, describe]);

  // 完成：一次性 transition 本身就是事件；团队的普通成员跑完不进消息（只有 Leader 的完成计入）。
  const handledTransitionRef = useRef(0);
  useEffect(() => {
    if (!completedTransitions) return;
    if (completedTransitions.revision === handledTransitionRef.current) return;
    handledTransitionRef.current = completedTransitions.revision;
    const now = Date.now();
    const fresh: SidebarMessage[] = [];
    for (const sessionId of completedTransitions.completedInBackground) {
      const isTeamMember = teamMemberIdsRef.current.has(sessionId);
      if (isTeamMember && !leaderIdsRef.current.has(sessionId)) continue;
      fresh.push({
        id: `done:${completedTransitions.revision}:${sessionId}`,
        kind: "done",
        sessionId,
        bucket: resolveBucketRef.current(sessionId),
        ...describe(sessionId),
        createdAt: now,
        read: false,
      });
    }
    addMessages(fresh);
  }, [completedTransitions, addMessages, describe]);

  // Leader 主动通知（team_notify_user → publishUserNotificationEvent）：不等后台运行结束也要进消息列表。
  useEffect(() => {
    return subscribeAttentionEvents((event) => {
      if (event.kind !== "notify") return;
      const snapshot = describeRef.current(sessionByIdRef.current.get(event.sessionId));
      addMessages([{
        id: `notify:${event.sessionId}:${event.requestId}`,
        kind: "notify",
        sessionId: event.sessionId,
        bucket: resolveBucketRef.current(event.sessionId),
        title: event.title?.trim() || snapshot.title,
        project: snapshot.project,
        text: event.body,
        createdAt: Date.now(),
        read: false,
      }]);
    });
  }, [addMessages]);

  const markRead = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const target = new Set(ids);
    setMessages((current) => trimSidebarMessages(current.map((message) => (
      target.has(message.id) ? { ...message, read: true } : message
    ))));
  }, []);

  const markAllRead = useCallback(() => {
    setMessages((current) => trimSidebarMessages(current.map((message) => ({ ...message, read: true }))));
  }, []);

  const remove = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const target = new Set(ids);
    setMessages((current) => current.filter((message) => !target.has(message.id)));
  }, []);

  const clearAll = useCallback(() => {
    setMessages([]);
  }, []);

  // 红点只算「不等你回答」的未读；ask 由等待回答角标单独计数，避免同一件事提示两遍。
  const unreadCount = messages.reduce((total, message) => (
    !message.read && message.kind !== "ask" ? total + 1 : total
  ), 0);

  return { messages, unreadCount, markRead, markAllRead, remove, clearAll };
}
