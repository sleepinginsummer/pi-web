import { existsSync } from "node:fs";
import { getRpcSession, startRpcSession, type AgentSessionWrapper } from "./rpc-manager";
import { invalidateSessionListCache, resolveSessionPath } from "./session-reader";

/**
 * Wake a session from the server: reopen it when its wrapper was reaped (the
 * page closed, the idle timeout passed, pi-web restarted) and deliver a
 * displayed custom message that starts a turn, the way a background subagent
 * reports back (lib/subagent-runtime.ts). Used by scheduled tasks and
 * background commands.
 *
 * `followUp` waits until the running turn has finished all its work; `steer`
 * is read after the current tool calls and can change what the model is doing.
 * An idle session starts a turn either way.
 */

export type WakeDelivery = "followUp" | "steer";

/** How long a wake waits for the turn to start before returning with an unconfirmed delivery. */
const DELIVERY_START_WAIT_MS = 2_000;

export class SessionWakeError extends Error {
  /** The target is gone for good; a recurring source should stop. */
  readonly permanent: boolean;

  constructor(message: string, permanent = false) {
    super(message);
    this.name = "SessionWakeError";
    this.permanent = permanent;
  }
}

export async function openSessionForDelivery(sessionId: string): Promise<AgentSessionWrapper> {
  let session = getRpcSession(sessionId);
  if (session?.isAlive() && session.diskFreshness() !== "current") {
    if (session.isRunning() || !session.evictIfDiskAhead()) {
      throw new SessionWakeError("the session file was changed outside pi-web");
    }
    session = undefined;
  }
  if (!session?.isAlive()) {
    const sessionFile = await resolveSessionPath(sessionId);
    if (!sessionFile) throw new SessionWakeError("the session no longer exists", true);
    ({ session } = await startRpcSession(sessionId, sessionFile, undefined));
  }
  return session;
}

export interface WakeSessionInput {
  sessionId: string;
  cwd: string;
  customType: string;
  content: string;
  details?: unknown;
  delivery: WakeDelivery;
  /**
   * 在会话就绪后、真正调用 sendCustomMessage 投递前的同步复检钩子。
   * 若等待初始化期间目标状态发生变化（例如成员被暂停或移出），抛错即可阻止投递。
   */
  beforeDeliver?: () => void;
  /** 需要确认实际启动的调用方可订阅。只入队或等待超时时，不能据此清理恢复记录。 */
  onUnconfirmed?: () => void;
  /** Called if the turn the wake started fails after the wake already resolved. */
  onLateError?: (error: unknown) => void;
}

// 同一会话可能同时收到重启恢复、定时任务和后台命令。串行到确认投递即可，不等待整轮结束。
const wakeHost = globalThis as typeof globalThis & { __piWebWakeLocks?: Map<string, Promise<void>> };
const wakeLocks = wakeHost.__piWebWakeLocks ??= new Map();

export async function wakeSession(input: WakeSessionInput): Promise<void> {
  if (!existsSync(input.cwd)) throw new SessionWakeError(`the project directory ${input.cwd} no longer exists`);
  const session = await openSessionForDelivery(input.sessionId);
  await session.waitUntilReady();
  const previous = wakeLocks.get(input.sessionId);
  const gate = Promise.withResolvers<void>();
  wakeLocks.set(input.sessionId, gate.promise);
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (previous) await previous;
    if (!session.isAlive()) throw new SessionWakeError("the session closed before delivery");
    const started = Promise.withResolvers<"started">();
    if (input.onUnconfirmed) {
      unsubscribe = session.onEvent((event) => {
        if (event.type === "agent_start") started.resolve("started");
      });
    }
    input.beforeDeliver?.();
    const delivery = session.inner.sendCustomMessage({
      customType: input.customType,
      content: input.content,
      display: true,
      details: input.details,
    }, { deliverAs: input.delivery, triggerTurn: true });
    // SDK 在排队时也会立刻返回。只有观察到 agent_start 才能确认已启动。
    const outcome = await Promise.race([
      delivery.then(() => "done" as const),
      started.promise,
      new Promise<"waiting">((resolve) => {
        timer = setTimeout(() => resolve("waiting"), DELIVERY_START_WAIT_MS);
      }),
    ]);
    invalidateSessionListCache();
    if (outcome !== "done") delivery.catch((error: unknown) => input.onLateError?.(error));
    if (outcome !== "started") input.onUnconfirmed?.();
  } finally {
    if (timer) clearTimeout(timer);
    unsubscribe?.();
    gate.resolve();
    if (wakeLocks.get(input.sessionId) === gate.promise) wakeLocks.delete(input.sessionId);
  }
}
