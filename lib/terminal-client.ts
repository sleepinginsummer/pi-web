import type { Terminal } from "@xterm/xterm";

/** 尺寸重排可能先用旧的滚动范围同步视口，等待真正绘制完成后再恢复跟随。 */
export function createTerminalRefit(
  terminal: Pick<Terminal, "cols" | "rows" | "buffer" | "onRender" | "scrollToBottom">,
  fit: () => void,
  requestFrame: (callback: FrameRequestCallback) => number = requestAnimationFrame,
  cancelFrame: (id: number) => void = cancelAnimationFrame,
) {
  let followAfterResize = false;
  let frame: number | undefined;
  const cancelFollow = () => {
    followAfterResize = false;
    if (frame !== undefined) cancelFrame(frame);
    frame = undefined;
  };
  const render = terminal.onRender(() => {
    if (!followAfterResize || frame !== undefined) return;
    // onRender 后 xterm 还会执行视口同步；下一帧的公开滚动接口才能使用最终范围。
    frame = requestFrame(() => {
      frame = undefined;
      if (!followAfterResize) return;
      followAfterResize = false;
      terminal.scrollToBottom();
    });
  });
  return {
    refit() {
      const follow = followAfterResize || terminal.buffer.active.viewportY === terminal.buffer.active.baseY;
      const { cols, rows } = terminal;
      fit();
      if (follow && (cols !== terminal.cols || rows !== terminal.rows)) followAfterResize = true;
    },
    cancelFollow,
    dispose() { cancelFollow(); render.dispose(); },
  };
}
export async function terminalRequest(path: string, options?: RequestInit): Promise<{ id?: string; cwd?: string }> {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(15_000) });
  const data = await response.json().catch(() => {
    throw new Error(`Terminal request failed (HTTP ${response.status}): server returned an empty or invalid JSON response. Check the pi-web server log.`);
  });
  if (!data || typeof data !== "object") throw new Error(`Terminal request failed (HTTP ${response.status}): invalid JSON response. Check the pi-web server log.`);
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

export function createTerminalWriter(id: string, onError: (error: Error) => void) {
  let pending = Promise.resolve();
  let stopped = false;
  let bufferedInput: { type: "input"; data: string } | null = null;
  const enqueue = (body: Record<string, unknown>) => {
    if (stopped) return;
    pending = pending.then(async () => {
      if (stopped) return;
      if (body === bufferedInput) bufferedInput = null;
      await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }).catch((error: Error) => {
      // Delivery is ambiguous after a network error. Never replay shell input.
      stopped = true;
      onError(error);
    });
  };
  return {
    write(data: string) {
      if (stopped) return;
      for (const chunk of data.match(/[\s\S]{1,32768}/gu) ?? []) {
        if (bufferedInput && bufferedInput.data.length + chunk.length <= 65536) bufferedInput.data += chunk;
        else {
          bufferedInput = { type: "input", data: chunk };
          enqueue(bufferedInput);
        }
      }
    },
    resize(cols: number, rows: number) {
      bufferedInput = null;
      enqueue({ type: "resize", cols, rows });
    },
    stop() { stopped = true; bufferedInput = null; return pending; },
  };
}

/** 连接恢复时先解析历史，完成后才开放输入；旧连接的解析回调不能提前解锁新连接。 */
export function createTerminalReplayGate(onReady: () => void) {
  let generation = 0;
  let connected = false;
  let awaitingHistory = true;
  let pendingWrites = 0;
  let ready = false;
  const completeIfReady = () => {
    if (!connected || awaitingHistory || pendingWrites > 0 || ready) return;
    ready = true;
    onReady();
  };
  return {
    open(allowStartupHistory: boolean) {
      generation++;
      connected = true;
      awaitingHistory = !allowStartupHistory;
      ready = false;
      completeIfReady();
    },
    disconnect() {
      generation++;
      connected = false;
      ready = false;
    },
    historyEmpty() {
      awaitingHistory = false;
      completeIfReady();
    },
    beginHistoryWrite() {
      const startedGeneration = generation;
      pendingWrites++;
      let finished = false;
      return () => {
        if (finished) return;
        finished = true;
        pendingWrites--;
        if (startedGeneration === generation) awaitingHistory = false;
        completeIfReady();
      };
    },
    canSend: () => connected && ready && pendingWrites === 0,
  };
}
