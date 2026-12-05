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
 * 启动时读出来，按「先认领再投递」逐条唤醒，崩溃或再重启都不会重复唤醒。
 *
 * 只恢复轮次，不恢复排队消息：排队的正文只存在内存里，重启后已经没了；
 * 而正在执行但未落盘的工具调用结果就靠唤醒消息里「先只读核对、别重做已完成的操作」来兜。
 */

export interface InterruptedRun {
  sessionId: string;
  cwd: string;
  sessionFile: string;
  /** 这一轮开始的时间（ISO）。 */
  startedAt: string;
}

interface StoredRuns {
  version: 1;
  runs: Record<string, InterruptedRun>;
}

/** 超过这个时间的标记不再恢复：几小时前的半轮已成陈迹，唤醒只会凭空花钱。 */
export const MAX_RECOVERY_AGE_MS = 24 * 60 * 60 * 1000;
/** 一次启动最多恢复多少个会话：串行唤醒，避免把合并后的内存压力重新堆起来。 */
export const MAX_RECOVERED_RUNS = 10;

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
    && typeof run.startedAt === "string";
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
 * 一轮真正开始时登记。**每次都换新的 `startedAt`**：它就是这个轮次的身份。
 *
 * 沿用旧记录的时间看似无害，但进程重启后磁盘上留着上一进程的旧轮次记录：用户手动打开这个
 * 会话、它自己也开了一轮，identity 没变，启动快照里那条旧候选就仍被当作「同一轮」而被认领掉
 * （随后因为正在运行被跳过），下一次重启这个正在跑的任务就再也恢复不了。
 */
export function markSessionRunStarted(input: { sessionId: string; cwd: string; sessionFile: string }): void {
  if (!input.sessionFile) return;
  update((next) => {
    next.set(input.sessionId, {
      sessionId: input.sessionId,
      cwd: input.cwd,
      sessionFile: input.sessionFile,
      startedAt: new Date().toISOString(),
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

/**
 * 消费快照里的那一条：只有文件里仍是同一轮（`startedAt` 没变）才删掉并返回。
 * 期间被结算过、或者同一会话已经开始了新的一轮，都返回 null 让调用方跳过——新记录归新轮次。
 */
export function claimInterruptedRun(run: InterruptedRun, options: {
  storePath?: string;
} = {}): InterruptedRun | null {
  let claimed: InterruptedRun | null = null;
  update((next) => {
    const current = next.get(run.sessionId);
    if (!current || current.startedAt !== run.startedAt) return false;
    next.delete(run.sessionId);
    claimed = current;
    return true;
  }, options.storePath);
  return claimed;
}

/**
 * 取走要恢复的标记：先删再投递，投递失败也不会在下次启动时重来。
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
 * 为什么需要它：恢复的消息在认领时就把标记删了，用户随后按 Stop 只清标记、清不到已经认领走的那条；
 * 而 `wakeSession()` 还在异步等初始化，投递前只查 `isRunning()` 时它正好是空闲的——于是刚被取消的
 * 任务会被恢复消息重新启动。代次一变，这次待投递的恢复就作废。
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
 * 它不算失败，也绝不能顺手清掉标记——那条记录现在归用户正在跑的这一轮。
 */
class RestartRecoverySkipped extends Error {
  readonly name = "RestartRecoverySkipped";
}

export interface RestartRecoveryResult {
  recovered: number;
  failed: number;
  skipped: number;
}

/**
 * 单条恢复轮次的等待上限。超时说明这是一个真正的长任务：宁可让下一条也起来（否则一条卡住的
 * 回合会让其余会话永远恢复不了），也不能把恢复整体挂住——没尝试过的记录还留在文件里。
 */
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
 * 等到这一轮真的结束，再让恢复循环去唤醒下一个。
 *
 * `wakeSession()` 只等到「回合开始」就返回（最多 2 秒），照它的节奏接着唤醒，
 * 10 个长任务会同时跑起来、大会话的内存峰值又堆回去——串行唤醒只是拉开 1.5 秒没有意义。
 * wrapper 没有暴露 settle 的 Promise，而这是一次启动期的一次性等待，为此去改每一轮的事件路径
 * 不划算，所以按秒查它的运行状态；wrapper 被关闭（回收、强制关闭）或停在等用户回答的弹窗上
 * 都算「没在后台干活」。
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
 * 启动时调用：串行唤醒每个被中断的会话，一次一个。
 * 关闭开关时只清空标记，不唤醒（避免旧的标记在用户重新打开开关后被突然唤醒）。
 */
export async function recoverInterruptedSessionRuns(options: {
  enabled?: boolean;
  limit?: number;
  storePath?: string;
  /** 每条之间的等待：串行唤醒要避开「一次拉起所有大会话」的内存峰值。 */
  gapMs?: number;
  /** 测试注入；默认懒加载 session-wake（避免与 rpc-manager 形成模块环）。 */
  wake?: (input: Parameters<typeof import("./session-wake").wakeSession>[0]) => Promise<void>;
  /** 测试注入：查询会话是否还在跑（默认懒加载 rpc-manager 的 getRpcSession）。 */
  getSession?: (sessionId: string) => TurnStateSource | undefined;
  turnWaitTimeoutMs?: number;
  turnPollMs?: number;
  /** 测试注入：两条之间的等待。 */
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
  // 候选在启动时就固定下来；认领按轮次核对，不会消费本进程新登记的记录。
  const candidates = snapshotInterruptedRuns({ storePath: options.storePath });
  for (const [index, candidate] of candidates.entries()) {
    if (index >= limit) break;
    // 同一个会话可能已被用户打开并正在运行：不要插唤醒消息，也不要消费它的记录
    // （正在跑的轮次自己会登记，重启后仍要能恢复）。
    const live = getSession(candidate.sessionId);
    if (live?.isAlive() && live.isRunning()) {
      result.skipped += 1;
      continue;
    }
    // 逐条认领：投递前才把它从文件里删掉，中途再退出时没尝试过的记录仍可恢复。
    // 认领按轮次身份核对，期间已经开始过新的一轮就跳过（那条记录归新轮次）。
    const run = claimInterruptedRun(candidate, { storePath: options.storePath });
    if (!run) continue;
    // 被 Leader 暂停的成员：连会话都不打开，中断的那一轮按已取消处理（认领时标记已删除）。
    if (isPausedTeamMember(run.sessionId)) {
      result.skipped += 1;
      continue;
    }
    // 认领之后用户仍可能按 Stop（那时标记已经不在了，只清得到 wrapper 的状态）：记下代次，
    // 投递前比对，变了就说明用户刚取消过这个会话，这次恢复作废。
    const stopCountAtClaim = sessionStopCount(run.sessionId);
    try {
      await wake({
        sessionId: run.sessionId,
        cwd: run.cwd,
        customType: RESTART_RECOVERY_MESSAGE_TYPE,
        content: restartRecoveryMessage(run),
        details: { startedAt: run.startedAt },
        delivery: "followUp",
        // 认领之后、真正投递之前，`wakeSession()` 还要打开会话、等扩展初始化和模型就绪。
        // 用户可能就在这段等待里自己启动了这个会话：此时再投一条 triggerTurn 的 followUp，
        // SDK 会把它排进用户正在跑的轮次，等于替一段旧任务再开一轮。投递前同步复检一次。
        beforeDeliver: () => {
          const current = getSession(run.sessionId);
          if (current?.isAlive() && current.isRunning()) throw new RestartRecoverySkipped();
          if (sessionStopCount(run.sessionId) !== stopCountAtClaim) throw new RestartRecoverySkipped();
          // 等待初始化期间被 Leader 暂停：与 team_send 的投递前复检同一条规则。
          if (isPausedTeamMember(run.sessionId)) throw new RestartRecoverySkipped();
        },
        onLateError: (error) => {
          console.warn("[pi-web] 重启恢复的唤醒在回合开始后失败", { sessionId: run.sessionId, error });
        },
      });
      result.recovered += 1;
    } catch (error) {
      if (error instanceof RestartRecoverySkipped) {
        result.skipped += 1;
        continue;
      }
      result.failed += 1;
      console.warn("[pi-web] 重启恢复失败", { sessionId: run.sessionId, error });
      continue;
    }
    // 这一轮没跑完就不要唤醒下一个：这才是「一次一个」。
    const wait = await waitForTurnEnd(run.sessionId, {
      timeoutMs: options.turnWaitTimeoutMs,
      pollMs: options.turnPollMs,
      getSession,
      sleep,
    });
    if (wait === "timeout") {
      console.warn("[pi-web] 重启恢复的这一轮超过等待上限，继续恢复下一个", { sessionId: run.sessionId });
    }
    if (gapMs > 0) await sleep(gapMs);
  }
  return result;
}
