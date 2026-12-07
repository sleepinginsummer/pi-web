// Reads for the messages an extension posts while no run goes (a timer, a file
// watcher: `sendMessage({ display: true })`). pi writes each one before its
// `message_end`, so a read started after that event finds it; useAgentSession
// appends what the read found after its loaded window (`entriesAfter()`).
//
// The page's return uses the same queue: a page frozen in the background never
// sees what was written meanwhile (SSE replays the in-flight message and pending
// dialogs, not completed entries), and while a run goes it may have finished
// whole tool turns it never showed.

export interface IdleMessageReadRequest {
  /**
   * 回到前台的补读：客户端认为正在运行时也读。断线期间完成的轮次不会由事件流重放，
   * 只靠运行状态对账补不上那部分消息。
   */
  whileRunning?: boolean;
}

interface PendingRead {
  sid: string;
  request: IdleMessageReadRequest;
  /** 让这次读取的调用方（顶栏刷新按钮）等到结论：读完、被跳过或被下一次请求合并。 */
  done: Array<() => void>;
}

export interface IdleMessageReadOptions {
  /** Reads of the session already under way: one may hold an answer from before the message. */
  pendingReads: (sid: string) => Array<Promise<unknown> | undefined>;
  read: (sid: string, request: IdleMessageReadRequest) => Promise<unknown>;
  /** False once the read is no longer wanted: another session is shown, or a run started. */
  wanted: (sid: string, request: IdleMessageReadRequest) => boolean;
  onError?: (error: unknown) => void;
}

/**
 * One read at a time. A message arriving while a read is under way asks for one
 * more after it (that read may have been answered before the message was
 * written); every message arriving meanwhile shares that one. Each read first
 * waits out the session's other reads under way, which can land after it.
 *
 * Requests for the same session merge while one is waiting (`whileRunning` keeps
 * its strongest demand); a request for another session replaces it, as before.
 */
export function createIdleMessageReads(options: IdleMessageReadOptions): (sid: string, request?: IdleMessageReadRequest) => Promise<void> {
  let running = false;
  let next: PendingRead | null = null;
  return (sid, request = {}) => new Promise<void>((resolve) => {
    if (next?.sid === sid) {
      next.request = { ...request, whileRunning: next.request.whileRunning === true || request.whileRunning === true };
      next.done.push(resolve);
      return;
    }
    // 另一个会话的请求被顶掉：那次读取不会发生，等它的人（顶栏刷新按钮）当场收尾。
    next?.done.forEach((done) => done());
    next = { sid, request, done: [resolve] };
    if (running) return;
    running = true;
    void (async () => {
      try {
        while (next !== null) {
          const current = next;
          next = null;
          try {
            if (!options.wanted(current.sid, current.request)) continue;
            try {
              await Promise.allSettled(options.pendingReads(current.sid));
              if (options.wanted(current.sid, current.request)) await options.read(current.sid, current.request);
            } catch (error) {
              options.onError?.(error);
            }
          } finally {
            // 这次读取（或它被跳过的决定）已经有结论：等着它的调用方可以收尾了。
            current.done.forEach((done) => done());
          }
        }
      } finally {
        running = false;
      }
    })();
  });
}

/**
 * The messages a tail read of the branch found after `anchor`, the loaded
 * window's last entry, or null when the read does not reach back to it (more
 * entries came than it holds, or the branch moved): only a full read can say
 * what the window should show then.
 */
export function entriesAfter<T>(
  anchor: string,
  tail: { messages: readonly T[]; entryIds: readonly string[] },
): { messages: T[]; entryIds: string[] } | null {
  const index = tail.entryIds.lastIndexOf(anchor);
  if (index < 0) return null;
  return { messages: tail.messages.slice(index + 1), entryIds: tail.entryIds.slice(index + 1) };
}

/** 两页都含同一锚点时，旧页补足祖先，新页提供锚点之后的分支。 */
export function mergeBranchTailEntryIds(
  anchor: string,
  previous: readonly string[] | undefined,
  next: string[] | undefined,
): string[] | undefined {
  if (!previous || !next) return next;
  const oldIndex = previous.lastIndexOf(anchor);
  const nextIndex = next.lastIndexOf(anchor);
  if (nextIndex < 0 || oldIndex <= nextIndex) return next;
  return [...previous.slice(0, oldIndex), ...next.slice(nextIndex)];
}
