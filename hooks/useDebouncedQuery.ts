import { useEffect, useState } from "react";

type Settled<T> = { url: string; data: T } | { url: string; failed: true };

/**
 * 防抖 GET：每个停顿后的 URL 只发一次请求（null 表示禁用）。
 * 结果会标记它对应的 URL，因此旧 URL 迟到的回答会被忽略，新请求也会中止被替换的请求。
 * `data` 和 `failed` 只描述当前 URL：请求进行中两者都为空，失败后 URL 变化前不会自动重试。
 */
export function useDebouncedQuery<T>(url: string | null, delayMs = 150) {
  const [settled, setSettled] = useState<Settled<T> | null>(null);

  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(url, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`request failed: ${res.status}`);
          return res.json() as Promise<T>;
        })
        .then((data) => setSettled({ url, data }))
        .catch(() => {
          // 被下一个 URL 替换的请求会以中止结束；真正的失败记录为 failed，避免调用方一直停在加载中。
          if (!controller.signal.aborted) setSettled({ url, failed: true });
        });
    }, delayMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, delayMs]);

  const current = settled !== null && settled.url === url ? settled : null;
  return {
    data: current && "data" in current ? current.data : null,
    failed: current !== null && "failed" in current,
    loading: url !== null && current === null,
  };
}
