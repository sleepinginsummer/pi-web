/**
 * 切换会话或分支时跟随调用方取消。沿用历史分页的控制器写法，
 * 兼容没有 AbortSignal.any / timeout 的 Safari 16.2。
 */
export function withPageDeadline(signal: AbortSignal | undefined, ms: number, onTimeout: () => void) {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (signal?.aborted) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    onTimeout();
    controller.abort();
  }, ms);
  return {
    signal: controller.signal,
    release: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    },
  };
}

/** 期限覆盖读取响应体。主动切换仍算取消，超时必须作为可重试错误交给页面。 */
export async function withRequestDeadline<T>(
  ms: number,
  request: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  let timedOut = false;
  const deadline = withPageDeadline(parent, ms, () => { timedOut = true; });
  try {
    return await request(deadline.signal);
  } catch (error) {
    if (timedOut) throw new DOMException("请求超时，请重试", "TimeoutError");
    throw error;
  } finally {
    deadline.release();
  }
}
