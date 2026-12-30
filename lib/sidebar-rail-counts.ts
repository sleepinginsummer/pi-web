import type { SidebarRailCounts } from "@/components/SidebarRail";

/** 一个会话在导轨里归属的分组（消息是事件流，不参与会话归属）。 */
export type SessionBucket = "pinned" | "teams" | "projects";

export interface SessionBucketInput {
  /** 项目内按图钉 Pin 的会话。 */
  pinnedSessionIds: ReadonlySet<string>;
  /** 顶部置顶区里的会话（含由置顶会话派生的子代理）。 */
  topPinnedSessionIds: ReadonlySet<string>;
  /** 团队成员会话。 */
  teamSessionIds: ReadonlySet<string>;
}

/**
 * 一次会话只归一个分组：置顶（项目内 Pin 与顶部置顶区都算）优先，其次团队，最后项目。
 * 置顶是用户显式的归类动作，同一个会话不该再在原分组里重复计数——否则置顶会话的未读会
 * 同时点亮「置顶」和「项目」/「团队」。
 */
export function resolveSessionBucket(sessionId: string, input: SessionBucketInput): SessionBucket {
  if (input.pinnedSessionIds.has(sessionId) || input.topPinnedSessionIds.has(sessionId)) return "pinned";
  if (input.teamSessionIds.has(sessionId)) return "teams";
  return "projects";
}

export interface RailCountInput extends SessionBucketInput {
  /** 消息中心的记录：只用到会话、是否已读与类型。 */
  messages: ReadonlyArray<{ sessionId: string; read: boolean; kind: string }>;
  awaitingInputSessionIds: ReadonlySet<string>;
  runningSessionIds: ReadonlySet<string>;
}

/**
 * 导轨角标。三种角标各自的含义不同，不要混用：
 * - 消息视图：红点是「未读消息条数」，同一会话的多条未读各算一条；黄点是你还没回答的会话数。
 * - 置顶 / 团队 / 项目：红点是「未读会话数」，同一会话的多条未读只算一个。
 * - 消息视图不显示运行中转圈：它是事件流，不回答「哪些会话在跑」。
 */
export function buildRailCounts(input: RailCountInput): SidebarRailCounts {
  const empty = () => ({ unread: 0, ask: 0, running: false });
  const counts: SidebarRailCounts = { messages: empty(), pinned: empty(), teams: empty(), projects: empty() };

  // ask 由黄点单独计数，红点不再算它，避免同一件事提示两遍。
  const unreadMessages = input.messages.filter((message) => !message.read && message.kind !== "ask");
  counts.messages.unread = unreadMessages.length;

  const unreadSessions = new Set(unreadMessages.map((message) => message.sessionId));
  for (const sessionId of unreadSessions) counts[resolveSessionBucket(sessionId, input)].unread += 1;

  counts.messages.ask = input.awaitingInputSessionIds.size;
  for (const sessionId of input.awaitingInputSessionIds) counts[resolveSessionBucket(sessionId, input)].ask += 1;
  for (const sessionId of input.runningSessionIds) counts[resolveSessionBucket(sessionId, input)].running = true;

  return counts;
}

/**
 * 某个导轨视图能定位到的未读会话（按侧栏显示顺序去重）。
 * 消息视图看全部未读会话；其余视图只看归到自己的那些。
 */
export function unreadSessionsForView(input: {
  sessionIds: readonly string[];
  unreadSessionIds: ReadonlySet<string>;
  view: "messages" | SessionBucket;
  bucketOf: (sessionId: string) => SessionBucket;
}): string[] {
  const result = new Set<string>();
  for (const sessionId of input.sessionIds) {
    if (!input.unreadSessionIds.has(sessionId)) continue;
    if (input.view !== "messages" && input.bucketOf(sessionId) !== input.view) continue;
    result.add(sessionId);
  }
  return [...result];
}

/** 循环取下一个：游标为空或已不在列表里时从第一个开始。 */
export function nextInCycle(candidates: readonly string[], cursor: string | null): string | null {
  if (candidates.length === 0) return null;
  if (!cursor) return candidates[0];
  const index = candidates.indexOf(cursor);
  return candidates[(index + 1) % candidates.length];
}
