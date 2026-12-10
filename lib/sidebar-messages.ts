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
 * 合并新事件：只按事件 id 去重，同一会话的新事件（新的 ask、新的完成、新的未读标记）
 * 都是不同 id，因此旧的「已读 / 移除」不会盖住它们。
 */
export function mergeSidebarMessages(
  current: readonly SidebarMessage[],
  incoming: readonly SidebarMessage[],
): SidebarMessage[] {
  if (incoming.length === 0) return current as SidebarMessage[];
  const known = new Set(current.map((message) => message.id));
  const fresh = incoming.filter((message) => !known.has(message.id));
  if (fresh.length === 0) return current as SidebarMessage[];
  return trimSidebarMessages([...fresh, ...current]);
}

/** 未读全部保留（有上限防爆），已读按事件时间只留最近 30 条。 */
export function trimSidebarMessages(messages: readonly SidebarMessage[]): SidebarMessage[] {
  const byTime = (a: SidebarMessage, b: SidebarMessage) => b.createdAt - a.createdAt;
  const pending = messages.filter((message) => !message.read).sort(byTime).slice(0, PENDING_LIMIT);
  const read = messages.filter((message) => message.read).sort(byTime).slice(0, READ_HISTORY_LIMIT);
  return [...pending, ...read].sort(byTime);
}
