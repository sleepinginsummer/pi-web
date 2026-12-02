import type { ToolTimingInfo } from "./tool-timing";
// Types mirrored from pi-mono coding-agent session-manager

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface TextContent {
  type: "text";
  text: string;
  /** 历史大文本仅返回预览，完整内容由用户展开时读取。 */
  deferredUrl?: string;
  originalBytes?: number;
}

export interface ImageContent {
  type: "image";
  source: {
    type: "base64" | "url";
    media_type?: string;
    data?: string;
    url?: string;
  };
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  /** Historical content is a short preview; full reasoning is loaded on demand. */
  deferred?: boolean;
}

export interface ToolCallContent {
  type: "toolCall";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** 工具卡首次出现的服务端时间。 */
  startedAt?: number;
  /** Client-only buffer for streamed tool input. Never persisted to session files. */
  rawInput?: string;
  /** 历史大参数仅返回预览，展开工具调用时读取完整 JSON。 */
  deferredUrl?: string;
  originalBytes?: number;
}

export type AssistantContentBlock = TextContent | ImageContent | ThinkingContent | ToolCallContent;

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp?: number;
  /**
   * 不是用户亲手打的字，而是 pi-web 从会话文件合成出来的展示消息。
   * 目前只有分支摘要（`branch_summary`）：它渲染成一条用户消息，但大纲只列真正的提问。
   */
  synthetic?: "branch_summary";
}

export interface AgentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentBlock[];
  model: string;
  provider: string;
  stopReason?: string;
  errorMessage?: string;
  /** When the request started. */
  timestamp?: number;
  /** From `timestamp` until the response ended, measured by pi (pi 1.1); absent for older messages. */
  durationMs?: number;
  usage?: AgentUsage;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName?: string;
  content: (TextContent | ImageContent)[];
  isError?: boolean;
  details?: unknown;
  timestamp?: number;
  /** How long the tool ran, measured by pi with a monotonic clock (pi 1.1); absent for older results. */
  durationMs?: number;
  toolTiming?: ToolTimingInfo;
  /** 仅浏览器中的实时输出，不能当作已完成结果。 */
  isPartial?: boolean;
  usage?: AgentUsage;
}

export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  timestamp?: number;
}

export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
  deferredOutputUrl?: string;
  originalOutputBytes?: number;
  /** Why a truncated output could not be saved to a temp file (pi 1.6.1). */
  fullOutputError?: string;
  excludeFromContext?: boolean;
  timestamp?: number;
  toolTiming?: ToolTimingInfo;
  /** 页面内尚未完成的手动命令；历史消息一律不带此标记。 */
  isPartial?: boolean;
}

export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | CustomMessage | BashExecutionMessage;

/**
 * Prompt and tool loadout carried by the session transcript (Pi >= 0.86). The
 * leading one holds the base prompt; later ones patch `sections` by name and
 * list tool changes. Never a chat message: the UI hides it everywhere.
 */
export interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: unknown[];
  toolsRemoved?: Array<{ name: string }>;
  timestamp?: number;
}

/** Any message a `message` entry can store, including transcript system messages. */
export type SessionMessage = AgentMessage | SystemMessage;

export type ExtensionUiRequest =
  | {
      type: "extension_ui_request";
      id: string;
      method: "select";
      title: string;
      options: string[];
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "confirm";
      title: string;
      message: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "notify";
      message: string;
      notifyType?: "info" | "warning" | "error";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setStatus";
      statusKey: string;
      statusText?: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setWidget";
      widgetKey: string;
      widgetLines?: string[];
      widgetPlacement?: "aboveEditor" | "belowEditor";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setTitle";
      title: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "set_editor_text";
      text: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "custom";
      lines: string[];
      closed?: boolean;
    };

export type ExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

export type BlockingExtensionUiRequest = Extract<
  ExtensionUiRequest,
  { method: "select" | "confirm" | "input" | "editor" | "custom" }
>;

export interface ExtensionStatusItem {
  key: string;
  text: string;
}

export interface ExtensionWidgetItem {
  key: string;
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: SessionMessage;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: "model_change";
  provider: string;
  modelId: string;
}

/** Model usage outside the conversation, such as prompt-cache warming (`kind: "cache_warm"`). */
export interface UsageEntry extends SessionEntryBase {
  type: "usage";
  kind: string;
  provider: string;
  model: string;
  usage: AgentUsage;
  note?: string;
}

export interface CompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: unknown;
  fromHook?: boolean;
  usage?: AgentUsage;
}

export interface BranchSummaryEntry extends SessionEntryBase {
  type: "branch_summary";
  fromId: string;
  summary: string;
  details?: unknown;
  fromHook?: boolean;
  usage?: AgentUsage;
}

export interface CustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

export interface CustomMessageEntry extends SessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  details?: unknown;
  display: boolean;
}

export interface LabelEntry extends SessionEntryBase {
  type: "label";
  targetId: string;
  label: string | undefined;
}

export interface SessionInfoEntry extends SessionEntryBase {
  type: "session_info";
  name?: string;
}

/**
 * Append-only edit of an earlier entry's model context. Raw history, usage
 * and the UI are unaffected: `replacement: null` omits the target from future
 * provider requests, a value replaces only its content.
 */
export interface ContextEditEntry extends SessionEntryBase {
  type: "context_edit";
  targetId: string;
  replacement: { content: unknown } | null;
}

export type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | UsageEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | ContextEditEntry
  | LabelEntry
  | SessionInfoEntry;

export type FileEntry = SessionHeader | SessionEntry;

export interface BranchPreview {
  role?: "user" | "assistant";
  text: string;
}

export type SubagentSessionStatus =
  | "starting"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "interrupted";

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
}

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  /** 团队重建会话在提交凭据落盘后才贡献文件访问根。 */
  requiresTeamRebuildCommit?: boolean;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  /** True while the sidebar has only header/stat metadata for this session. */
  detailsPending?: boolean;
  parentSessionId?: string; // source session for a fork, or parent session for a subagent or side chat
  /** How this session relates to another session. Forks remain top-level in the
   *  UI; subagent and side relations form a visible parent/child tree. */
  relation?:
    | { kind: "fork"; originSessionId?: string }
    | {
        kind: "subagent";
        parentSessionId: string;
        profile: string;
        description: string;
        status: SubagentSessionStatus;
      }
    | { kind: "side"; parentSessionId: string };
  /** Main repo root shared by all worktrees of this cwd (cwd itself for non-git dirs).
   *  Always set by the server; optional because the client builds transient
   *  SessionInfo objects before the first refresh. Fall back to cwd. */
  projectRoot?: string;
  projectKey?: string;
  /** 上游会话投影使用的当前分支字段。 */
  branch?: string;
  /** cwd 当前检出的 Git 分支；detached HEAD 显示 detached@<short-sha>，非 Git 目录为空 */
  currentBranch?: string;
  /** cwd 是否为 linked worktree 的顶层目录 */
  isWorktree?: boolean;
  transient?: boolean;
  /** 会话最后使用的模型（来自 model_change 或助手回复）。 */
  model?: { provider: string; modelId: string };
}

/** /api/worktrees 返回的 worktree 数据。 */
export interface WorktreeInfo {
  path: string;
  branch: string | null;
  /** 当前本地分支跟踪的远程分支，例如 origin/main。 */
  upstreamBranch?: string;
  /** 仅用于界面展示的仓库 owner/分支，例如 sleepinginsummer/main。 */
  upstreamDisplayBranch?: string;
  isMain: boolean;
}

/** 当前活动项目的 worktree API 快照。 */
export interface WorktreeState {
  /** 发起本次加载的 cwd，用于拒绝跨目录复用旧快照。 */
  forCwd: string;
  projectRoot: string;
  isGit: boolean;
  isTopLevel: boolean;
  /** 服务端按 Git 元数据解析出的当前 checkout 路径。 */
  currentWorktreePath: string | null;
  worktrees: WorktreeInfo[];
}

export interface SessionContext {
  messages: AgentMessage[];
  entryIds: string[]; // parallel to messages — the session entry id for each message
  /** 当前分支尾页的原始条目 ID，包括聊天投影省略的元数据。 */
  branchTailEntryIds?: string[];
  oldestEntryId: string | null;
  hasMore: boolean;
  /** Turns on the branch before `oldestEntryId`, not loaded (the minimap numbers from it). */
  turnsBefore: number;
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

export type DevServerStatus = "starting" | "running" | "stopping" | "stopped" | "exited" | "failed";

export interface DevServerSnapshot {
  id: string;
  name: string;
  /** Project directory whose launch file declares the server. */
  projectCwd: string;
  /** Directory the process runs in. */
  cwd: string;
  status: DevServerStatus;
  /** False for an entry that only attaches to a server started elsewhere. */
  managed: boolean;
  command?: string;
  pid?: number;
  port?: number;
  url?: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
}

export interface DevServerLogLine {
  stream: "stdout" | "stderr" | "system";
  text: string;
  time: number;
}

export interface DevServerConfigSummary {
  name: string;
  source: string;
  managed: boolean;
  port?: number;
  url?: string;
}

export interface DevServerListResponse {
  enabled: boolean;
  servers: DevServerSnapshot[];
  configs: DevServerConfigSummary[];
  errors: string[];
}

export type ScheduledTaskSchedule =
  | { kind: "once"; at: number }
  | { kind: "cron"; expression: string };

/** A scheduled task (lib/scheduled-tasks.ts): wakes `sessionId` with `prompt` when due. */
export interface ScheduledTask {
  id: string;
  sessionId: string;
  cwd: string;
  /** Session title or first message when the task was created, for the list. */
  sessionLabel?: string;
  name: string;
  prompt: string;
  schedule: ScheduledTaskSchedule;
  enabled: boolean;
  /** How a busy session receives the task. Missing means followUp; cron tasks are always followUp. */
  delivery?: "followUp" | "steer";
  /** Epoch ms of the next fire; null once a one-shot task has fired. */
  nextRunAt: number | null;
  lastRunAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  runCount: number;
  createdAt: number;
  updatedAt: number;
}

export type BackgroundCommandStatus = "running" | "stopping" | "exited" | "failed" | "stopped" | "interrupted";
export type BackgroundCommandDelivery = "auto" | "followUp" | "steer";

/** A shell command pi-web runs for a session in the background (lib/background-commands.ts). */
export interface BackgroundCommandSnapshot {
  id: string;
  sessionId: string;
  cwd: string;
  command: string;
  label?: string;
  status: BackgroundCommandStatus;
  exitCode?: number | null;
  error?: string;
  startedAt: number;
  endedAt?: number;
  /** Who stopped it, when it was stopped. */
  stoppedBy?: "agent" | "user";
  delivery: BackgroundCommandDelivery;
  checkInSeconds?: number;
  checkIns: number;
  /** When the session was last woken for this command, and how that went. */
  notifiedAt?: number;
  notifyError?: string;
}

export interface BackgroundCommandListResponse {
  enabled: boolean;
  commands: BackgroundCommandSnapshot[];
}

export interface ScheduledTaskListResponse {
  enabled: boolean;
  tasks: ScheduledTask[];
}
