import type { GitStatusResponse } from "./git-types";

interface Scan {
  controller: AbortController;
  result: Promise<GitStatusResponse>;
  readers: number;
}

const pending = new Map<string, Scan>();

/** 只合并同一目录正在进行的扫描。刷新必须越过文件修改或切分支前发出的请求。 */
export function fetchGitStatus(cwd: string, signal: AbortSignal, refresh = false): Promise<GitStatusResponse> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let scan = pending.get(cwd);
  if (!scan || refresh) {
    const controller = new AbortController();
    const result = fetch(`/api/git/status?cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal, cache: "no-store" })
      .then(async res => {
        if (!res.ok) throw new Error(`Failed to load Git status (HTTP ${res.status})`);
        return res.json() as Promise<GitStatusResponse>;
      })
      .finally(() => {
        if (pending.get(cwd)?.controller === controller) pending.delete(cwd);
      });
    scan = { controller, result, readers: 0 };
    pending.set(cwd, scan);
  }
  const current = scan;
  current.readers++;
  return new Promise<GitStatusResponse>((resolve, reject) => {
    // 文件树和聊天区卸载时间不同，最后一个读者离开时才停止服务端扫描。
    const abort = () => {
      if (--current.readers === 0) {
        if (pending.get(cwd) === current) pending.delete(cwd);
        current.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    current.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
