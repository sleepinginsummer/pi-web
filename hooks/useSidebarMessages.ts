"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import type { RunningSessionTransitionEvent } from "@/hooks/useRunningSessionTransitions";
import { subscribeAttentionEvents } from "@/lib/attention-events";
import { isPageAttended, subscribePageAttention } from "@/lib/user-attention";
import { dropPlainTeamMemberMessages, loadSidebarMessages, markReceiptsRead, markSessionsRead, mergeSidebarMessages, saveSidebarMessages, sessionIdsToMarkRead, trimSidebarMessages, type SidebarMessage, type SidebarMessageBucket } from "@/lib/sidebar-messages";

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
  subagentSessionIds,
  unreadSessionIds,
  unreadMarks,
  getUnreadMarkTime,
  getServerNow,
  awaitingInputSessionIds,
  completedTransitions,
  teamMemberSessionIds,
  leaderSessionIds,
  teamsReady,
  selectedSessionId,
  readAt,
  resolveBucket,
  describeSession,
}: {
  sessions: readonly SessionInfo[];
  subagentSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  unreadMarks: ReadonlyMap<string, number>;
  getUnreadMarkTime: (sessionId: string) => number;
  /** 服务端时钟的估计：消息时间要和已读回执（readAt）同域。 */
  getServerNow: () => number;
  awaitingInputSessionIds: ReadonlySet<string>;
  completedTransitions: RunningSessionTransitionEvent | null;
  teamMemberSessionIds: ReadonlySet<string>;
  leaderSessionIds: ReadonlySet<string>;
  /** 团队名单已经取回来（首帧是空的，不能拿空名单当「谁的团队都不是」）。 */
  teamsReady: boolean;
  /** 当前打开的会话：已经打开过的消息算看过，不必再点一次。 */
  selectedSessionId: string | null;
  /** 服务端记下的每个会话最近一次被看的时间：别的页面/设备看过也算看过。 */
  readAt: Readonly<Record<string, number>>;
  resolveBucket: (sessionId: string) => SidebarMessageBucket;
  describeSession: (session: SessionInfo | undefined) => SessionSnapshot;
}): SidebarMessagesResult {
  // 首帧（含 SSR）必须是空列表，读 localStorage 放在 effect 里，否则会破坏 hydration。
  const [storedMessages, setMessages] = useState<SidebarMessage[]>([]);
  // 列表可能晚于通知或本地历史到达，显示和写回时都按最新身份置读。
  const messages = useMemo(() => markSessionsRead(storedMessages, subagentSessionIds), [storedMessages, subagentSessionIds]);
  const skipFirstSaveRef = useRef(true);

  // 事件回调里要读最新的会话表与归属规则，用 ref 避免重复订阅。
  const sessionByIdRef = useRef<Map<string, SessionInfo>>(new Map());
  const resolveBucketRef = useRef(resolveBucket);
  const describeRef = useRef(describeSession);
  const teamMemberIdsRef = useRef(teamMemberSessionIds);
  const leaderIdsRef = useRef(leaderSessionIds);
  const subagentIdsRef = useRef(subagentSessionIds);
  sessionByIdRef.current = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  resolveBucketRef.current = resolveBucket;
  describeRef.current = describeSession;
  teamMemberIdsRef.current = teamMemberSessionIds;
  leaderIdsRef.current = leaderSessionIds;
  subagentIdsRef.current = subagentSessionIds;
  // 「已读」除了改本地记录，还要清服务端的未读标记；拿最新列表算要清哪些会话。
  const messagesRef = useRef<SidebarMessage[]>(messages);
  messagesRef.current = messages;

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
    // 合并前置读，避免批量结束的子代理占用未读上限，挤掉用户还没看的消息。
    const fresh = markSessionsRead(incoming, subagentIdsRef.current);
    setMessages((current) => mergeSidebarMessages(current, fresh));
  }, []);
  const describe = useCallback((sessionId: string): SessionSnapshot => {
    return describeRef.current(sessionByIdRef.current.get(sessionId));
  }, []);

  // 已经看过的事件不必再点：会话被打开（切换过去、在里面发过消息）之后，
  // 它的消息直接算已读，否则红点会为已经知道的事一直亮着。
  const markSeenSessionsRead = useCallback((sessionIds: ReadonlySet<string>) => {
    setMessages((current) => markSessionsRead(current, sessionIds));
  }, []);
  useEffect(() => {
    // 记住已读结果，子代理归档或实例回收后也不重新点亮。
    if (messages !== storedMessages) markSeenSessionsRead(subagentSessionIds);
  }, [markSeenSessionsRead, messages, storedMessages, subagentSessionIds]);

  // 页面真的被人看着才算看过：后台标签页上挂着的那个会话不算。
  const [pageAttended, setPageAttended] = useState(false);
  useEffect(() => {
    const sync = () => setPageAttended(isPageAttended());
    sync();
    return subscribePageAttention(sync);
  }, []);
  useEffect(() => {
    if (!pageAttended || !selectedSessionId) return;
    markSeenSessionsRead(new Set([selectedSessionId]));
  }, [markSeenSessionsRead, messages, pageAttended, selectedSessionId]);
  // 别的标签页 / 另一台设备看过这个会话后，这里的红点也该灭：按服务端的已读回执清。
  useEffect(() => {
    setMessages((current) => markReceiptsRead(current, readAt));
  }, [messages, readAt]);

  // ask：会话每次进入「等你回答」都是一条新消息，事件时间作为 id 的一部分。
  const askSinceRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const since = askSinceRef.current;
    // 事件时间用服务端时钟：已读回执（readAt）也是服务端时钟，两边同域才能判断「看过没有」。
    const now = getServerNow();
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
  }, [awaitingInputSessionIds, addMessages, describe, getServerNow]);

  // 未读：按未读标记的时间区分事件，同一个会话再来新消息就是新记录。
  // 团队里只有 Leader 的动静进消息，普通成员跑完不加红点（ask 不受这条限制，见上一段）。
  const unreadSinceRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    // 团队名单还没回来时不下结论：空名单会让普通成员看起来「不是团队的人」，
    // 于是误建一条记录。名单到达会重新触发本 effect，未读是当前状态，不会漏。
    if (!teamsReady) return;
    const now = getServerNow();
    const since = unreadSinceRef.current;
    const fresh: SidebarMessage[] = [];
    for (const sessionId of unreadSessionIds) {
      if (teamMemberIdsRef.current.has(sessionId) && !leaderIdsRef.current.has(sessionId)) continue;
      // 重载或跨页同步时，标记自带的时间仍能和历史完成记录配对。
      let stamp = unreadMarks.get(sessionId) ?? 0;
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
  }, [addMessages, describe, getServerNow, teamsReady, unreadMarks, unreadSessionIds]);

  // 完成：一次性 transition 本身就是事件；团队的普通成员跑完不进消息（只有 Leader 的完成计入）。
  const handledTransitionRef = useRef(0);
  useEffect(() => {
    if (!completedTransitions) return;
    // 名单没就绪就先不消费：revision 不推进，名单到达后这一轮还能记下来
    // （错过「已完成」标签也会以未读记录出现，总比记到普通成员头上好）。
    if (!teamsReady) return;
    if (completedTransitions.revision === handledTransitionRef.current) return;
    handledTransitionRef.current = completedTransitions.revision;
    const now = getServerNow();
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
        // 本页可能隔了一阵（后台标签页、断线）才发现这一轮跑完：那时 Date.now() 已经很晚，
        // 用它比较会把「另一台设备早就看过」判成没看过。服务端记的完成时间才是事件时间。
        createdAt: getUnreadMarkTime(sessionId) || now,
        read: false,
      });
    }
    addMessages(fresh);
  }, [addMessages, completedTransitions, describe, getServerNow, getUnreadMarkTime, teamsReady]);

  // 名单到齐后把误建的记录清掉：以前按「不在名单里」建的普通成员 unread/done 记录
  // 会一直留在列表里（也一直占着红点），这里按当前名单回收。「等你回答」不动。
  useEffect(() => {
    if (!teamsReady) return;
    setMessages((current) => dropPlainTeamMemberMessages(
      current,
      (sessionId) => teamMemberSessionIds.has(sessionId) && !leaderSessionIds.has(sessionId),
    ));
  }, [teamsReady, teamMemberSessionIds, leaderSessionIds]);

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
        createdAt: getServerNow(),
        read: false,
      }]);
    });
  }, [addMessages, getServerNow]);

  // 本地置读只改了浏览器里的记录。会话行那个未读蓝点、红点计数都看服务端的未读标记，
  // 所以「已读」还要给每个涉及的会话发一次回执（POST /api/sessions/:id/read），
  // 否则点了「全部已读」记录变灰、标记还在，看起来像没生效。
  const sendReadReceipt = useCallback((sessionId: string) => {
    // 已归档/删除的会话还在列表里留一行（灰掉），但会话文件没了，发回执只会 404。
    if (!sessionByIdRef.current.has(sessionId)) return;
    void fetch(`/api/sessions/${encodeURIComponent(sessionId)}/read`, { method: "POST" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      })
      .catch((error: unknown) => {
        // 失败不回滚本地状态：下次点「已读」会再发一次，标记最多晚一点清掉。
        console.error("[pi-web] 标记会话已读失败", { sessionId, error });
      });
  }, []);

  const markRead = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    for (const sessionId of sessionIdsToMarkRead(messagesRef.current, ids)) sendReadReceipt(sessionId);
    const target = new Set(ids);
    setMessages((current) => trimSidebarMessages(current.map((message) => (
      target.has(message.id) ? { ...message, read: true } : message
    ))));
  }, [sendReadReceipt]);

  const markAllRead = useCallback(() => {
    for (const sessionId of sessionIdsToMarkRead(messagesRef.current)) sendReadReceipt(sessionId);
    setMessages((current) => trimSidebarMessages(current.map((message) => ({ ...message, read: true }))));
  }, [sendReadReceipt]);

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
