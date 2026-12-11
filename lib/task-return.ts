import { BACKGROUND_COMMAND_MESSAGE_TYPE, SCHEDULED_TASK_MESSAGE_TYPE } from "./wake-message-types";

/**
 * 「任务返回的消息」：不是人说的话，而是某个任务跑完后写进会话的消息。
 * 它们原来在信息流里是一张卡片（components/CustomMessageView.tsx），现在收成一行事件条，
 * 由这里给出「什么任务、结果如何」。只认 pi-web 明确知道的几类；团队消息、重启恢复、
 * 压缩摘要和未知扩展的消息都不算，仍按原来的卡片显示。
 */

/** `/review`（pi-session-review 扩展）把审查报告作为自定义消息写进会话。 */
export const REVIEW_REPORT_MESSAGE_TYPE = "session-review-report";
/** 子代理跑完后投给父会话的回报：pi-web 自己的和 @tintinweb/pi-subagents 的。 */
export const SUBAGENT_NOTIFICATION_MESSAGE_TYPES = ["pi-web:subagent-notification", "subagent-notification"] as const;

export type TaskReturnKind = "scheduled" | "command" | "review" | "subagent";

export type TaskReturnState = "running" | "done" | "failed" | "stopped" | "interrupted";

export interface TaskReturnInfo {
  kind: TaskReturnKind;
  /** 这一行展示的名字（命令的 label、任务名、子代理描述）；没有就由界面按类型给默认名。 */
  name?: string;
  state: TaskReturnState;
  exitCode?: number | null;
  durationMs?: number;
  /** 任务结束（或消息送达）的时刻，用来在结果栏显示结束时间。 */
  endedAt?: number;
}

/** 读这些字段只需要结构，不依赖完整的 CustomMessage。 */
export interface TaskReturnMessage {
  role?: string;
  customType?: string;
  display?: boolean;
  content?: unknown;
  details?: unknown;
  timestamp?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (asRecord(block)?.type === "text" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
    .join("\n");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `4m22s`、`1h05m`、`45s`（lib/background-commands.ts 的 formatDuration）还原成毫秒。 */
export function parseTaskDuration(text: string): number | undefined {
  const hours = /(\d+)h(\d+)m/.exec(text);
  if (hours) return (Number(hours[1]) * 3600 + Number(hours[2]) * 60) * 1000;
  const minutes = /(\d+)m(\d+)s/.exec(text);
  if (minutes) return (Number(minutes[1]) * 60 + Number(minutes[2])) * 1000;
  const seconds = /(\d+)s\b/.exec(text);
  if (seconds) return Number(seconds[1]) * 1000;
  return undefined;
}

const COMMAND_STATUS_STATES: Record<string, TaskReturnState> = {
  running: "running",
  stopping: "running",
  exited: "done",
  failed: "failed",
  stopped: "stopped",
  interrupted: "interrupted",
};

/** 旧消息的 details 里没有 label 和耗时，从正文第一行的标题里读。 */
function readCommandFromText(text: string): { name?: string; state?: TaskReturnState; exitCode?: number | null; durationMs?: number } {
  const title = text.split("\n", 1)[0] ?? "";
  const label = /Background command \[[^\]]*\](?: "([^"]*)")?/.exec(title)?.[1];
  const commandLine = text.split("\n").find((line) => line.startsWith("$ "))?.slice(2).trim();
  const exited = /exited with code (-?\d+|unknown)/.exec(title);
  let state: TaskReturnState | undefined;
  let exitCode: number | null | undefined;
  if (exited) {
    exitCode = exited[1] === "unknown" ? null : Number(exited[1]);
    state = exitCode === 0 ? "done" : "failed";
  } else if (/stopped by the (agent|user)/.test(title)) state = "stopped";
  else if (/was interrupted/.test(title)) state = "interrupted";
  else if (/failed to run/.test(title)) state = "failed";
  else if (/running for|stopping/.test(title)) state = "running";
  const duration = /(?:after|for) (\d+h\d+m|\d+m\d+s|\d+s)\b/.exec(title)?.[1];
  return {
    name: nonEmptyString(label) ?? nonEmptyString(commandLine),
    state,
    exitCode,
    durationMs: duration ? parseTaskDuration(duration) : undefined,
  };
}

function readCommand(message: TaskReturnMessage, text: string): TaskReturnInfo | null {
  const details = asRecord(message.details);
  const fromText = readCommandFromText(text);
  const status = nonEmptyString(details?.status);
  const state = (status ? COMMAND_STATUS_STATES[status] : undefined) ?? fromText.state;
  if (!state) return null;
  const detailExitCode = details && "exitCode" in details
    ? (finiteNumber(details.exitCode) ?? (details.exitCode === null ? null : undefined))
    : undefined;
  const exitCode = detailExitCode !== undefined ? detailExitCode : fromText.exitCode;
  return {
    kind: "command",
    name: nonEmptyString(details?.label) ?? fromText.name,
    // 退出码不是 0 的成功状态按失败算：状态和退出码不该互相矛盾。
    state: state === "done" && exitCode != null && exitCode !== 0 ? "failed" : state,
    exitCode,
    durationMs: finiteNumber(details?.durationMs) ?? fromText.durationMs,
    endedAt: finiteNumber(details?.endedAt) ?? message.timestamp,
  };
}

function readScheduled(message: TaskReturnMessage, text: string): TaskReturnInfo {
  const details = asRecord(message.details);
  return {
    kind: "scheduled",
    name: nonEmptyString(details?.name) ?? nonEmptyString(/Scheduled task "([^"]*)"/.exec(text)?.[1]),
    state: "done",
    endedAt: message.timestamp,
  };
}

function readSubagent(message: TaskReturnMessage): TaskReturnInfo {
  const details = asRecord(message.details);
  const status = nonEmptyString(details?.status);
  const createdAt = nonEmptyString(details?.createdAt);
  const completedAt = nonEmptyString(details?.completedAt);
  const started = createdAt ? Date.parse(createdAt) : Number.NaN;
  const ended = completedAt ? Date.parse(completedAt) : Number.NaN;
  return {
    kind: "subagent",
    name: nonEmptyString(details?.description) ?? nonEmptyString(details?.profile),
    state: status === "failed" || status === "error" ? "failed" : status === "aborted" ? "stopped" : status === "interrupted" ? "interrupted" : status === "running" || status === "queued" ? "running" : "done",
    durationMs: Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : undefined,
    endedAt: Number.isFinite(ended) ? ended : message.timestamp,
  };
}

/**
 * 这条消息是不是任务返回的消息，是的话给出它的一行摘要。
 * `display: false` 的自定义消息只给模型看（lib/message-display.ts），不算。
 */
export function readTaskReturn(message: TaskReturnMessage): TaskReturnInfo | null {
  if (message.role !== "custom" || !message.display) return null;
  if (message.customType === BACKGROUND_COMMAND_MESSAGE_TYPE) return readCommand(message, messageText(message.content));
  if (message.customType === SCHEDULED_TASK_MESSAGE_TYPE) return readScheduled(message, messageText(message.content));
  if (message.customType === REVIEW_REPORT_MESSAGE_TYPE) return { kind: "review", state: "done", endedAt: message.timestamp };
  if ((SUBAGENT_NOTIFICATION_MESSAGE_TYPES as readonly string[]).includes(message.customType ?? "")) return readSubagent(message);
  return null;
}


/** 只读一条消息的角色与内容块，找未回答的问卷用。 */
export interface AskCallMessage {
  role?: string;
  content?: unknown;
}

/** 只读工具调用 id 的容器：toolResults 那样的 Map 或一个 Set 都行。 */
export interface AnsweredToolCalls {
  has(id: string): boolean;
}

/**
 * 这一轮里有没有还没回答的问卷（`ask_user_question` 调用没有配对结果）。
 * 有的话这一轮在等用户回答，不能折叠。
 */
export function hasUnansweredAsk(
  messages: readonly AskCallMessage[],
  start: number,
  end: number,
  answeredToolCallIds: AnsweredToolCalls,
): boolean {
  for (let index = start; index < end; index++) {
    const message = messages[index];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const record = asRecord(block);
      if (record?.type !== "toolCall" || record.toolName !== "ask_user_question") continue;
      const id = nonEmptyString(record.toolCallId);
      if (!id || !answeredToolCallIds.has(id)) return true;
    }
  }
  return false;
}

/** 汇总行里的「失败」：失败、被停止、被中断都算没成功。 */
export function isTaskReturnFailure(info: TaskReturnInfo): boolean {
  return info.state === "failed" || info.state === "stopped" || info.state === "interrupted";
}

/** 只用同一命令的结束回报更新进度条；名称相同的不同命令不能互相覆盖。 */
function commandIdentity(message: TaskReturnMessage): string | undefined {
  if (message.customType !== BACKGROUND_COMMAND_MESSAGE_TYPE) return undefined;
  return nonEmptyString(asRecord(message.details)?.commandId)
    ?? /Background command \[([^\]]+)\]/.exec(messageText(message.content).split("\n", 1)[0])?.[1];
}
/**
 * 展示层的任务边界。连续多条任务回报可以没有助手回答；review 也可能只落一份报告。
 * 这里只补展示边界，不改 getTurnAnchors() 的持久化回合计数和大纲语义。
 */
export function taskReturnSources(messages: readonly (TaskReturnMessage & { stopReason?: string })[]) {
  let betweenRuns = true;
  const infos: Array<TaskReturnInfo | null> = [];
  const ownAnchors: boolean[] = [];
  for (const message of messages) {
    const info = readTaskReturn(message);
    infos.push(info);
    ownAnchors.push(info !== null && betweenRuns);
    if (message.role === "assistant") {
      betweenRuns = message.stopReason === "stop" || message.stopReason === "aborted";
    } else if (message.role === "user" || message.role === "toolResult" || message.role === "bashExecution") {
      betweenRuns = false;
    } else if (message.role === "custom" && message.display && !info) {
      // 未知扩展或团队对话不并入前面的任务串。
      betweenRuns = false;
    }
  }
  // 折叠仍按事件当时的状态判断，避免把每次进度提醒重复计入成功/失败。
  const terminals = new Map<string, TaskReturnInfo>();
  for (let index = 0; index < messages.length; index++) {
    const info = infos[index];
    const id = commandIdentity(messages[index]);
    if (id && info?.kind === "command" && info.state !== "running") terminals.set(id, info);
  }
  const displayInfos = infos.map((info, index) => {
    if (info?.kind !== "command" || info.state !== "running") return info;
    const id = commandIdentity(messages[index]);
    const terminal = id ? terminals.get(id) : undefined;
    return terminal ? { ...terminal, name: info.name ?? terminal.name } : info;
  });
  return { infos, ownAnchors, displayInfos };
}

export interface TaskReturnRun {
  start: number;
  end: number;
}

/** 将展示窗口里相邻的任务回合归为一串；普通回合、运行中或等待输入的回合形成边界。 */
export function taskReturnRuns(infos: readonly (TaskReturnInfo | null)[], start: number, end: number): TaskReturnRun[] {
  const runs: TaskReturnRun[] = [];
  for (let index = start; index < end;) {
    const from = index++;
    if (infos[from]) while (index < end && infos[index]) index++;
    runs.push({ start: from, end: index });
  }
  return runs;
}

/** 搜索、大纲与阅读恢复共用定位信号；返回原请求身份，避免每帧触发重复展开。 */
export function taskReturnRevealToken(
  entryIds: readonly (string | undefined)[],
  start: number,
  end: number,
  targets: readonly ({ entryId: string; token: unknown } | null)[],
): unknown {
  for (const target of targets) {
    if (!target) continue;
    for (let index = start; index < end; index++) {
      if (entryIds[index] === target.entryId) return target.token;
    }
  }
  return undefined;
}

/** 只折已结束任务自身的内容；运行中回报、手动命令和可见非任务消息保持独立展示。 */
export function canFoldTaskReturnGroup(
  messages: readonly (TaskReturnMessage & { stopReason?: string })[],
  group: { start: number; end: number; isLiveTail: boolean },
  answeredToolCalls: AnsweredToolCalls,
): boolean {
  if (group.isLiveTail || readTaskReturn(messages[group.start])?.state === "running") return false;
  for (let index = group.start + 1; index < group.end; index++) {
    const message = messages[index];
    if (message.role === "bashExecution") return false;
    if (message.role === "custom" && message.display && !readTaskReturn(message)) return false;
    if (message.role !== "assistant") continue;
    if (["error", "length", "aborted"].includes(message.stopReason ?? "")) return false;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const call = asRecord(block);
      if (call?.type === "toolCall" && (typeof call.toolCallId !== "string" || !answeredToolCalls.has(call.toolCallId))) return false;
    }
  }
  return true;
}

/**
 * 这一轮任务结束时模型给出的正式回复：组里最后一条带正文的助手消息。
 * 任务回合整轮折成一行事件条时，这条回复不能一起折进去——它常常就是用户要的结论，
 * 藏在「后台 bash」那一行后面得点开才看得到。折叠只收过程，回复留在折叠外面。
 */
export function taskTurnTrailingReplyIndex(
  messages: readonly TaskReturnMessage[],
  group: { start: number; end: number },
): number | undefined {
  const last = group.end - 1;
  if (last <= group.start) return undefined;
  const message = messages[last];
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  const hasText = message.content.some((block) => {
    const record = asRecord(block);
    return record?.type === "text" && typeof record.text === "string" && record.text.trim().length > 0;
  });
  return hasText ? last : undefined;
}
