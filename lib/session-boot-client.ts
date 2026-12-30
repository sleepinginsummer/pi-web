declare global {
  interface Window {
    __piSessionBoot?: Map<string, {
      controller: AbortController;
      response: Promise<Response | null>;
      started: number;
    }>;
  }
}

// 只交接一次原始响应，解析、409 重试和版本校验继续由各自的读取入口负责。
export async function fetchInitialSessionResource(url: string, init: RequestInit): Promise<Response> {
  const requests = typeof window !== "undefined" ? window.__piSessionBoot : undefined;
  if (!requests?.has(url)) return fetch(url, init);
  // Strict Mode 会立即撤销第一次挂载。等这一步结束再取走响应，避免第二次挂载重复请求。
  await Promise.resolve();
  if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
  const item = requests.get(url);
  if (!item) return fetch(url, init);
  requests.delete(url);
  if (init.headers || Date.now() - item.started > 3000) {
    item.controller.abort();
    return fetch(url, init);
  }
  // 信号在读取响应体期间也必须有效。
  init.signal?.addEventListener("abort", () => item.controller.abort(), { once: true });
  return (await item.response) ?? fetch(url, init);
}

export function discardInitialContext(sid: string) {
  if (typeof window === "undefined") return;
  const requests = window.__piSessionBoot;
  if (!requests) return;
  const url = `/api/sessions/${encodeURIComponent(sid)}/context?deferThinking=1&deferMedia=1&tail=50`;
  requests.get(url)?.controller.abort();
  requests.delete(url);
}
