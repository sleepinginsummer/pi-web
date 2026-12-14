import { STREAM_CLOSED, STREAM_OPEN, type StreamEventSource } from "./sse-broker-client";

// 每份成功的轮询都检查，包括等待名单没变的情况。只通知已挂载的聊天窗口，
// 不缓存上一份名单，避免切回会话时用旧状态重开一个已结束的交互。
type PollListener = (awaiting: readonly string[], now: number) => void;
const listeners = new Set<PollListener>();
const RETRY_MS = 5_000;

export function notifyAwaitingInput(awaiting: readonly string[], now: number): void {
  for (const listener of listeners) listener(awaiting, now);
}

type MissingUi = {
  sessionId: string;
  source: StreamEventSource | null;
  connected: boolean;
};

/** 只在服务端等输入、本窗口没有交互时补发。请求成功不代表事件已经送到页面。 */
export function watchMissingUi(
  read: () => MissingUi | null,
  replay: (sessionId: string, signal: AbortSignal) => Promise<unknown>,
  reconnect: (sessionId: string) => void,
): () => void {
  let last: { sessionId: string; at: number; source: StreamEventSource | null } | undefined;
  let pending: AbortController | undefined;
  const check: PollListener = (awaiting, now) => {
    const target = read();
    if (!target || !awaiting.includes(target.sessionId)) {
      last = undefined;
      return;
    }
    const { sessionId, source, connected } = target;
    if (pending || (last?.sessionId === sessionId && now - last.at < RETRY_MS)) return;
    if (source && source.readyState !== STREAM_OPEN && source.readyState !== STREAM_CLOSED) return;

    // 重放也走原事件流。已握手的同一条流重放后仍完全静默，提前重连取回问卷。
    // 不打断发送等操作正在等待的握手，也不把换过的连接判为静默。
    if (!source || source.readyState === STREAM_CLOSED || (
      connected && last?.sessionId === sessionId && last.source === source && source.lastActivityAt <= last.at
    )) {
      last = { sessionId, at: now, source: null };
      reconnect(sessionId);
      return;
    }
    last = { sessionId, at: now, source };
    const controller = new AbortController();
    pending = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(RETRY_MS)]);
    void replay(sessionId, signal).catch((error: unknown) => {
      if (!controller.signal.aborted) console.warn("[pi-web] 补发待回答弹窗失败", { sessionId, error });
    }).finally(() => { pending = undefined; });
  };
  listeners.add(check);
  return () => {
    listeners.delete(check);
    pending?.abort();
  };
}
