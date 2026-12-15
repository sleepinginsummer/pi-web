import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { trimLogPrefix } from "./bounded-log";
import { createProjectCommandBashOperations, type ProjectShellSettings } from "./project-command-env";
import type { WakeDelivery, WakeSessionInput } from "./session-wake";
import { BACKGROUND_COMMAND_MESSAGE_TYPE } from "./wake-message-types";
import type { BackgroundCommandDelivery, BackgroundCommandSnapshot } from "./types";

/**
 * Shell commands pi-web runs for a session in the background (the
 * `bash_background` tool). The process belongs to the pi-web process, not to a
 * turn: the turn that started it can end, the page can close. When the command
 * exits, and every `checkInSeconds` while it still runs, the session is woken
 * through lib/session-wake.ts.
 *
 * Commands run through the same shell, environment and command prefix as the
 * bash tool (createProjectCommandBashOperations). Output lives in memory; the
 * command list is also kept in `<agentDir>/pi-web-background-commands.json`. A
 * pi-web shutdown kills every running command's process tree, and the next
 * start marks those commands interrupted and wakes their sessions, so a model
 * told "you will be woken" is never left waiting for a wake that cannot come.
 */

export { BACKGROUND_COMMAND_MESSAGE_TYPE };
export const MAX_RUNNING_PER_SESSION = 10;
export const MAX_RUNNING_TOTAL = 30;
export const MIN_CHECK_IN_SECONDS = 60;
/**
 * 检查间隔的上限（一天）。
 *
 * 超过 2147483 秒时 Node 的 `setInterval` 会溢出被压成 1ms（实测
 * `TimeoutOverflowWarning: Timeout duration was set to 1`），于是「最多 12 次」的
 * 检查会在几毫秒内烧完并连写 12 次盘。24 小时已经远超这个功能的意义。
 */
export const MAX_CHECK_IN_SECONDS = 24 * 60 * 60;
export const MAX_CHECK_INS = 12;
const MAX_FINISHED_RECORDS = 30;
const MAX_LOG_CHARS = 256 * 1024;
const MAX_COMMAND_LENGTH = 8_000;
const NOTIFY_TAIL_LINES = 40;
const NOTIFY_TAIL_CHARS = 6_000;

interface CommandRecord {
  snapshot: BackgroundCommandSnapshot;
  lines: string[];
  logChars: number;
  partial: string;
  /** 仅运行中持有；命令结束后置空，避免 AbortError 未展开的 V8 栈帧强引用会话闭包。 */
  abort: AbortController | null;
  checkInTimer: ReturnType<typeof setInterval> | null;
  /** Wakes for this command run one at a time, in order. */
  wakeChain: Promise<void>;
}

const SECRET_REF_RE = /\{\{sec:[a-z][a-z0-9_-]{0,63}\}\}/;
const SECRET_REDACTED = "{{sec:redacted}}";
const SECRET_WAKE_FAILURE = "background command wake failed (secret refs present; details suppressed)";
const MAX_RAW_CHARS = MAX_LOG_CHARS * 2;

export interface BackgroundSecretExpansion {
  command: string;
  env: Record<string, string>;
}

/**
 * Per-run bridge supplied by the session's secret consumer over pi.events.
 * It is kept outside the serializable snapshot; the expanded command and env
 * only exist while the child process is being started.
 */
export interface BackgroundSecretRuntime {
  expand: () => BackgroundSecretExpansion | { blocked: string };
  scrub: <T>(value: T) => T;
  release?: () => void;
}

export function containsSecretRefs(text: string): boolean {
  return SECRET_REF_RE.test(text);
}

interface SecretRunState {
  runtime: BackgroundSecretRuntime;
  /** 仅运行中暂存原始输出，不写入 record；finish 固化安全行后立即清空并释放 runtime。 */
  raw: string;
  /** 超窗且截断点无换行时，跳过当前行剩余分块直到下一个换行。 */
  skipUntilNewline: boolean;
}

// runtime 闭包和运行中原文都不进 record/snapshot，持久化的 JSON 里只有占位命令和安全字段。
const secretRuns = new WeakMap<CommandRecord, SecretRunState>();

function scrubWithRuntime(runtime: BackgroundSecretRuntime, text: string): string {
  try {
    const out = runtime.scrub(text);
    return typeof out === "string" ? out : SECRET_REDACTED;
  } catch {
    return SECRET_REDACTED;
  }
}

function scrubRecordText(record: CommandRecord, text: string): string {
  const state = secretRuns.get(record);
  return state ? scrubWithRuntime(state.runtime, text) : text;
}

function releaseRecordSecrets(record: CommandRecord): void {
  const state = secretRuns.get(record);
  if (!state) return;
  secretRuns.delete(record);
  state.raw = "";
  try {
    state.runtime.release?.();
  } catch {
    // 释放失败不影响收尾。
  }
}

declare global {
  var __piWebBackgroundCommands: Map<string, CommandRecord> | undefined;
}

export function getBackgroundCommandStorePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-background-commands.json");
}

function readStoredSnapshots(path: string): BackgroundCommandSnapshot[] {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { commands?: unknown };
    if (!Array.isArray(parsed.commands)) return [];
    return parsed.commands.filter((item): item is BackgroundCommandSnapshot => {
      const snapshot = item as BackgroundCommandSnapshot;
      return Boolean(snapshot) && typeof snapshot.id === "string" && typeof snapshot.sessionId === "string"
        && typeof snapshot.cwd === "string" && typeof snapshot.command === "string" && typeof snapshot.startedAt === "number";
    });
  } catch (error) {
    console.warn("[pi-web] background command list is unreadable, starting empty:", error instanceof Error ? error.message : error);
    return [];
  }
}

/** Write the command list; best-effort, a failed write only loses the restart report. */
function persist(): void {
  const commands = globalThis.__piWebBackgroundCommands;
  if (!commands) return;
  const path = getBackgroundCommandStorePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writePrivateFileAtomicSync(path, JSON.stringify({
      version: 1,
      commands: [...commands.values()].map((record) => record.snapshot),
    }, null, 2));
  } catch (error) {
    console.warn("[pi-web] could not save the background command list:", error instanceof Error ? error.message : error);
  }
}

function emptyRecord(snapshot: BackgroundCommandSnapshot, abort: AbortController | null = null): CommandRecord {
  return {
    snapshot,
    lines: [],
    logChars: 0,
    partial: "",
    abort,
    checkInTimer: null,
    wakeChain: Promise.resolve(),
  };
}

function registry(): Map<string, CommandRecord> {
  if (!globalThis.__piWebBackgroundCommands) {
    const commands = new Map<string, CommandRecord>();
    globalThis.__piWebBackgroundCommands = commands;
    // Stopping a command kills its process group synchronously (pi's killProcessTree), so
    // this runs to the end even inside `exit`.
    process.once("exit", () => {
      for (const record of commands.values()) record.abort?.abort("exit");
    });
    const interrupted: CommandRecord[] = [];
    for (const snapshot of readStoredSnapshots(getBackgroundCommandStorePath())) {
      const record = emptyRecord(snapshot);
      if (isBackgroundCommandActive(snapshot.status)) {
        snapshot.status = "interrupted";
        snapshot.endedAt = Date.now();
        interrupted.push(record);
      }
      commands.set(snapshot.id, record);
    }
    if (interrupted.length > 0) {
      persist();
      for (const record of interrupted) reportInterrupted(record);
    }
  }
  return globalThis.__piWebBackgroundCommands;
}

/**
 * Load the list kept from the previous pi-web process. Running commands from
 * then are marked interrupted and their sessions are woken. Called at startup.
 */
export function recoverBackgroundCommands(): number {
  return registry().size;
}

export function isBackgroundCommandActive(status: BackgroundCommandSnapshot["status"]): boolean {
  return status === "running" || status === "stopping";
}

function appendLine(record: CommandRecord, line: string): void {
  record.lines.push(line);
  record.logChars = trimLogPrefix(record.lines, record.logChars + line.length + 1, MAX_LOG_CHARS, (entry) => entry.length + 1);
}

function stripTerminalCodes(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
}

/** 运行中按需脱敏：只返回已结束的行，未完成行（可能含已知凭据前缀）绝不外露。 */
function runningSecretLines(state: SecretRunState): string[] {
  const lines = stripTerminalCodes(state.raw).split("\n");
  lines.pop();
  if (lines.length === 0) return [];
  const scrubbed = scrubWithRuntime(state.runtime, lines.join("\n"));
  return scrubbed.split("\n");
}

/** 结束时一次固化安全行写进 record，随后由 releaseRecordSecrets 清空原文与快照。 */
function finalizeSecretOutput(record: CommandRecord, state: SecretRunState): void {
  const raw = stripTerminalCodes(state.raw);
  state.raw = "";
  if (!raw) {
    record.lines = [];
    record.partial = "";
    record.logChars = 0;
    return;
  }
  const parts = raw.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  const scrubbed = scrubWithRuntime(state.runtime, parts.join("\n"));
  const lines = scrubbed.split("\n");
  let chars = lines.reduce((total, line) => total + line.length + 1, 0);
  chars = trimLogPrefix(lines, chars, MAX_LOG_CHARS, (entry) => entry.length + 1);
  record.lines = lines;
  record.partial = "";
  record.logChars = chars;
}

/** 超限时只从换行边界截断；截断点无换行则丢弃整行并记住跳过到下一次换行。 */
function trimSecretRaw(state: SecretRunState, chunk: string): void {
  let incoming = chunk;
  if (state.skipUntilNewline) {
    const newline = incoming.indexOf("\n");
    if (newline === -1) return;
    incoming = incoming.slice(newline + 1);
    state.skipUntilNewline = false;
  }
  state.raw += incoming;
  if (state.raw.length <= MAX_RAW_CHARS) return;
  const start = state.raw.length - MAX_RAW_CHARS;
  if (state.raw[start - 1] === "\n") {
    state.raw = state.raw.slice(start);
    return;
  }
  const newline = state.raw.indexOf("\n", start);
  if (newline === -1) {
    state.raw = "";
    state.skipUntilNewline = true;
    return;
  }
  state.raw = state.raw.slice(newline + 1);
}

function appendOutput(record: CommandRecord, chunk: string): void {
  const secretState = secretRuns.get(record);
  if (secretState) {
    trimSecretRaw(secretState, chunk);
    return;
  }
  const lines = (record.partial + chunk.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")).split(/\r?\n/);
  record.partial = lines.pop() ?? "";
  if (record.partial.length > 8192) {
    lines.push(record.partial);
    record.partial = "";
  }
  for (const line of lines) appendLine(record, line.replace(/\r/g, ""));
}

function pruneFinished(): void {
  const finished = [...registry().entries()]
    .filter(([, record]) => !isBackgroundCommandActive(record.snapshot.status))
    .sort(([, a], [, b]) => (a.snapshot.endedAt ?? 0) - (b.snapshot.endedAt ?? 0));
  for (const [id, record] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_RECORDS))) {
    releaseRecordSecrets(record);
    registry().delete(id);
  }
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function readBackgroundCommandOutput(id: string, options: { lines?: number; search?: string } = {}): string[] | undefined {
  const record = registry().get(id);
  if (!record) return undefined;
  const secretState = secretRuns.get(record);
  let lines = secretState
    ? runningSecretLines(secretState)
    : record.partial ? [...record.lines, record.partial] : [...record.lines];
  if (options.search) {
    const needle = options.search.toLowerCase();
    lines = lines.filter((line) => line.toLowerCase().includes(needle));
  }
  const count = Math.min(Math.max(1, Math.floor(options.lines ?? 100)), 2000);
  return lines.slice(-count);
}

function outputTail(record: CommandRecord, lines: number): string {
  const tail = (readBackgroundCommandOutput(record.snapshot.id, { lines }) ?? []).join("\n");
  const clipped = tail.length > NOTIFY_TAIL_CHARS ? `…${tail.slice(-NOTIFY_TAIL_CHARS)}` : tail;
  return clipped.trim() ? clipped : "(no output)";
}

function title(snapshot: BackgroundCommandSnapshot): string {
  return `Background command [${snapshot.id}]${snapshot.label ? ` "${snapshot.label}"` : ""}`;
}

export function describeBackgroundCommand(snapshot: BackgroundCommandSnapshot, now = Date.now()): string {
  const elapsed = formatDuration((snapshot.endedAt ?? now) - snapshot.startedAt);
  const state = snapshot.status === "running"
    ? `running for ${elapsed}`
    : snapshot.status === "stopping"
      ? "stopping"
      : snapshot.status === "stopped"
        ? `stopped by the ${snapshot.stoppedBy ?? "user"} after ${elapsed}`
        : snapshot.status === "interrupted"
          ? `was interrupted by a pi-web restart after ${elapsed}`
        : snapshot.error
          ? `failed to run: ${snapshot.error}`
          : `exited with code ${snapshot.exitCode ?? "unknown"} after ${elapsed}`;
  return `${title(snapshot)} ${state}\n$ ${snapshot.command}`;
}

/** auto: a failure interrupts (steer), a success waits for the current work (followUp). */
export function resolveDelivery(delivery: BackgroundCommandDelivery, snapshot: Pick<BackgroundCommandSnapshot, "status">): WakeDelivery {
  if (delivery !== "auto") return delivery;
  return snapshot.status === "failed" ? "steer" : "followUp";
}

type WakeFn = (input: WakeSessionInput) => Promise<void>;
let wakeOverride: WakeFn | null = null;

/** Tests replace the wake; pi-web loads lib/session-wake.ts (and with it rpc-manager) on first use. */
export function setBackgroundCommandWakeForTests(fn: WakeFn | null): void {
  wakeOverride = fn;
}

async function wakeSession(input: WakeSessionInput): Promise<void> {
  if (wakeOverride) return wakeOverride(input);
  const { wakeSession: wake } = await import("./session-wake");
  return wake(input);
}

function wake(record: CommandRecord, content: string, delivery: WakeDelivery, kind: "exit" | "check-in"): void {
  const { snapshot } = record;
  // 唤醒可能在前一次投递之后等待很久；摘要必须对应这次事件，不能读到后来变化的状态。
  const details = {
    commandId: snapshot.id, kind, status: snapshot.status, exitCode: snapshot.exitCode, delivery,
    label: snapshot.label,
    durationMs: Math.max(0, (snapshot.endedAt ?? Date.now()) - snapshot.startedAt),
    endedAt: snapshot.endedAt,
  };
  const safeContent = scrubRecordText(record, content);
  // finish 在 wake 前已释放快照；带引用的命令唤醒失败只记录固定无敏感文本的原因。
  const failureReason = (error: unknown): string =>
    containsSecretRefs(snapshot.command) ? SECRET_WAKE_FAILURE : error instanceof Error ? error.message : String(error);
  record.wakeChain = record.wakeChain.then(async () => {
    try {
      await wakeSession({
        sessionId: snapshot.sessionId,
        cwd: snapshot.cwd,
        customType: BACKGROUND_COMMAND_MESSAGE_TYPE,
        content: safeContent,
        details,
        delivery,
        onLateError: (error) => {
          snapshot.notifyError = failureReason(error);
        },
      });
      snapshot.notifiedAt = Date.now();
      delete snapshot.notifyError;
      persist();
    } catch (error) {
      snapshot.notifyError = failureReason(error);
      console.warn("[pi-web] background command wake failed", { commandId: snapshot.id, error: snapshot.notifyError });
      persist();
    }
  });
}

function reportInterrupted(record: CommandRecord): void {
  const content = [
    `⚠️ ${describeBackgroundCommand(record.snapshot)}`,
    "pi-web restarted while it was running, so it was stopped and did not finish. Its output from before the restart is gone. Run it again if you still need the result.",
  ].join("\n\n");
  wake(record, content, "followUp", "exit");
}

function checkIn(record: CommandRecord): void {
  const { snapshot } = record;
  if (snapshot.status !== "running") return;
  snapshot.checkIns += 1;
  const last = snapshot.checkIns >= MAX_CHECK_INS;
  if (last && record.checkInTimer) {
    clearInterval(record.checkInTimer);
    record.checkInTimer = null;
  }
  const content = [
    `⏳ ${describeBackgroundCommand(snapshot)}`,
    `It is still running (check-in ${snapshot.checkIns}${last ? ", the last one; you will still be told when it exits" : ""}). Decide whether to keep waiting, read more with bash_background_output, or stop it with bash_background_stop if it looks stuck.`,
    `Last output:\n\`\`\`\n${outputTail(record, 20)}\n\`\`\``,
  ].join("\n\n");
  wake(record, content, "followUp", "check-in");
}

function finish(record: CommandRecord, result: { exitCode: number | null } | { error: string }): void {
  const { snapshot } = record;
  if (!isBackgroundCommandActive(snapshot.status)) return;
  const secretState = secretRuns.get(record);
  if (secretState) {
    finalizeSecretOutput(record, secretState);
  } else if (record.partial) {
    appendLine(record, record.partial);
    record.partial = "";
  }
  if (record.checkInTimer) clearInterval(record.checkInTimer);
  record.checkInTimer = null;
  snapshot.endedAt = Date.now();
  if (snapshot.status === "stopping" || record.abort?.signal.aborted) {
    snapshot.status = "stopped";
  } else if ("error" in result) {
    snapshot.status = "failed";
    snapshot.error = secretState ? scrubWithRuntime(secretState.runtime, result.error) : result.error;
  } else {
    snapshot.exitCode = result.exitCode;
    snapshot.status = result.exitCode === 0 ? "exited" : "failed";
  }
  record.abort = null;
  releaseRecordSecrets(record);
  pruneFinished();
  persist();
  // The agent stopped it itself and already knows.
  if (snapshot.stoppedBy === "agent") return;
  const lead = snapshot.status === "exited" ? "✅" : snapshot.status === "stopped" ? "⏹" : "❌";
  const content = [
    `${lead} ${describeBackgroundCommand(snapshot)}`,
    `Last output:\n\`\`\`\n${outputTail(record, NOTIFY_TAIL_LINES)}\n\`\`\``,
    "Read more with bash_background_output if needed.",
  ].join("\n\n");
  wake(record, content, snapshot.status === "stopped" ? "followUp" : resolveDelivery(snapshot.delivery, snapshot), "exit");
}

export interface StartBackgroundCommandInput {
  sessionId: string;
  cwd: string;
  command: string;
  label?: string;
  checkInSeconds?: number;
  delivery?: BackgroundCommandDelivery;
  shell?: ProjectShellSettings;
  /** Supplied by the background-command extension for commands containing sec refs. */
  secretRuntime?: BackgroundSecretRuntime;
}

export function startBackgroundCommand(input: StartBackgroundCommandInput): BackgroundCommandSnapshot {
  const command = input.command.trim();
  if (!command) throw new Error("command is required.");
  if (command.length > MAX_COMMAND_LENGTH) throw new Error(`command is longer than ${MAX_COMMAND_LENGTH} characters.`);
  const delivery = input.delivery ?? "auto";
  if (!["auto", "followUp", "steer"].includes(delivery)) throw new Error('delivery must be "auto", "followUp" or "steer".');
  let checkInSeconds: number | undefined;
  if (input.checkInSeconds !== undefined) {
    if (!Number.isFinite(input.checkInSeconds) || input.checkInSeconds < MIN_CHECK_IN_SECONDS) {
      throw new Error(`check_in_seconds must be at least ${MIN_CHECK_IN_SECONDS}.`);
    }
    if (input.checkInSeconds > MAX_CHECK_IN_SECONDS) {
      throw new Error(`check_in_seconds must be at most ${MAX_CHECK_IN_SECONDS} (24 hours).`);
    }
    checkInSeconds = Math.round(input.checkInSeconds);
  }
  const running = [...registry().values()].filter((record) => isBackgroundCommandActive(record.snapshot.status));
  if (running.filter((record) => record.snapshot.sessionId === input.sessionId).length >= MAX_RUNNING_PER_SESSION) {
    throw new Error(`This session already runs ${MAX_RUNNING_PER_SESSION} background commands. Stop one first.`);
  }
  if (running.length >= MAX_RUNNING_TOTAL) throw new Error(`pi-web already runs ${MAX_RUNNING_TOTAL} background commands. Stop some first.`);
  const secretRuntime = input.secretRuntime;
  const needsSecret = containsSecretRefs(command);
  if (needsSecret && !secretRuntime) {
    throw new Error(
      "This command contains pi-secret references, but background secret expansion is not available in this session. " +
      "Refusing to run the literal template; run it with the bash tool instead.",
    );
  }
  let expandedCommand = command;
  let expandedEnv: Record<string, string> | undefined;
  if (needsSecret && secretRuntime) {
    let expansion: ReturnType<BackgroundSecretRuntime["expand"]>;
    try {
      expansion = secretRuntime.expand();
    } catch {
      throw new Error("pi-secret could not expand this background command; it was not started.");
    }
    if (!expansion || typeof expansion !== "object") {
      throw new Error("pi-secret could not expand this background command; it was not started.");
    }
    if ("blocked" in expansion) {
      const reason = typeof expansion.blocked === "string" ? expansion.blocked : "pi-secret could not expand this background command.";
      throw new Error(scrubWithRuntime(secretRuntime, reason));
    }
    if (typeof expansion.command !== "string" || expansion.env === null || typeof expansion.env !== "object"
      || Array.isArray(expansion.env) || Object.values(expansion.env).some((value) => typeof value !== "string")) {
      throw new Error("pi-secret returned an invalid background expansion; the command was not started.");
    }
    expandedCommand = expansion.command;
    expandedEnv = expansion.env;
  }
  const rawLabel = input.label?.trim() ? input.label.trim().slice(0, 80) : undefined;
  const label = rawLabel === undefined ? undefined : secretRuntime ? scrubWithRuntime(secretRuntime, rawLabel) : rawLabel;

  const snapshot: BackgroundCommandSnapshot = {
    id: randomBytes(4).toString("hex"),
    sessionId: input.sessionId,
    cwd: input.cwd,
    command,
    ...(label ? { label } : {}),
    status: "running",
    startedAt: Date.now(),
    delivery,
    ...(checkInSeconds ? { checkInSeconds } : {}),
    checkIns: 0,
  };
  const abort = new AbortController();
  const record = emptyRecord(snapshot, abort);
  if (secretRuntime) {
    secretRuns.set(record, { runtime: secretRuntime, raw: "", skipUntilNewline: false });
  }
  registry().set(snapshot.id, record);
  persist();

  const prefix = input.shell?.getShellCommandPrefix();
  const operations = createProjectCommandBashOperations({ shellPath: input.shell?.getShellPath() });
  const decoder = new TextDecoder();
  try {
    const execution = operations.exec(prefix ? `${prefix}\n${expandedCommand}` : expandedCommand, input.cwd, {
      onData: (data) => appendOutput(record, decoder.decode(data, { stream: true })),
      signal: abort.signal,
      ...(expandedEnv ? { env: { ...process.env, ...expandedEnv } } : {}),
    });
    expandedEnv = undefined;
    execution.then(
      (result) => finish(record, { exitCode: result.exitCode }),
      (error: unknown) => finish(record, { error: error instanceof Error ? error.message : String(error) }),
    );
  } catch (error) {
    expandedEnv = undefined;
    finish(record, { error: error instanceof Error ? error.message : String(error) });
  }
  if (checkInSeconds) {
    record.checkInTimer = setInterval(() => checkIn(record), checkInSeconds * 1000);
    record.checkInTimer.unref?.();
  }
  return { ...snapshot };
}

export function getBackgroundCommand(id: string): BackgroundCommandSnapshot | undefined {
  const record = registry().get(id);
  return record ? { ...record.snapshot } : undefined;
}

export function listBackgroundCommands(filter: { cwd?: string; sessionId?: string } = {}): BackgroundCommandSnapshot[] {
  return [...registry().values()]
    .map((record) => ({ ...record.snapshot }))
    .filter((snapshot) => (filter.cwd === undefined || snapshot.cwd === filter.cwd)
      && (filter.sessionId === undefined || snapshot.sessionId === filter.sessionId))
    .sort((a, b) => Number(isBackgroundCommandActive(b.status)) - Number(isBackgroundCommandActive(a.status)) || b.startedAt - a.startedAt);
}

/** Stop a command and its process tree. The agent's own stop sends no wake; the user's does. */
export function stopBackgroundCommand(id: string, by: "agent" | "user"): BackgroundCommandSnapshot | undefined {
  const record = registry().get(id);
  if (!record) return undefined;
  if (isBackgroundCommandActive(record.snapshot.status)) {
    record.snapshot.status = "stopping";
    record.snapshot.stoppedBy = by;
    // 传入纯字符串原因，避免 Node 默认构造 DOMException 时捕获当前工具调用栈的闭包。
    record.abort?.abort("stopped");
    persist();
  }
  return { ...record.snapshot };
}

/** A permanently deleted session's commands: stopped without a wake, since nothing is left to tell. */
export function stopBackgroundCommandsForSession(sessionId: string): number {
  let stopped = 0;
  for (const record of registry().values()) {
    if (record.snapshot.sessionId !== sessionId || !isBackgroundCommandActive(record.snapshot.status)) continue;
    stopBackgroundCommand(record.snapshot.id, "agent");
    stopped += 1;
  }
  return stopped;
}

export function dismissBackgroundCommand(id: string): boolean {
  const record = registry().get(id);
  if (!record || isBackgroundCommandActive(record.snapshot.status)) return false;
  releaseRecordSecrets(record);
  registry().delete(id);
  persist();
  return true;
}
