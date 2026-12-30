import { invalidateSessionContext, peekSessionContextCache, prefetchSessionContext } from "./session-load-client";
import { deleteSessionViewSnapshot, peekSessionViewSnapshot, type SessionViewSnapshot } from "./session-view-cache";

/** 与列表的 lastActivityTime 一致，只比较用户和助手消息。 */
export function snapshotMayBeStale(snapshot: Pick<SessionViewSnapshot, "messages">, lastActivityMs?: number): boolean {
  if (typeof lastActivityMs !== "number" || !Number.isFinite(lastActivityMs)) return false;
  return !snapshot.messages.some((message) => {
    if (message.role !== "user" && message.role !== "assistant") return false;
    const time = message.timestamp;
    return typeof time === "number" && Number.isFinite(time) && time >= lastActivityMs;
  });
}

/** 排除已知落后的首屏，仍由 /context 的预取队列负责并发、版本校验和外部写入重试。 */
export function prefetchSessionView(sessionId: string, lastActivityMs?: number): void {
  const view = peekSessionViewSnapshot(sessionId);
  if (view && snapshotMayBeStale(view, lastActivityMs)) deleteSessionViewSnapshot(sessionId);
  const context = peekSessionContextCache(sessionId);
  if (context && snapshotMayBeStale(context.snapshot, lastActivityMs)) invalidateSessionContext(sessionId);
  prefetchSessionContext(sessionId);
}
