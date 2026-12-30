/**
 * 侧栏消息记录的纯数据部分：类型、持久化与裁剪规则。
 * 事件生成在 `hooks/useSidebarMessages.ts`，这里不依赖 React。
 */
export type SidebarMessageKind = "ask" | "unread" | "notify" | "done";
export type SidebarMessageBucket = "teams" | "pinned" | "projects";

export interface SidebarMessage {
  /** 事件级 id：ask 进入时间 / 未读标记时间 / 完成轮次 / 通知 requestId，同一会话的新事件不会复用。 */
  id: string;
  kind: SidebarMessageKind;
  sessionId: string;
  bucket: SidebarMessageBucket;
  /** 会话名快照；会话被归档后消息仍可读。 */
  title: string;
  project: string;
  /** Leader 主动通知的正文。 */
  text?: string;
  createdAt: number;
  read: boolean;
}

const STORAGE_KEY = "pi-web:sidebar-messages";
const STORAGE_VERSION = 1;
export const READ_HISTORY_LIMIT = 30;
const PENDING_LIMIT = 200;

function isMessage(value: unknown): value is SidebarMessage {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string"
    && (record.kind === "ask" || record.kind === "unread" || record.kind === "notify" || record.kind === "done")
    && typeof record.sessionId === "string"
    && (record.bucket === "teams" || record.bucket === "pinned" || record.bucket === "projects")
    && typeof record.title === "string"
    && typeof record.project === "string"
    && typeof record.createdAt === "number"
    && typeof record.read === "boolean";
}

export function loadSidebarMessages(): SidebarMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { version?: number; messages?: unknown };
    if (parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.messages)) return [];
    return trimSidebarMessages(parsed.messages.filter(isMessage));
  } catch {
    return [];
  }
}

export function saveSidebarMessages(messages: readonly SidebarMessage[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, messages }));
  } catch {
    // 隐私模式或配额满：消息只在本页有效，不影响会话本身。
  }
}

/**
 * 一次后台完成会同时落下「已完成」事件和一条未读标记，两者都会被镜像成列表记录：
 * 同一次完成因此显示成两条内容相同的消息，导轨红点也把它算两次。完成记录信息更具体，
 * 只去掉同会话、同一完成时间的镜像。另一轮可能只从跨页标记得知。
 */
function withoutCompletionMirrors(messages: readonly SidebarMessage[]): readonly SidebarMessage[] {
  const completionKey = (message: SidebarMessage) => `${message.createdAt}:${message.sessionId}`;
  const completed = new Set<string>();
  for (const message of messages) if (message.kind === "done") completed.add(completionKey(message));
  if (completed.size === 0) return messages;
  return messages.filter((message) => message.kind !== "unread" || !completed.has(completionKey(message)));
}

/**
 * 合并新事件：只按事件 id 去重，同一会话的新事件（新的 ask、新的完成、新的未读标记）
 * 都是不同 id，因此旧的「已读 / 移除」不会盖住它们。
 */
export function mergeSidebarMessages(
  current: readonly SidebarMessage[],
  incoming: readonly SidebarMessage[],
): SidebarMessage[] {
  if (incoming.length === 0) return current as SidebarMessage[];
  const known = new Set(current.map((message) => message.id));
  const fresh = incoming.filter((message) => {
    if (known.has(message.id)) return false;
    known.add(message.id);
    return true;
  });
  if (fresh.length === 0) return current as SidebarMessage[];
  return trimSidebarMessages([...fresh, ...current]);
}

/** 未读全部保留（有上限防爆），已读按事件时间只留最近 30 条。 */
export function trimSidebarMessages(messages: readonly SidebarMessage[]): SidebarMessage[] {
  const byTime = (a: SidebarMessage, b: SidebarMessage) => b.createdAt - a.createdAt;
  const kept = withoutCompletionMirrors(messages);
  const pending = kept.filter((message) => !message.read).sort(byTime).slice(0, PENDING_LIMIT);
  const read = kept.filter((message) => message.read).sort(byTime).slice(0, READ_HISTORY_LIMIT);
  return [...pending, ...read].sort(byTime);
}

/**
 * 已经打开过的会话，它的消息就算看过：切过去、在里面发消息都说明用户已经知道这件事，
 * 不该再让红点一直亮着等用户逐条点。没有要改的就原样返回，避免无意义的重渲染。
 */
export function markSessionsRead(
  messages: readonly SidebarMessage[],
  sessionIds: ReadonlySet<string>,
): SidebarMessage[] {
  if (sessionIds.size === 0) return messages as SidebarMessage[];
  let changed = false;
  const next = messages.map((message) => {
    if (message.read || !sessionIds.has(message.sessionId)) return message;
    changed = true;
    return { ...message, read: true };
  });
  return changed ? trimSidebarMessages(next) : messages as SidebarMessage[];
}

/** 已读回执与消息时间的容差：浏览器和服务器时钟总有偏差，宁可多清一条也别留着红点。 */
export const READ_RECEIPT_SLACK_MS = 2_000;

/**
 * 别的页面或设备看过这个会话之后，这条消息就算看过：`readAt` 是服务端记下的已读回执，
 * 晚于消息时间就说明有人在那之后打开过它。浏览器也是多设备用的，红点清了消息却没清，
 * 用户还得再点一遍，所以这里按回执清。没有要改的就原样返回。
 */
export function markReceiptsRead(
  messages: readonly SidebarMessage[],
  readAt: Readonly<Record<string, number>> | null | undefined,
): SidebarMessage[] {
  if (!readAt) return messages as SidebarMessage[];
  let changed = false;
  const next = messages.map((message) => {
    if (message.read) return message;
    const at = readAt[message.sessionId];
    if (typeof at !== "number" || at <= 0 || message.createdAt > at + READ_RECEIPT_SLACK_MS) return message;
    changed = true;
    return { ...message, read: true };
  });
  return changed ? trimSidebarMessages(next) : messages as SidebarMessage[];
}

/**
 * 团队里只有 Leader 的未读/完成进消息列表，普通成员跑完不计；「等你回答」任何成员都算。
 * 这条判断依赖异步取回的团队名单：首帧名单还是空的，按「不在名单里 = 不是成员」就会
 * 把普通成员的未读记录建出来（等名单到齐也不会自己消失）。所以调用方要在名单就绪前
 * 不建 unread/done 记录，并用这个函数把已经误建的清掉。
 */
export function dropPlainTeamMemberMessages(
  messages: readonly SidebarMessage[],
  isPlainTeamMember: (sessionId: string) => boolean,
): SidebarMessage[] {
  // 只回收「未读」和「完成」两类：ask 任何成员都算，notify 是 Leader 主动汇报，两者都不该按角色丢。
  const kept = messages.filter((message) => (
    (message.kind !== "unread" && message.kind !== "done") || !isPlainTeamMember(message.sessionId)
  ));
  return kept.length === messages.length ? (messages as SidebarMessage[]) : kept;
}

/** 「全部已读」要把哪些会话的服务端未读标记一起清掉：涉及到的会话去重。 */
export function sessionIdsToMarkRead(
  messages: readonly SidebarMessage[],
  ids?: readonly string[],
): string[] {
  const only = ids ? new Set(ids) : null;
  const sessionIds = new Set<string>();
  for (const message of messages) {
    if (!message.read && (!only || only.has(message.id))) sessionIds.add(message.sessionId);
  }
  return [...sessionIds];
}
