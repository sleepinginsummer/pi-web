import type { QueuedMessages } from "./queued-messages";
import type { ThinkingLevel } from "./thinking-levels";
import type { ExtensionStatusItem, ExtensionWidgetItem } from "./types";
import type { SessionThroughput } from "./pi-types";

/** RPC AgentSession 暴露给客户端的完整运行状态。 */
export interface AgentRuntimeState {
  sessionId: string;
  sessionFile: string;
  isStreaming: boolean;
  isPromptRunning: boolean;
  isBashRunning: boolean;
  /** 正在执行的扩展命令（提交原文）。它们不启动模型回合，只能靠这个字段让界面说明状态。 */
  runningCommands?: string[];
  isCompacting: boolean;
  autoCompactionEnabled: boolean;
  autoRetryEnabled: boolean;
  model?: { id: string; provider: string };
  messageCount: number;
  pendingMessageCount: number;
  queuedMessages: QueuedMessages;
  /** Active time over the live wrapper's entries (the snapshot carries the same field). */
  totalActiveMs?: number;
  /** 活动分支上最近一次压缩之后的生成量；与展示分页无关，运行中也能跟着更新。 */
  throughput?: SessionThroughput;
  contextUsage: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt: string;
  thinkingLevel: ThinkingLevel;
  fastEnabled: boolean;
  fastAvailable: boolean;
  shadowMindEnabled: boolean;
  shadowMindAvailable: boolean;
  /** runtime 已就绪但扩展 session_start 仍在进行；发送会等待它结束。 */
  extensionsInitializing?: boolean;
  extensionsError?: string | null;
  extensionStatuses: ExtensionStatusItem[];
  extensionWidgets: ExtensionWidgetItem[];
}

/**
 * 会话运行快照的统一契约：alive 仅表示 RPC wrapper 存活，busy 才表示会话正在执行。
 * UI 不得使用 alive 推断发送/停止状态。
 */
export interface AgentRuntimeSnapshot {
  alive: boolean;
  busy: boolean;
  state?: AgentRuntimeState;
}

export interface AgentSubmitAcknowledgement {
  accepted: true;
  mode: "prompt" | "steer" | "followUp";
  /** The prompt is parked behind a compaction: a queue row until the flush sends it. */
  queued?: boolean;
}
