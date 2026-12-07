import { pageId } from "./page-debug";
import type { StreamEventSource } from "./sse-broker-client";

export type ConnectionOutcome = "connected" | "timeout" | "closed" | "startup_error";

/** 连接故障可能恰好阻塞 HTTP 池；异步上报可以迟到，原始客户端时间用于与服务端日志对齐。 */
export function reportConnectionOutcome(sessionId: string, startedAt: number, outcome: ConnectionOutcome, source: StreamEventSource): void {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  void (async () => {
    try {
      const report = {
        sessionId, pageId: pageId(), startedAt, elapsedMs: Math.max(0, Date.now() - startedAt), outcome,
        readyState: source.readyState, transport: source.transport ?? "unknown",
        visibility: document.visibilityState, online: navigator.onLine,
        sharedWorkerSupported: typeof SharedWorker !== "undefined",
      };
      console.info("[pi-web] event_connection", report);
      const response = await fetch("/api/diagnostics/connection", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report), keepalive: true, signal: controller.signal,
      });
      if (!response.ok) console.warn("[pi-web] 连接诊断上报失败", response.status);
    } catch {
      // 包括 fetch 同步抛错；上报绝不能中断原本的握手结算或触发消息重发。
      console.warn("[pi-web] 连接诊断未送达服务端，记录保留在浏览器控制台");
    } finally {
      clearTimeout(timer);
    }
  })();
}
