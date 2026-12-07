import { randomUUID } from "node:crypto";

/** 只接收固定阶段名和元数据，禁止传入消息正文、附件或凭据。 */
export interface RequestDiagnostics {
  stage(name: string): void;
  finish(outcome: string, error?: unknown): void;
}

export function traceRequest(kind: string, metadata: Record<string, unknown>, signal?: AbortSignal): RequestDiagnostics {
  const started = performance.now();
  const requestId = randomUUID();
  let stage = "received";
  let stageStarted = started;
  let finished = false;
  const write = (event: string, extra: Record<string, unknown> = {}) => {
    console.info("[pi-web] request_diagnostic " + JSON.stringify({
      at: new Date().toISOString(), kind, traceId: requestId, ...metadata, event, stage,
      elapsedMs: Math.round(performance.now() - started),
      stageMs: Math.round(performance.now() - stageStarted), ...extra,
    }));
  };
  write("received");
  // 等待中也留证据：请求一直不返回时，不能只在成功之后才能知道它到过服务端。
  const timer = setInterval(() => write("waiting"), 5_000);
  timer.unref();
  const aborted = () => write("client_aborted");
  signal?.addEventListener("abort", aborted, { once: true });
  if (signal?.aborted) aborted();
  return {
    stage(name) {
      if (finished) return;
      write("stage_end");
      stage = name;
      stageStarted = performance.now();
      write("stage_start");
    },
    finish(outcome, error) {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      signal?.removeEventListener("abort", aborted);
      // 任意异常文本可能夹带上游响应或凭据；这里只记异常类型，业务错误仍按原路径返回。
      write(outcome, error ? { errorName: error instanceof Error ? error.name : "UnknownError" } : {});
    },
  };
}
