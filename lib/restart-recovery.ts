import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { isRestartRecoveryEnabled } from "./restart-recovery-settings";
import { RESTART_RECOVERY_MESSAGE_TYPE } from "./wake-message-types";

/**
 * 重启恢复：记住「哪些会话的一轮还没跑完」，进程重启后把它们唤醒一次。
 *
 * 为什么需要落盘：wrapper 与运行状态都在内存里（`globalThis.__piSessions`），进程一死就没了，
 * 那个跑到一半的轮次也就无从得知。这里在轮次开始/结束时维护一份极小的 JSON（每个会话一条），
 * 启动时固定候选，投递前复核原轮次。初始化期间保留记录，实际开始后由 agent_start 换成新轮次。
 * 排队正文另存于 pending-message-store，重启后只供用户移回，不在这里自动重发。
 */

export interface InterruptedRun {
  sessionId: string;
  cwd: string;
  sessionFile: string;
  /** 这一轮开始的时间（ISO）。 */
  startedAt: string;
  /** 旧记录缺少此字段，只与同时间的旧记录匹配。 */
  runId?: string;
}

interface StoredRuns {
  version: 1;
  runs: Record<string, InterruptedRun>;
}

/** 超过这个时间的标记不再恢复：几小时前的半轮已成陈迹，唤醒只会凭空花钱。 */
export const MAX_RECOVERY_AGE_MS = 24 * 60 * 60 * 1000;
/** 一次启动最多尝试恢复多少个候选，其余记录留待下次启动。 */
export const MAX_RECOVERED_RUNS = 10;

/** 启动恢复最多同时占用四个名额，包含初始化等待与后台运行。 */
export const MAX_CONCURRENT_RECOVERIES = 4;

const STORE_NAME = "pi-web-interrupted-runs.json";

/**
 * 进程内缓存（按文件路径分桶）。放在 `globalThis` 里而不是模块变量：wrapper 通过
 * `globalThis.__piSessions` 跨热更新存活，旧 wrapper 调到的旧模块实例如果各自持有一份快照，
 * 结束 A 时会把新实例刚登记的 B 整份覆盖掉（写回去的还会是已经结束的记录）。
 * 与 wrapper 注册表同一生命周期，两个实例读写的是同一张表。
 */
const cacheKey = "__piWebInterruptedRuns";
type RunCache = Map<string, Map<string, InterruptedRun>>;

function cacheStore(): RunCache {
  const holder = globalThis as typeof globalThis & { [cacheKey]?: RunCache };
  holder[cacheKey] ??= new Map();
  return holder[cacheKey];
}

export function getInterruptedRunsPath(agentDir = getAgentDir()): string {
  return join(agentDir, STORE_NAME);
}

function isInterruptedRun(value: unknown): value is InterruptedRun {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const run = value as Record<string, unknown>;
  return typeof run.sessionId === "string"
    && typeof run.cwd === "string"
    && typeof run.sessionFile === "string"
    && typeof run.startedAt === "string"
    && (run.runId === undefined || typeof run.runId === "string");
}

function load(storePath = getInterruptedRunsPath()): Map<string, InterruptedRun> {
  const store = cacheStore();
  const hit = store.get(storePath);
  if (hit) return hit;
  const runs = new Map<string, InterruptedRun>();
  store.set(storePath, runs);
  if (!existsSync(storePath)) return runs;
  try {
    const parsed = JSON.parse(readFileSync(storePath, "utf8")) as Partial<StoredRuns>;
    for (const [sessionId, run] of Object.entries(parsed.runs ?? {})) {
      if (isInterruptedRun(run)) runs.set(sessionId, run);
    }
  } catch (error) {
    // 标记文件损坏时另存一份再从空开始：丢掉恢复能力也不能拖死启动。
    console.warn("[pi-web] 恢复记录损坏，已忽略", error);
    try {
      renameSync(storePath, `${storePath}.corrupt-${Date.now()}`);
    } catch {
      // 连备份都失败就只忽略内容。
    }
  }
  return runs;
}

function persist(next: Map<string, InterruptedRun>, storePath = getInterruptedRunsPath()): void {
  mkdirSync(dirname(storePath), { recursive: true });
  const stored: StoredRuns = { version: 1, runs: Object.fromEntries(next) };
  writePrivateFileAtomicSync(storePath, JSON.stringify(stored));
}

function update(change: (next: Map<string, InterruptedRun>) => boolean, storePath = getInterruptedRunsPath()): void {
  const current = load(storePath);
  const next = new Map(current);
  if (!change(next)) return;
  cacheStore().set(storePath, next);
  try {
    persist(next, storePath);
  } catch (error) {
    // 记不下就到不了恢复那一步，但不能影响正在进行的对话。
    console.warn("[pi-web] 恢复记录写入失败", error);
  }
}

/**
 * 每次登记都生成独立轮次 ID。结算后旧时间不再保留，同毫秒重开或时钟回拨都可能复用时间。
 * 保留原有时间排序和过期判断，启动时的旧快照不能认领后来登记的新轮次。
 */
export function markSessionRunStarted(input: { sessionId: string; cwd: string; sessionFile: string }): void {
  if (!input.sessionFile) return;
  update((next) => {
    // 同一会话连续接管时，保持原有的时间顺序。
    const previous = Date.parse(next.get(input.sessionId)?.startedAt ?? "");
    const now = Date.now();
    next.set(input.sessionId, {
      sessionId: input.sessionId,
      cwd: input.cwd,
      sessionFile: input.sessionFile,
      runId: randomUUID(),
      startedAt: new Date(previous >= now ? previous + 1 : now).toISOString(),
    });
    return true;
  });
}

/** 这一轮结束（正常、出错、被 Stop、压缩后续跑完都算）：不再需要恢复。 */
export function markSessionRunSettled(sessionId: string): void {
  update((next) => next.delete(sessionId));
}

/** 会话被永久删除时清掉它的标记，别在下次启动时唤起一个不存在的会话。 */
export function forgetSessionRun(sessionId: string): void {
  markSessionRunSettled(sessionId);
}

/** 只读快照（调试面板/测试用）。 */
export function readInterruptedRuns(storePath = getInterruptedRunsPath()): InterruptedRun[] {
  return [...load(storePath).values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
}

/** 测试隔离：丢掉进程内副本，下次从磁盘重新读。 */
export function resetInterruptedRunsForTests(): void {
  cacheStore().clear();
  stopCounts().clear();
}

/** 丢掉过期、目录或会话文件已消失的记录；返回是否改动过。 */
function pruneRuns(next: Map<string, InterruptedRun>, now: number): boolean {
  let changed = false;
  for (const [sessionId, run] of [...next]) {
    const startedAt = Date.parse(run.startedAt);
    const stale = Number.isNaN(startedAt) || now - startedAt > MAX_RECOVERY_AGE_MS;
    if (stale || !existsSync(run.cwd) || !existsSync(run.sessionFile)) {
      next.delete(sessionId);
      changed = true;
    }
  }
  return changed;
}

/**
 * 启动时的恢复候选快照（只读，不消费）：顺手丢掉过期、目录或会话文件已消失的记录。
 *
 * 必须是固定快照，不能每轮都去读实时表：等待前一条恢复跑完的这段时间里，用户新开的会话
 * 会往同一张表登记记录，实时认领会把它们当成候选——先删标记、再因为「正在运行」跳过，
 * 下一次重启就恢复不了它们了。恢复出来的会话自己开跑时也会重新登记，同样不能被自己吃掉。
 */
export function snapshotInterruptedRuns(options: {
  now?: number;
  storePath?: string;
} = {}): InterruptedRun[] {
  const now = options.now ?? Date.now();
  const storePath = options.storePath ?? getInterruptedRunsPath();
  update((next) => pruneRuns(next, now), storePath);
  return readInterruptedRuns(storePath);
}

function sameInterruptedRun(current: InterruptedRun, snapshot: InterruptedRun): boolean {
  return current.startedAt === snapshot.startedAt && current.runId === snapshot.runId;
}
/**
 * 仅认领仍与启动快照匹配的轮次。
 * 期间被结算过、或者同一会话已经开始了新的一轮，都返回 null 让调用方跳过——新记录归新轮次。
 */
export function claimInterruptedRun(run: InterruptedRun, options: {
  storePath?: string;
} = {}): InterruptedRun | null {
  let claimed: InterruptedRun | null = null;
  update((next) => {
    const current = next.get(run.sessionId);
    if (!current || !sameInterruptedRun(current, run)) return false;
    next.delete(run.sessionId);
    claimed = current;
    return true;
  }, options.storePath);
  return claimed;
}

/**
 * 只读核对轮次身份，使用与最终认领相同的条件。
 *
 * 恢复会话要先打开 wrapper、等扩展初始化，这段异步等待可能很久；在此之前不能消费记录，
 * 否则初始化超时或此时进程再次退出，这条未跑完的轮次就永久丢了。
 */
export function currentInterruptedRun(run: InterruptedRun, options: {
  storePath?: string;
} = {}): InterruptedRun | null {
  const current = load(options.storePath ?? getInterruptedRunsPath()).get(run.sessionId);
  return current && sameInterruptedRun(current, run) ? current : null;
}


/**
 * 批量取走标记，供关闭恢复时丢弃旧记录。正常启动不能在投递前消费。
 * 目录或会话文件已经消失、或标记过期的直接丢弃。
 */
export function claimInterruptedRuns(options: {
  limit?: number;
  now?: number;
  storePath?: string;
} = {}): InterruptedRun[] {
  const limit = options.limit ?? MAX_RECOVERED_RUNS;
  const now = options.now ?? Date.now();
  const claimed: InterruptedRun[] = [];
  update((next) => {
    let changed = pruneRuns(next, now);
    for (const [sessionId, run] of next) {
      if (claimed.length >= limit) break;
      claimed.push(run);
      next.delete(sessionId);
      changed = true;
    }
    return changed;
  }, options.storePath);
  return claimed;
}

/** 唤醒消息：先只读核对现状，再继续；已完成的操作不要重做。 */
export function restartRecoveryMessage(run: InterruptedRun): string {
  const startedAt = new Date(run.startedAt);
  const started = Number.isNaN(startedAt.getTime()) ? run.startedAt : startedAt.toLocaleString("zh-CN", { hour12: false });
  return [
    `pi-web 在上一次运行中重启了（这一轮开始于 ${started}），当时正在执行的这一轮被中断。`,
    "",
    "请按下面的顺序处理：",
    "1. 先用只读方式核对现状：相关文件、命令输出、git 状态。",
    "2. 已经生效的操作不要重做——工具调用可能已经执行，只是结果没来得及写进会话。",
    "3. 从中断处接着完成；如果这一轮其实已经做完，直接说明现状即可，不要重复执行。",
  ].join("\n");
}

/**
 * 进程级「这个会话被用户按过 Stop」的次数。放在 `globalThis` 里：它必须跨 wrapper（恢复要在
 * 会话还没打开、或刚被重新打开时判断取消意图）和跨热更新都活着，而它只在一个进程内有意义。
 *
 * 为什么需要它：恢复的标记在初始化期间仍留在磁盘上，但 Stop 可能发生在 wrapper 尚未就绪、
 * 清不到标记的时候；而 `wakeSession()` 还在异步等初始化，投递前只查 `isRunning()` 正好是空闲的——
 * 于是刚被取消的任务会被恢复消息重新启动。代次一变，这次待投递的恢复就作废。
 */
const stopCountKey = "__piWebSessionStopCounts";

function stopCounts(): Map<string, number> {
  const holder = globalThis as typeof globalThis & { [stopCountKey]?: Map<string, number> };
  holder[stopCountKey] ??= new Map();
  return holder[stopCountKey];
}

/** 用户按下 Stop 时调用（内部中止不算）。 */
export function noteSessionStopped(sessionId: string): void {
  stopCounts().set(sessionId, (stopCounts().get(sessionId) ?? 0) + 1);
}

/** 这个会话被用户 Stop 过几次；恢复在投递前比对认领时的值。 */
export function sessionStopCount(sessionId: string): number {
  return stopCounts().get(sessionId) ?? 0;
}

/**
 * 内部信号：初始化期间这个会话已经被用户自己启动了，恢复不再投递。
 * 它不算失败；只有 Stop/暂停这类明确取消才清理旧标记，被用户接管时新轮次的标记必须留着。
 */
class RestartRecoverySkipped extends Error {
  readonly name = "RestartRecoverySkipped";

  constructor(readonly reason: "superseded" | "running" | "stop" | "paused") {
    super(`restart recovery skipped: ${reason}`);
  }
}

// 快照和进程缓存共用同一个轮次对象，新轮次会换对象。投递结果不明时在本进程内继续
// 占用这条记录，阻止重复唤醒。记录被替换或进程重启后不再生效。
const recoveryHost = globalThis as typeof globalThis & { __piWebRecoveringRuns?: WeakSet<InterruptedRun> };
const recoveringRuns = recoveryHost.__piWebRecoveringRuns ??= new WeakSet();

export interface RestartRecoveryResult {
  recovered: number;
  failed: number;
  skipped: number;
  /** 已调用投递、但两秒内没看到真实 agent_start；记录保留，等真实开始替换或下次启动再恢复。 */
  pending?: number;
}

/** 单条恢复等待 30 分钟后记录告警；仍在运行的会话继续占用并发名额。 */
export const MAX_TURN_WAIT_MS = 30 * 60 * 1000;
/** 查一次「还在不在跑」的间隔。 */
const TURN_POLL_MS = 1_000;

/** 判断一个会话是否还在后台干活所需的最小接口（wrapper 的一部分）。 */
export interface TurnStateSource {
  isAlive(): boolean;
  isRunning(): boolean;
  isAwaitingInput(): boolean;
}

export type TurnWaitResult = "settled" | "awaiting-input" | "closed" | "timeout";

/**
 * 等这一轮结束后释放恢复名额。`wakeSession()` 在回合开始时就返回，不能用它的返回值判断空闲。
 * wrapper 没有 settle Promise，因此按秒查询；关闭或停下来等用户回答也视为不再后台运行。
 */
export async function waitForTurnEnd(sessionId: string, options: {
  timeoutMs?: number;
  pollMs?: number;
  getSession?: (sessionId: string) => TurnStateSource | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<TurnWaitResult> {
  const timeoutMs = options.timeoutMs ?? MAX_TURN_WAIT_MS;
  const pollMs = options.pollMs ?? TURN_POLL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const getSession = options.getSession ?? await defaultSessionLookup();
  const deadline = now() + timeoutMs;
  for (;;) {
    const live = getSession(sessionId);
    if (!live?.isAlive()) return "closed";
    if (!live.isRunning()) return "settled";
    if (live.isAwaitingInput()) return "awaiting-input";
    if (now() >= deadline) return "timeout";
    await sleep(pollMs);
  }
}

/** 默认的会话查询：懒加载 rpc-manager（它会导入本模块登记标记，静态导入会形成环）。 */
async function defaultSessionLookup(): Promise<(sessionId: string) => TurnStateSource | undefined> {
  const { getRpcSession } = await import("./rpc-manager");
  return (sessionId) => getRpcSession(sessionId);
}

/**
 * 启动时调用：最多四个会话并发恢复，任意一个结束后补入下一条。
 * 关闭开关时只清空标记，不唤醒（避免旧的标记在用户重新打开开关后被突然唤醒）。
 */
export async function recoverInterruptedSessionRuns(options: {
  enabled?: boolean;
  limit?: number;
  storePath?: string;
  /** 相邻恢复启动之间的全局间隔，错开四个 worker 的加载启动。 */
  gapMs?: number;
  /** 测试注入；默认懒加载 session-wake（避免与 rpc-manager 形成模块环）。 */
  wake?: typeof import("./session-wake").wakeSession;
  /** 测试注入：查询会话是否还在跑（默认懒加载 rpc-manager 的 getRpcSession）。 */
  getSession?: (sessionId: string) => TurnStateSource | undefined;
  turnWaitTimeoutMs?: number;
  turnPollMs?: number;
  /** 测试注入：启动间隔与轮次等待。 */
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<RestartRecoveryResult> {
  const enabled = options.enabled ?? isRestartRecoveryEnabled();
  const result: RestartRecoveryResult = { recovered: 0, failed: 0, skipped: 0 };
  if (!enabled) {
    const discarded = claimInterruptedRuns({ limit: Number.MAX_SAFE_INTEGER, storePath: options.storePath });
    result.skipped = discarded.length;
    return result;
  }
  const limit = options.limit ?? MAX_RECOVERED_RUNS;
  // 在首次异步等待之前保存快照，不能把当前进程刚启动的任务也当成中断的旧任务。
  const candidates = snapshotInterruptedRuns({ storePath: options.storePath });
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // 懒加载：rpc-manager 会导入本模块登记标记，静态导入会形成环。
  const [{ wakeSession }, { getRpcSession }, { findMembershipBySession }] = await Promise.all([
    import("./session-wake"),
    import("./rpc-manager"),
    import("./teams"),
  ]);
  /** 被 Leader 暂停的成员不接受任何自动唤醒；团队文件读不出来时按未暂停处理，别让坏文件卡住启动恢复。 */
  const isPausedTeamMember = (sessionId: string): boolean => {
    try {
      return findMembershipBySession(sessionId)?.member.paused === true;
    } catch (error) {
      console.warn("[pi-web] 读取团队状态失败，重启恢复按未暂停处理", { sessionId, error });
      return false;
    }
  };
  const wake = options.wake ?? wakeSession;
  const getSession = options.getSession ?? ((sessionId: string) => getRpcSession(sessionId));
  const gapMs = options.gapMs ?? 1_500;
  const storePath = options.storePath ?? getInterruptedRunsPath();
  const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error);
  const waitOptions = {
    timeoutMs: options.turnWaitTimeoutMs,
    pollMs: options.turnPollMs,
    getSession,
    sleep,
  };
  const waitForRecoveredTurn = async (run: InterruptedRun): Promise<void> => {
    const wait = await waitForTurnEnd(run.sessionId, waitOptions);
    if (wait === "timeout") {
      // 超时不代表回合结束，直接腾出名额会让实际并发突破四个。只告警，继续等它停止。
      console.warn("[pi-web] 重启恢复的这一轮超过等待上限，继续占用恢复名额", { sessionId: run.sessionId });
      await waitForTurnEnd(run.sessionId, { ...waitOptions, timeoutMs: Number.POSITIVE_INFINITY });
    }
  };
  const recoverCandidate = async (candidate: InterruptedRun): Promise<void> => {
    const { sessionId, startedAt, cwd } = candidate;
    const live = getSession(sessionId);
    if (recoveringRuns.has(candidate) || (live?.isAlive() && live.isRunning())) {
      result.skipped += 1;
      return;
    }
    if (!currentInterruptedRun(candidate, { storePath })) return;
    if (isPausedTeamMember(sessionId)) {
      claimInterruptedRun(candidate, { storePath });
      result.skipped += 1;
      return;
    }

    recoveringRuns.add(candidate);
    const stopCount = sessionStopCount(sessionId);
    let attempted = false;
    let unconfirmed = false;
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await wake({
            sessionId, cwd,
            customType: RESTART_RECOVERY_MESSAGE_TYPE,
            content: restartRecoveryMessage(candidate),
            details: { startedAt },
            delivery: "followUp",
            beforeDeliver: () => {
              // 初始化可能耗时很久。该钩子与 SDK 投递之间没有异步等待。
              if (!currentInterruptedRun(candidate, { storePath })) throw new RestartRecoverySkipped("superseded");
              if (sessionStopCount(sessionId) !== stopCount) throw new RestartRecoverySkipped("stop");
              const current = getSession(sessionId);
              if (current?.isAlive() && current.isRunning()) throw new RestartRecoverySkipped("running");
              if (isPausedTeamMember(sessionId)) throw new RestartRecoverySkipped("paused");
              attempted = true;
            },
            onUnconfirmed: () => { unconfirmed = true; },
            onLateError: (error) => {
              console.warn("[pi-web] 重启恢复投递后失败", { sessionId, startedAt, error: describeError(error) });
            },
          });
          break;
        } catch (error) {
          if (error instanceof RestartRecoverySkipped) {
            if (error.reason === "stop" || error.reason === "paused") claimInterruptedRun(candidate, { storePath });
            result.skipped += 1;
            console.info("[pi-web] 跳过重启恢复", { sessionId, startedAt, reason: error.reason });
            return;
          }
          // 只重试尚未投递的临时失败。SDK 已接手时，即使抛错也不能断定没有执行。
          const permanent = error instanceof Error && "permanent" in error && error.permanent === true;
          const retry = !attempted && !permanent && attempt === 1;
          console.warn("[pi-web] 重启恢复失败", {
            sessionId, startedAt, attempt, attempted, retry, error: describeError(error),
          });
          if (retry) continue;
          unconfirmed = attempted;
          result.failed += 1;
          return;
        }
      }
      if (unconfirmed) {
        result.pending = (result.pending ?? 0) + 1;
        console.info("[pi-web] 重启恢复尚未确认启动，保留原轮次记录", { sessionId, startedAt });
      } else {
        // agent_start 通常已替换记录。只清原轮次，绝不动新标记。
        claimInterruptedRun(candidate, { storePath });
        result.recovered += 1;
      }
      await waitForRecoveredTurn(candidate);
    } finally {
      if (!unconfirmed) recoveringRuns.delete(candidate);
    }
  };

  let nextCandidate = 0;
  let hasStarted = false;
  let startTail = Promise.resolve();
  const worker = async (): Promise<void> => {
    for (;;) {
      // 取下标在首次 await 之前完成；四个 worker 不会重复领取同一候选。
      const index = nextCandidate++;
      if (index >= candidates.length || index >= limit) return;
      // 只串行化启动间隔，不等待别的会话初始化或运行完毕。
      startTail = startTail.then(async () => {
        if (hasStarted && gapMs > 0) await sleep(gapMs);
        hasStarted = true;
      });
      await startTail;
      await recoverCandidate(candidates[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_RECOVERIES, candidates.length) }, worker));
  return result;
}
