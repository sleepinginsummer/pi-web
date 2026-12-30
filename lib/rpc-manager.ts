import type { RequestDiagnostics } from "./request-diagnostics";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createAgentSessionFromServices, createAgentSessionServices, getAgentDir, initTheme, SessionManager, SettingsManager, Theme, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { createHash, randomUUID } from "crypto";
import { existsSync, statSync } from "fs";
import { dirname } from "node:path";
import { writeUnflushedSession } from "./session-file-write";
import { sessionNotFoundError } from "./errors";
import type { AgentRuntimeSnapshot, AgentRuntimeState } from "./agent-state";
import { isDeepStrictEqual } from "util";
import { validateAgentImages } from "./image-attachments";
import { readAgentMessageQueue, readQueuedCustomMessages, recallAgentMessageQueue, type QueuedCustomMessage } from "./agent-message-queue";
import { WAKE_MESSAGE_TYPES } from "./wake-message-types";
import type { QueuedMessage, QueuedMessages } from "./queued-messages";
import { forgetPendingMessages, PendingMessageStore } from "./pending-message-store";
import { expandMultiSkillCommand } from "./multi-skill-command";
import { invalidateModelsCache, updateCachedDefaultModel } from "./models-cache";
import { PendingPromptTracker } from "./pending-prompt-tracker";
import { EXTENSION_REPORTED_CODE } from "./agent-client";
import { cwdMissingError } from "./missing-cwd";
import { resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import { cacheSessionPath, catalogFirstMessage, getLatestModelChange, invalidateSessionListCache, invalidateSessionPathCache, resolveSessionPath } from "./session-reader";
import { SessionDiskInspector, type SessionDiskFreshness, type SessionSelfAuthoredRewrite } from "./session-disk-freshness";
import { isolateSessionEntryPersistence } from "./session-message-persistence";
import { sessionToolTimings } from "./session-tool-timing";
import { installSessionCompactionWriteGuard, withSessionReloadWriteGuard } from "./session-reload-write-guard";
import { canRunWithExternalSessionChange } from "./session-write-policy";
import { isShadowMindSource, restoreShadowSessionSettingSafely, ShadowSessionSetting } from "./shadow-session-setting";
import { parseShadowMindToggleCommand, SHADOW_MIND_SESSION_STATE } from "./shadow-session-protocol";
import { createClonedSession, createForkedSession, forkLeafFor } from "./session-fork";
import { forkPlanFor } from "./session-fork-truncate";
import { attachRuntimeEntryStorage, getRuntimeEntryStorage, openRuntimeSessionManager } from "./runtime-entry-storage";
import { markSessionRunSettled, markSessionRunStarted, noteSessionStopped } from "./restart-recovery";
import { generateTitleForSessionFile } from "./session-file-title";
import { recordSessionArtifactTargets } from "./session-artifact-targets";
import { extractWrittenPathsFromToolExecution } from "./session-artifacts";
import { findDeferredModel, findDeferredStartupModel, rememberProviderModels } from "./deferred-provider-models";
import { isThinkingLevel } from "./thinking-levels";
import { readThinkingLevelRecommendation } from "./thinking-level-preferences";
import { isBlockingExtensionUiRequest } from "./extension-ui-queue";
import { createDevServerExtension } from "./dev-server-extension";
import { isDevServersEnabled } from "./dev-server-settings";
import { createBackgroundCommandExtension } from "./background-command-extension";
import { isBackgroundCommandsEnabled } from "./background-command-settings";
import { createScheduledTaskExtension } from "./scheduled-task-extension";
import { isScheduledTasksEnabled } from "./scheduled-task-settings";
import { createTeamExtension } from "./team-extension";
import { TEAM_MEMBER_ENTRY_TYPE } from "./team-types";
import {
  createProjectCommandBashExtension,
  createProjectCommandBashOperations,
  createProjectCommandPowerShellExtension,
  createProjectCommandShellExtensions,
  preferUserProjectCommandExtensions,
  preferUserBashExtension,
  preferUserPowerShellExtension,
} from "./project-command-env";
import { llamaCppExtension } from "./pi-sdk-internals";
import { openSessionManager } from "./session-reader";
import { expandSessionReferences, resolveSessionReferenceForSend } from "./session-reference";
import { computeLiveSessionTotalActiveMs } from "./session-timing";
import { sinceCompactionThroughputFromEntries } from "./session-throughput";
import { realPathOrResolved } from "./paths";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { persistExplicitStartupPreferences } from "./startup-preferences";
import { resolveStartupThinkingRecommendation } from "./startup-thinking-recommendation";
import { withModelAuthWriteGuard } from "./model-auth-write-guard";
import { isModelRuntimeReloadConflict } from "./model-runtime-reload-conflict";
import { hasActiveSessionLivenessProvider } from "./session-liveness";
import { registerLiveSessionInfoWriter } from "./session-info-writer";
import { compactNotificationText, getAssistantNotificationPreview, NOTIFICATION_TITLE_CHARS } from "./notification-text";
import { normalizeAssistantMessage } from "./normalize";
import type { AgentMessage } from "./types";
import { forgetSessionCompletionSummary, recordSessionCompletionSummary } from "./session-completion-summaries";
import { sessionPathKey } from "./session-path";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ExtensionUiContextLike, NavigateTreeOptions, NewSessionOptions, SessionThroughput, ToolInfo } from "./pi-types";
import type {
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionWidgetItem,
  SessionEntry,
  SessionInfo,
  SessionMessageEntry,
  SubagentSessionStatus,
} from "./types";
import { extensionUiTheme } from "./extension-ui-theme";
import { createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS, type HeadlessCustomUiTui } from "./custom-ui-terminal";
import { clearAttentionSession, publishAttentionEvent } from "./attention-events";
import { FastSessionSetting, FAST_SESSION_STATE, type FastRuntimeSnapshot } from "./fast-session-setting";
import { readModelsConfigSnapshot } from "./models-config-commit";
import { createSubagentExtension, preferPiWebSubagentExtension } from "./subagent-extension";
import {
  listSubagentProfiles,
  hasSubagentResourceSnapshot,
  readSubagentParentSessionId,
  readSubagentRun,
  subagentMetadataData,
  readSubagentSessionResources,
  settleOrphanedSubagentStatus,
  configuredPackageRoots,
  subagentExtensionLoaderOptions,
  subagentToolOptions,
  SUBAGENT_CONTROL_TOOL_NAMES,
} from "./subagents";
import { invalidateModelRuntimeWithExtensions } from "./model-runtime";
import {
  hasSideMetadata,
  readSideRelation,
  sideToolNames,
} from "./side-session";
import { SIDE_SESSION_NAME, sideChatNameFrom } from "./session-family";
import type { SubagentActiveTool } from "./subagent-progress";
import { createSubagentController, getLiveSubagentStatus, hasUnsettledSubagentRun } from "./subagent-runtime";
import { isBuiltInSubagentsEnabled } from "./subagent-settings";
import { resolveShellTools } from "./powershell-settings";
import { CHAT_ONLY_RESOURCE_LOADER_OPTIONS, contextFilesSystemPrompt } from "./chat-only";
import { createExactSystemPromptExtension } from "./exact-system-prompt";
import { SubmitGuard, createSubmitGuardExtension } from "./submit-guard";
import { isSystemPromptAddonExtension, projectEffectiveSystemPromptAddon } from "./system-prompt-addon";
import { findMembershipBySession, listTeamMemberSessionIds } from "./teams";
import { createPiWebBuiltinExtensions, createSubagentCodemodeExtension, createSubagentMcpExtensions } from "./builtin-extensions";
import type { McpHost, McpMenuServerStatus } from "./mcp-host";
import { readMcpAdapterCounts, type SessionMcpCounts } from "./session-mcp";
import type { DebugMcpHost, DebugSessionLifecycle, DebugWrapperSnapshot } from "./debug-types";
import { mcpPromptPreparation, promptCommandName, type McpCommandCandidate } from "./mcp-command";
import { createReadOnlyMcpPolicyExtension, createSubagentMcpPolicyExtension } from "./mcp-read-only-policy";
import { ReadOnlyToolPolicy } from "./read-only-tools";
import { createSubagentSkillsBinding } from "./subagent-skills";
import { subagentPromptLoaderOptions } from "./subagent-prompt";
import { isNestedToolExecutionEvent, liveToolExecutionEvent, parallelToolCallIds } from "./agent-event-wire";
import { collectStartupIssues, extensionErrorMessage, limitStartupNotices, type StartupIssue } from "./startup-issues";
import { collectLiveAssistantNotices, readNoticeSettings, shownNotices, withSessionPrices } from "./transcript-notices-server";
import {
  appendClearedSessionToolSelection,
  appendSessionToolSelection,
  readSessionToolSelection,
  validateSessionToolSelection,
} from "./session-tool-selection";

// ============================================================================
// Types
// ============================================================================

type StartupModelTarget = { provider: string; id: string; thinkingLevel?: string };

/** An extension's dialog on a wrapper already disposed, which no page can answer. */
function closedSessionUiError(): Error {
  return new Error("The session has closed; no dialog can be shown");
}

/** Startup notices kept for later streams: the loader's (capped), the model, then session_start errors. */
const STARTUP_NOTICE_LIMIT = 20;
const FIRST_PROMPT_RECEIPT = "pi-web:first-prompt-receipt";

/** A running top-level tool call's start, when this process saw it, and its latest update. */
interface ActiveToolEvents {
  start: AgentEvent;
  startedAt: number;
  update?: AgentEvent;
}
export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

export type ShadowSettingCommandResult = {
  kind: "shadow-setting";
  enabled: boolean;
};

export function isShadowSettingCommandResult(value: unknown): value is ShadowSettingCommandResult {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { kind?: unknown; enabled?: unknown };
  return candidate.kind === "shadow-setting" && typeof candidate.enabled === "boolean";
}

type EventListener = (event: AgentEvent) => void;

/**
 * A prompt parked while a manual compaction runs. pi's SDK refuses prompts then
 * ("Cannot submit a prompt while compaction is in progress"), so the wrapper
 * holds the submission and flushes it FIFO at compaction end, as pi's TUI
 * `compactionQueuedMessages` does (interactive-mode.js).
 */
type ParkedPrompt = {
  message: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** The composer's steer / followUp; undefined: sent as a fresh prompt, parked as steer (the TUI's Enter). */
  streamingBehavior?: "steer" | "followUp";
  /** Settles the admission's `pendingPromptCount` (idempotent): on delivery, recall, Stop or a failed send. */
  settle: () => void;
  /** A flush is waiting for its admission; it stays a queue row (Recall, Stop) until then. */
  delivering?: boolean;
  /** 停放时判定的类型：扩展命令（true）还是普通消息。队列检查只读它，不再展开消息文本。 */
  command?: boolean;
  /** 这一行占用的 pendingPrompts 令牌；结算后置空，重新入队时不会再登记旧令牌。 */
  token?: symbol;
  /**
   * Stop 在 pi 接收之前拦下的那一行：只等「移回」。自动派发（回合结束、压缩结束）不再替用户
   * 发出去——用户按过 Stop，这一行回来是为了让他自己决定。
   */
  recallOnly?: boolean;
};

/** What Recall and Stop hand back to the composer: whole messages by queue, images included (lib/queued-messages.ts). */
type RecalledPrompts = QueuedMessages;

type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ExtensionWidgetComponent = {
  render: (width: number) => unknown;
  dispose?: () => void;
};

type ExtensionWidgetFactory = (tui: HeadlessCustomUiTui, theme: Theme) => unknown;

type ActiveExtensionWidget = {
  key: string;
  component: ExtensionWidgetComponent;
  placement: "aboveEditor" | "belowEditor";
  generation: number;
  clearEmitted: boolean;
  rendered: boolean;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

const MAX_TIMER_MS = 2 ** 31 - 1;

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: (options?: NewSessionOptions) => Promise<{ cancelled: boolean }>;
  fork: () => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: NavigateTreeOptions) => Promise<{ cancelled: boolean }>;
  switchSession: () => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

type ExtensionBindingOptions = {
  forceEmptySystemPrompt?: boolean;
};

type StartupModelPreferences = {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  modelRevision: number;
  thinkingRevision: number;
};

// `debugSnapshot` is optional: a host built before a hot reload lacks it.
type WrapperMcpHost = Pick<McpHost, "prepareForPrompt" | "dispose"> & Partial<Pick<McpHost, "debugSnapshot" | "serverStates" | "menuServerStates" | "adapterServerCounts">>;

type AgentSessionWrapperOptions = {
  startNewSession?: (id: string, file: string, options: RpcSessionStartOptions) => Promise<AgentSessionWrapper>;
  persistedSessionFile?: boolean;
  exactSystemPrompt?: () => string;
  chatOnly?: boolean;
  suppressCompletionNotifications?: boolean;
  /** A subagent's wrapper: a run ended and nothing is left to do. */
  onDirectTurnSettled?: (aborted: boolean) => void;
  /** Connects the session's MCP servers before a prompt starts a run, and lets go of them when it closes (lib/mcp-host.ts). */
  mcpHost?: WrapperMcpHost;
  /** Chat only: the extension-provided model the session wanted, named when a prompt finds no model. */
  chatOnlyExtensionModel?: { provider: string; id: string };
  sideChat?: boolean;
  /** 子代理会话：重启恢复不为它登记标记（父会话的回合才是恢复入口）。 */
  subagentSession?: boolean;
  /** Stop 与「已派发、pi 还没接收」的提交之间的仲裁（lib/submit-guard.ts），随会话的内联扩展一起装上。 */
  submitGuard?: SubmitGuard;
  /**
   * The notices of what went wrong as the session started (lib/startup-issues.ts), told to every
   * stream it opens. Left out (a subagent, a side chat), the wrapper keeps none: its parent's page said them.
   */
  startupIssues?: readonly StartupIssue[];
};

const RUNNING_STATE_EVENT_TYPES = new Set([
  "agent_start",
  "agent_end",
  "agent_settled",
  "auto_compaction_start",
  "auto_compaction_end",
  "compaction_start",
  "compaction_end",
]);
/**
 * Chat only loads no extensions, so a provider one registers is missing from its runtime (#804).
 * Said instead of "Model not found", or pi's "No API key found" for a session left without a model.
 */
function chatOnlyExtensionModelError(provider: string, modelId: string): Error {
  return new Error(
    `${provider}/${modelId} is provided by an extension, and Chat only loads no extensions. Choose another model or tool preset.`,
  );
}

export const MCP_WAIT_STOPPED_MESSAGE = "Stopped while MCP servers were connecting; the message was not sent.";

/** A running `!` command's output tail sent to the page (UTF-16 units), and how often (createBashOutputSnapshots). */
const BASH_OUTPUT_TAIL_CHARS = 16 * 1024;
const BASH_OUTPUT_INTERVAL_MS = 150;

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "auto_compaction_end",
  "compaction_end",
]);

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/** 解析会话空闲超时；0 表示禁用，非法值回退到 10 分钟。 */
export function resolveSessionIdleTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

/** Resolved once: the debug panel reads it rather than resolving the variable again, which warns. */
export const SESSION_IDLE_TIMEOUT_MS = resolveSessionIdleTimeoutMs();

const LARGE_SESSION_BYTES = 32 * 1024 * 1024;
const LARGE_SESSION_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
const MEDIUM_SESSION_BYTES = 8 * 1024 * 1024;
const MEDIUM_SESSION_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 大会话的 SDK SessionManager 会在堆里驻留原文件 6~7 倍的对象内存；
 * 按磁盘体积缩短空闲超时，避免几百 MB~1GB 内存白白占满 10 分钟。
 */
export function resolveEffectiveIdleTimeoutMs(baseTimeoutMs: number, sessionFileBytes: number): number {
  if (baseTimeoutMs <= 0) return 0;
  if (sessionFileBytes >= LARGE_SESSION_BYTES) return Math.min(baseTimeoutMs, LARGE_SESSION_IDLE_TIMEOUT_MS);
  if (sessionFileBytes >= MEDIUM_SESSION_BYTES) return Math.min(baseTimeoutMs, MEDIUM_SESSION_IDLE_TIMEOUT_MS);
  return baseTimeoutMs;
}

/** 同时保留在内存里的空闲 AgentSession 上限（运行中/有子代理/有活跃租约的会话不计入，也绝不回收）。 */
export const MAX_IDLE_SESSIONS = 6;
/** 文件字节仅作 SDK 常驻历史的容量代理；运行中、有租约等受保护会话可以超过预算。 */
export const MAX_RETAINED_SESSION_BYTES = 256 * 1024 * 1024;

const DEFAULT_EXTENSION_BINDING_WAIT_TIMEOUT_MS = 20_000;

/**
 * 解析初始化请求的等待上限。审批慢不能无限拖住 finalize/prompt，
 * 超时只放弃这一次等待，绑定仍在后台继续；0 表示不限时（旧行为）。
 */
export function resolveExtensionBindingWaitTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_EXTENSION_BINDING_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_EXTENSION_BINDING_TIMEOUT_MS "${rawValue}", falling back to 20 seconds`);
  }
  return DEFAULT_EXTENSION_BINDING_WAIT_TIMEOUT_MS;
}

const EXTENSION_BINDING_WAIT_TIMEOUT_MS = resolveExtensionBindingWaitTimeoutMs();

const DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS = 5_000;

/**
 * Resolves the PI_WEB_SHUTDOWN_DEADLINE_MS environment variable into the time
 * extensions get to handle `session_shutdown` before the wrapper disposes the
 * SDK session anyway. An unset/blank value returns the 5-second default, and
 * positive values up to Node's timer limit (2147483647 ms) are used as-is.
 * `0`, invalid and out-of-range values fall back to the default with a console
 * warning: shutdown always has a deadline.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionShutdownDeadlineMs(
  rawValue: string | undefined = process.env.PI_WEB_SHUTDOWN_DEADLINE_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_SHUTDOWN_DEADLINE_MS "${rawValue}", falling back to 5 seconds`);
  }
  return DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS;
}

const SESSION_SHUTDOWN_DEADLINE_MS = resolveSessionShutdownDeadlineMs();

/** Bounds `set_model`'s offline provider refresh, as pi's model selector bounds its own. */
const MODEL_REFRESH_TIMEOUT_MS = 15_000;

export interface RpcSessionStartOptions {
  /** 仅在恢复子代理时共享父会话已注册的模型，加载器和扩展实例仍各自独立。 */
  parentModelRuntime?: ModelRuntime;
  toolNames?: string[];
  initialModel?: { provider: string; modelId: string };
  /** An extension handoff inherits a model without changing the user's global default. */
  initialModelExplicit?: boolean;
  allowInitialModelFallback?: boolean;
  thinkingLevel?: ThinkingLevel;
  /**
   * `thinkingLevel` 是不是用户显式选的。自动推荐（历史众数）也用于这个会话，但不能当成
   * 新的全局默认档位写回 settings.json——那会影响之后创建的所有会话。
   */
  thinkingLevelExplicit?: boolean;
  thinkingLevelModel?: { provider: string; modelId: string };
  fastEnabled?: boolean;
}

interface RpcStartupTimings {
  services?: number;
  servicesConfigBefore?: number;
  servicesSdk?: number;
  servicesConfigAfter?: number;
  modelScope?: number;
  sessionCreate?: number;
  preferences?: number;
}

function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 10) / 10;
}

const CODING_TOOL_NAMES = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
// The SDK's DEFAULT_THINKING_LEVEL (dist/core/defaults.js), which it does not export.
const SDK_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

const CUSTOM_UI_KEYBINDINGS = new TuiKeybindingsManager(TUI_KEYBINDINGS);

// Tools that belong to the session, not to a branch of it: the ones that reach other tools,
// and pi-web's subagent tools, which the built-in subagent setting switches on for the whole
// session. Navigation keeps them although the target branch was recorded without them.
const SESSION_TOOL_NAMES = new Set<string>(["codemode", "tool_search", ...SUBAGENT_CONTROL_TOOL_NAMES]);

/**
 * The active tools for a coding tool selection. The selection replaces only the coding
 * tools: every other tool named in `carry` that is still registered and not withdrawn stays
 * active, so a tool an extension, `tool_search`, or `defaultTools` activated survives, and a
 * tool one switched off stays off. Nothing else is added: pi itself activates the extension
 * tools it registers (all of them when it builds or reloads a session, then each new one), so
 * `carry` already holds them. An empty selection is Chat only.
 *
 * Order follows `carry`, the order the `pi` CLI declares for the same set: regrouping the
 * coding tools ahead rewrites the prompt's `<tools>` section and drops the provider's prompt
 * cache on every harness switch (#1405). Newly selected coding tools go at the end.
 */
export function resolveActiveToolNames(
  session: AgentSessionLike,
  requested: readonly string[],
  carry: readonly string[],
): string[] {
  if (requested.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const registered = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  const selectedToolNames = resolveShellTools(
    requested.filter((name) => codingToolNames.has(name)),
    session.settingsManager.getDefaultTools(),
  );
  const carriedToolNames = carry.filter((name) => {
    if (codingToolNames.has(name)) return selectedToolNames.includes(name);
    const tool = registered.get(name);
    return tool !== undefined && tool.exposure !== "hidden";
  });

  return [...new Set([...carriedToolNames, ...selectedToolNames])];
}


// ----------------------------------------------------------------------------
// 未完成工具调用检测（工具中断自动恢复）
// ----------------------------------------------------------------------------

type AgentEndMessageLike = {
  role?: string;
  stopReason?: string;
  content?: Array<{ type?: string; id?: string; name?: string }>;
  toolCallId?: string;
};

/** 每个用户 prompt 周期内自动恢复未完成工具调用的最大次数。 */
const MAX_AUTO_CONTINUE_TURNS = 3;

/**
 * 从 agent_end 携带的完整消息中检查最后一轮 assistant：如果发出了工具调用
 * （toolCall）但没有对应结果（toolResult），说明工具执行被中断，返回第一个
 * 未闭合的调用及其所属消息的 stopReason；全部闭合或没有工具调用时返回 null。
 * 注意这里读的是 SDK 原始消息格式（toolCall 的 id 字段，非 web 层 toolCallId）。
 */
function findUnfinishedToolCall(messages: unknown[]): { toolCallId: string; toolName: string; stopReason?: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as AgentEndMessageLike;
    if (msg?.role !== "assistant") continue;
    const toolCalls = (msg.content ?? []).filter((block) => block.type === "toolCall");
    if (toolCalls.length === 0) return null;
    const resultIds = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const result = messages[j] as AgentEndMessageLike;
      if (result?.role === "toolResult" && result.toolCallId) resultIds.add(result.toolCallId);
    }
    for (const call of toolCalls) {
      if (call.id && !resultIds.has(call.id)) {
        return { toolCallId: call.id, toolName: call.name ?? "tool", stopReason: msg.stopReason };
      }
    }
    return null;
  }
  return null;
}

/** pi's "Cannot submit a prompt while compaction is in progress" rejection. */
function isCompactionInProgressError(error: unknown): boolean {
  return error instanceof Error && /compaction is in progress/i.test(error.message);
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

/**
 * Stop 落在一条提交「已到达、pi 还没接收」之间：这条消息没有发出。
 *
 * 路由据此回「未接收」（`prompt_rejected` + `accepted: false`），输入框保留草稿；wrapper 内部重新
 * 入队时按 `recallOnly` 处理——它只等「移回」，不会再被自动派发出去。
 */
export class StoppedBeforeDispatchError extends Error {
  readonly code = "stopped_before_dispatch";

  constructor(message = "会话已停止，这条消息没有发出") {
    super(message);
    this.name = "StoppedBeforeDispatchError";
  }
}

export class SessionFileConflictError extends Error {
  constructor() {
    super("会话文件已被外部修改，请刷新后重试");
    this.name = "SessionFileConflictError";
  }
}
export class AgentSessionWrapper {
  private readonly diskInspector: SessionDiskInspector;
  // A Set, not an array: an SSE stream unsubscribes from inside emit() when it
  // closes on session_shutdown, and splicing an array mid-iteration made the
  // next stream miss that same event.
  private listeners = new Set<EventListener>();
  private lastBroadcastQueue?: QueuedMessages;
  private activeToolEvents = new Map<string, ActiveToolEvents>();
  private completedToolEvents = new Map<string, AgentEvent>();
  private pendingParallelToolCalls = new Set<string>();
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  // SSE 重连时必须先恢复 ask 的完整问题定义，否则逐题 select 会被前端误判为普通单题弹窗。
  private activeAskToolStarts = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private readonly pendingPrompts = new PendingPromptTracker();
  private activeExtensionWidgets = new Map<string, ActiveExtensionWidget>();
  private extensionWidgetGenerations = new Map<string, number>();
  private extensionWidgetsResetting = false;
  private promptRunning = false;
  private firstPromptEntry: ParkedPrompt | null = null;
  // Prompts waiting for the running compaction to finish, and an extension command sent as a
  // follow-up while a run streams (ParkedPrompt above).
  private parkedDuringCompaction: ParkedPrompt[] = [];
  // The pendingPrompts tokens those parked entries hold. A re-parked row whose delivery already
  // settled holds none, and must not offset a submission that is genuinely still running
  // (see releaseForcedShutdownOnceStopped).
  private readonly parkedPromptTokens = new Set<symbol>();
  private pendingMessageStore?: PendingMessageStore;
  // 暂存消息出队后可能还要等扩展、MCP 或异步 input。SDK 接手后由 PendingMessageStore
  // 继续保留待发正文，直到历史确认落盘，或由用户主动取回。
  private readonly handingOff = new Set<ParkedPrompt>();
  private pendingRecallNotice?: AgentEvent;
  // The extension commands pi is running right now, by their submitted text: they start no run, so
  // nothing else tells the composer what occupies the session (see get_state / abort).
  private runningCommands: string[] = [];
  /** `agent_start` 已发、`agent_settled` 尚未到达：SDK 可能正在等异步结算钩子，此时 `prompt()` 只登记延迟执行并立刻返回。 */
  private awaitingAgentSettled = false;
  private sessionReplacement: "fork" | "clone" | null = null;
  private readonly startNewSession?: AgentSessionWrapperOptions["startNewSession"];
  private openingSession = false;
  private replacedBy?: { id: string; file: string };
  private activeMutations = 0;
  private navigatingTree = false;
  // Whether the last run ended because it was stopped (pi 1.1's `agent_settled.aborted`), not finished.
  private lastRunAborted = false;
  // 用户按下 Stop 之后、这一轮结算之前：这期间迟到的 agent_start 不登记重启恢复标记。
  private stopRequested = false;
  private readonly manualCompactionWork = new Set<Promise<void>>();
  private readonly compactWithoutContinuation: AgentSessionLike["compact"] | undefined;
  private promptAdmissionTail: Promise<void> = Promise.resolve();
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private startupModelSwitch: Promise<void> | null = null;
  private startupModelPreferences: StartupModelPreferences | null = null;
  private startupModelSwitchError: unknown = null;
  private modelPreferenceQueue: Promise<void> = Promise.resolve();
  private modelChoiceRevision = 0;
  private thinkingChoiceRevision = 0;
  private manualThinkingLevel: string | null = null;
  private extensionBindingError: unknown = null;
  private forceEmptySystemPrompt = false;
  private readonly onDirectTurnSettled?: (aborted: boolean) => void;
  // agent_start 之后尚未上报的子代理回合（onDirectTurnSettled 每轮只报一次）。
  private agentRunNeedsCompletion = false;
  private preparingPrompts = 0;
  private readonly suppressCompletionNotifications: boolean;
  private readonly mcpHost?: WrapperMcpHost;
  private readonly chatOnlyExtensionModel?: { provider: string; id: string };
  private readonly sideChat: boolean;
  // 子代理会话由父会话的回合驱动：重启恢复只唤父会话，否则会在丢掉父上下文的情况下单独续跑子代理。
  readonly subagentSession: boolean;
  private mcpHostDisposed = false;
  // The MCP wait of the prompt being admitted; Stop ends it.
  private mcpPromptWait: { controller: AbortController; done: Promise<void> } | null = null;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimeoutMs: number = SESSION_IDLE_TIMEOUT_MS;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private extensionUiAbortController = new AbortController();
  // abort 期间扩展可能在取消当前问题后继续请求下一题，必须拒绝新 UI 才能真正收口。
  private aborting = false;
  /**
   * 每次真正停下一轮就加一。Stop 可能落在一条提交「已派发、pi 还没接收」之间（pi 的异步
   * `input` 钩子期间），那条提交恢复时会话已空闲，pi 会为它另起一轮；派发前后对比这个值，
   * 就能认出这种「被 Stop 复活」的提交并立刻停掉它。
   */
  private stopEpoch = 0;
  private readonly submitGuard: SubmitGuard | undefined;
  private _alive = true;
  // 工具中断自动恢复状态：最近一次 agent_end 的消息（供 agent_settled 检测）、
  private lastAgentEndMessages: unknown[] | null = null;
  private lastAgentEndWillRetry = false;
  private autoContinueCount = 0;
  private lastAutoContinuedToolCallId: string | null = null;
  // 会话级自动标题只触发一次（成功或跳过都算），避免每条消息都重复检查。
  private autoTitleTriggered = false;
  private readonly shadowSessionSetting: ShadowSessionSetting;
  private readonly fastSessionSetting: FastSessionSetting;
  private fastRuntimeSnapshot: FastRuntimeSnapshot;
  private fastRuntimeGeneration = 0;
  private runtimeReloadsInProgress = 0;
  private runtimeReloadQueue: Promise<void> = Promise.resolve();
  private readonly exactSystemPrompt?: () => string;
  private readonly chatOnly: boolean;
  private readonly readOnlyTools?: ReadOnlyToolPolicy;
  private sessionShutdownEmitted = false;
  private extensionShutdownRequested = false;
  private extensionShutdownComplete = false;
  private forceShutdownOnIdle = false;
  /** Stop's forced shutdown waits out a `!` command too (`abort_bash`); a run's Stop, only the run. */
  private forceShutdownCoversShell = false;
  // What went wrong as the session started, told to each stream under the same ids (the page
  // shows each once); null on a subagent's or side chat's wrapper.
  private readonly startupNotices: AgentEvent[] | null;
  // 从 user_bash 钩子到结果写入完成。SDK 的 isBashRunning 和 abortBash 都只覆盖实际执行阶段。
  private userBashPending: { done: Promise<void>; cancelled: boolean } | null = null;
  // The armed idle timer is the forced cleanup Stop scheduled.
  private forcedIdleTimerArmed = false;
  private resolveDisposed: () => void = () => {};
  private readonly disposed = new Promise<void>((resolve) => { this.resolveDisposed = resolve; });
  // Set when shutdown() starts. The SDK session stays usable until destroy(),
  // but lookups must treat the wrapper as gone from this point on.
  private closing = false;
  // Bookkeeping for the debug panel (getDebugSnapshot()): times and type names only, written
  // beside the code they describe and read nowhere else.
  private readonly createdAt = Date.now();
  private startedAt: number | null = null;
  private closingAt: number | null = null;
  // When the armed idle timer fires; idleTimer itself is never set back to null.
  private idleDeadlineAt: number | null = null;
  private idleLastResetAt: number | null = null;
  private lastEventType: string | null = null;
  private lastEventAt: number | null = null;
  private lastCommandType: string | null = null;
  private lastCommandAt: number | null = null;

  constructor(
    public readonly inner: AgentSessionLike,
    fastModels: ReadonlySet<string> = new Set(),
    generation = "initial",
    options: AgentSessionWrapperOptions = {},
  ) {
    // 已有会话即使在服务加载期间被删，也必须视为磁盘变更。
    this.diskInspector = new SessionDiskInspector(inner.sessionManager, options.persistedSessionFile === true
      || Boolean(inner.sessionFile && existsSync(inner.sessionFile)));
    const modelRuntime = inner.modelRuntime;
    this.fastRuntimeSnapshot = {
      generation: `0:${generation}`,
      catalogModel: (provider, modelId) => modelRuntime.getModel(provider, modelId),
      fastModels,
    };
    this.exactSystemPrompt = options.exactSystemPrompt;
    this.submitGuard = options.submitGuard;
    this.chatOnly = options.chatOnly ?? false;
    this.onDirectTurnSettled = options.onDirectTurnSettled;
    this.suppressCompletionNotifications = options.suppressCompletionNotifications ?? false;
    this.mcpHost = options.mcpHost;
    this.chatOnlyExtensionModel = options.chatOnlyExtensionModel;
    this.sideChat = options.sideChat === true;
    this.subagentSession = options.subagentSession === true;
    if (!this.sideChat && !this.subagentSession) this.startNewSession = options.startNewSession;
    this.startupNotices = options.startupIssues ? [] : null;
    for (const issue of options.startupIssues ?? []) this.notifyIssue(issue);
    const sessionEntries = () => (
      typeof this.inner.sessionManager?.getEntries === "function"
        ? this.inner.sessionManager.getEntries()
        : []
    );
    this.shadowSessionSetting = new ShadowSessionSetting({
      entries: sessionEntries,
      appendState: (enabled) => {
        const entryId = this.inner.sessionManager.appendCustomEntry(SHADOW_MIND_SESSION_STATE, { enabled });
        const entry = this.inner.sessionManager.getEntry(entryId);
        if (entry) this.emit({ type: "entry_appended", entry });
      },
      commands: () => this.inner.extensionRunner.getRegisteredCommands(),
      createCommandContext: () => {
        const context = this.inner.extensionRunner.createCommandContext?.();
        if (!context) throw new Error("当前 Pi SDK 不支持扩展命令上下文");
        return context;
      },
      onApplied: (enabled) => this.syncShadowMindTools(enabled),
    });
    this.fastSessionSetting = new FastSessionSetting({
      entries: sessionEntries,
      currentModel: () => this.inner.model,
      runtimeSnapshot: () => this.fastRuntimeSnapshot,
      isReloading: () => this.runtimeReloadsInProgress > 0,
      captureRuntime: () => {
        const state = this.inner.agent.state;
        if (!state) throw new Error("无法捕获会话模型状态");
        const model = this.inner.model;
        const thinkingLevel = state.thinkingLevel;
        return () => {
          // 只恢复 Agent 的内存引用，不调 SDK setter，不向已冲突的文件追加任何记录。
          state.model = model;
          state.thinkingLevel = thinkingLevel;
        };
      },
      prepareSameModel: async (model) => {
        const state = this.inner.agent.state;
        const current = this.inner.model;
        if (!state || !current || current.provider !== model.provider || current.id !== model.id) {
          throw new Error("Fast 应用的模型身份已变化");
        }
        const runtime = this.inner.modelRuntime as ModelRuntime;
        if (!(await runtime.checkAuth(model.provider))) throw new Error(`No API key for ${model.provider}/${model.id}`);
        const validate = () => {
          this.assertModelPreferenceWritable();
          if (this.inner.model !== current) throw new Error("Fast 鉴权期间模型已变化");
        };
        validate();
        // 调用方从 await 恢复后再次 validate，校验到状态落盘及模型提交之间不再让出执行权。
        return { validate, commit: () => { state.model = model; } };
      },
      setModel: async (model, beforeWrite) => {
        // 真正切换模型身份时仍沿用 SDK 的选模与定档规则；同身份 Fast 走 prepareSameModel。
        await withModelAuthWriteGuard(
          this.inner.modelRuntime as ModelRuntime,
          () => this.assertModelPreferenceWritable(),
          () => this.inner.setModel(model),
          beforeWrite,
        );
        this.assertModelPreferenceWritable();
      },
      appendState: (enabled) => {
        this.assertModelPreferenceWritable();
        const entryId = this.inner.sessionManager.appendCustomEntry(FAST_SESSION_STATE, { enabled });
        const entry = this.inner.sessionManager.getEntry(entryId);
        if (entry) this.emit({ type: "entry_appended", entry });
      },
    });
    installSessionCompactionWriteGuard(this.inner.sessionManager, () => this.assertModelPreferenceWritable());

    // An extension's ctx.compact() calls the public SDK method, and its onComplete may
    // start the next turn. Observe the call itself: agent_settled and the interrupted
    // prompt can finish before compaction_start, so neither can tell us whether the
    // abort is terminal. The wrapper's own `compact` command has no completion callback
    // and keeps the untracked method: prompts parked meanwhile report their own prompt_done.
    const compact = inner.compact?.bind(inner);
    this.compactWithoutContinuation = compact;
    if (compact) inner.compact = (...args) => this.trackManualCompactionWork(compact(...args));
    const prompt = inner.prompt?.bind(inner);
    if (prompt) inner.prompt = (...args) => {
      // A completion callback can submit a prompt whose async input/auth preflight
      // has not set isStreaming yet. Follow that promise as well as active runs.
      const duringCompaction = this.manualCompactionWork.size > 0 && !inner.isCompacting;
      const operation = prompt(...args);
      return duringCompaction ? this.trackManualCompactionWork(operation) : operation;
    };
    if (!this.chatOnly && !this.subagentSession && (inner.resourceLoader?.getExtensions?.() as { runtime?: unknown } | undefined)?.runtime
      && typeof inner.sessionManager.getEntries === "function") {
      this.readOnlyTools = new ReadOnlyToolPolicy(inner as unknown as ConstructorParameters<typeof ReadOnlyToolPolicy>[0]);
    }
  }

  private trackManualCompactionWork<T>(operation: Promise<T>): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.manualCompactionWork.add(promise);
    const finish = () => {
      this.manualCompactionWork.delete(promise);
      resolve();
      this.notifyAgentRunCompleteIfIdle();
      this.checkExtensionShutdown();
    };
    // Attach after the caller: the SDK's await in ctx.compact() must get to run
    // onComplete (or onError) before we decide whether its session will continue.
    queueMicrotask(() => { void operation.then(finish, finish); });
    return operation;
  }

  waitForCompactionContinuation(): Promise<void> | undefined {
    if (this.manualCompactionWork.size === 0) return;
    return this.drainManualCompactionWork();
  }

  private async drainManualCompactionWork(): Promise<void> {
    for (;;) {
      if (this.manualCompactionWork.size > 0) {
        await Promise.all(this.manualCompactionWork);
      } else if (this.inner.isStreaming) {
        // sendCustomMessage({ triggerTurn: true }) starts a run without prompt().
        await this.inner.waitForIdle();
      } else {
        return;
      }
    }
  }

  private installFastRuntimeSnapshot(fastModels: ReadonlySet<string>, configGeneration: string): void {
    const modelRuntime = this.inner.modelRuntime;
    this.fastRuntimeGeneration += 1;
    this.fastRuntimeSnapshot = {
      generation: `${this.fastRuntimeGeneration}:${configGeneration}`,
      catalogModel: (provider, modelId) => modelRuntime.getModel(provider, modelId),
      fastModels,
    };
  }
  private async reloadRuntime(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
    // 先标记再 await：安装快照的微任务可能排在鉴权检查和 SDK 写入之间。
    this.runtimeReloadsInProgress += 1;
    const task = this.runtimeReloadQueue.then(async () => {
      // 快照读取也必须排队，否则较早读取的能力配置可能在较晚完成时覆盖新版本。
      const snapshot = await readModelsConfigSnapshot();
      // 排队和配置读取都可能跨过外部写入；拒绝失效任务后才能清理 UI 或执行 session_start。
      this.assertModelPreferenceWritable();
      this.syncProjectTrust();
      const oldRunner = this.inner.extensionRunner;
      let oldComponentsCleared = false;
      const clearOldComponents = () => {
        oldComponentsCleared = true;
        this.resetExtensionWidgetsForReload();
        // 组件 dispose 也可能设置状态，因此释放组件后再逐项广播状态删除。
        for (const key of [...this.extensionStatuses.keys()]) this.setExtensionStatus(key, undefined);
      };
      try {
        await withSessionReloadWriteGuard(
          this.inner.sessionManager,
          () => this.assertModelPreferenceWritable(),
          () => this.inner.reload({
            ...options,
            beforeSessionStart: async () => {
              // 旧 runner 已失效，即使磁盘冲突也先释放其关闭钩子留下的组件。
              clearOldComponents();
              this.assertModelPreferenceWritable();
              this.readOnlyTools?.refresh();
              await options?.beforeSessionStart?.();
            },
          }),
        );
      } catch (error) {
        if (!oldComponentsCleared && oldRunner?.createCommandContext) {
          try {
            // SDK 的公开上下文 getter 会拒绝访问已失效的 runner。
            void oldRunner.createCommandContext().hasUI;
          } catch {
            // 资源加载可能在启动前回调之前失败；此时旧上下文失效才补做清理。
            clearOldComponents();
          }
        }
        throw error;
      }
      this.installFastRuntimeSnapshot(snapshot.fastModels, snapshot.generation);
    });
    this.runtimeReloadQueue = task.then(() => undefined, () => undefined);
    try {
      await task;
    } finally {
      this.runtimeReloadsInProgress -= 1;
    }
  }

  private async waitForRuntimeReloads(): Promise<void> {
    // 等待期间不持有模型偏好队列，reload 后的恢复任务和用户手动选择都能继续执行。
    do {
      await this.runtimeReloadQueue;
    } while (this.runtimeReloadsInProgress > 0);
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  get streamingMessage() {
    return this.inner.agent.state?.streamingMessage;
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  /**
   * False from the moment shutdown() or destroy() begins, not only once the SDK
   * session is disposed: extensions may take up to the shutdown deadline to
   * handle session_shutdown, and a prompt routed here meanwhile would be lost.
   */
  isAlive(): boolean {
    return this._alive && !this.closing;
  }

  /** Explicit exit keeps its stream through cleanup, even when it starts during binding. */
  isExtensionShutdownRequested(): boolean {
    return this.extensionShutdownRequested;
  }

  /**
   * A running `!` command's output for the page, as pi's TUI draws it while it runs:
   * the tail (`BASH_OUTPUT_TAIL_CHARS`) at most every `BASH_OUTPUT_INTERVAL_MS`, as
   * `bash_output` snapshots a later one replaces, never pi's per-chunk deltas, which a
   * command printing megabytes would pile up in a slow stream.
   */
  private createBashOutputSnapshots(command: string): { onChunk: (chunk: string) => void; stop: () => void } {
    let tail = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    return {
      onChunk: (chunk) => {
        tail = (tail + chunk).slice(-BASH_OUTPUT_TAIL_CHARS);
        // A cut through a surrogate pair would start the tail with half a character.
        if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          this.emit({ type: "bash_output", command, output: tail } as unknown as AgentEvent);
        }, BASH_OUTPUT_INTERVAL_MS);
      },
      stop: () => {
        if (timer) clearTimeout(timer);
        timer = null;
      },
    };
  }

  /** A `!` command is under way: its `user_bash` handlers, or pi running it. */
  private get shellRunning(): boolean {
    return this.inner.isBashRunning || this.userBashPending !== null;
  }

  /** 普通 Stop 只中止模型回合，删除还要在同一个停止期限内等 ! 命令收尾。 */
  async stopBashForDeletion(): Promise<void> {
    if (!this.shellRunning) return;
    const pending = this.userBashPending;
    await this.send({ type: "abort_bash" });
    await pending?.done;
  }

  isRunning(): boolean {
    return this._alive && (this.openingSession || this.pendingPrompts.active || this.inner.isStreaming || this.inner.isCompacting
      || this.manualCompactionWork.size > 0 || this.shellRunning);
  }

  /**
   * 只等「移回」的队列行不会自己派发，不算「运行中」。快照写入可能失败，仍须保留原实例。
   */
  hasRecallOnlyParkedPrompts(): boolean {
    return this.parkedDuringCompaction.some((entry) => entry.recallOnly === true);
  }

  /** 已知 entry id 仍可能被重写；以文件版本变化触发完整内容校验。 */
  diskFreshness(): SessionDiskFreshness {
    return this.isAlive() ? this.diskInspector.inspect(this.sessionFile) : "current";
  }

  /**
   * True while an extension's blocking dialog is unanswered: select, confirm,
   * input, editor, or a custom overlay still open. The run is parked on a promise
   * only the user can settle, so the sidebar shows awaiting input rather than the
   * running spinner. Never true for an idle session: a custom overlay that
   * outlives its turn is not a parked run.
   */
  isAwaitingInput(): boolean {
    return this.isRunning() && this.hasBlockingUiRequest();
  }

  private hasBlockingUiRequest(): boolean {
    for (const request of this.pendingUiRequests.values()) {
      if (isBlockingExtensionUiRequest(request as unknown as ExtensionUiRequest)) return true;
    }
    return false;
  }

  /** 判断当前 wrapper 是否完全空闲且可安全按容量上限回收。 */
  isIdleEvictable(): boolean {
    if (!this._alive || this.forceShutdownOnIdle) return false;
    if (this.isRunning() || this.isAwaitingInput() || this.hasBlockingUiRequest()) return false;
    // 保留取回入口，不能假定每份待发快照都已成功落盘。
    if (this.hasRecallOnlyParkedPrompts()) return false;
    if (getLiveSubagentStatus(this.sessionId) !== undefined) return false;
    if (hasActiveSessionLivenessProvider({
      sessionId: this.sessionId,
      sessionFile: this.sessionFile || undefined,
    })) return false;
    return true;
  }

  /** 最近一次活跃时间戳，用于空闲会话上限淘汰时按最久未用排序。 */
  getIdleActivityAt(): number {
    return this.idleLastResetAt ?? this.startedAt ?? 0;
  }

  /**
   * A page that has this session selected renews it (POST /api/agent/[id]/lease): the idle
   * countdown starts over at the full timeout, so a closed tab's session is reaped one idle
   * timeout after its last renewal. Not a command: lastCommand and the mutating count stay as
   * they are. A closing wrapper gets no new timer, and resetIdleTimer() leaves Stop's forced
   * deadline where it is.
   */
  renewIdleTimer(): void {
    if (!this.isAlive()) return;
    this.resetIdleTimer();
  }

  /**
   * Drop this idle wrapper when the on-disk JSONL has an entry the in-memory
   * index never saw (another pi process appended). Rechecks isRunning() so a
   * prompt that started during the probe cannot be disposed.
   */
  evictIfDiskAhead(): boolean {
    if (!this.isAlive() || this.isRunning() || this.diskFreshness() !== "changed") return false;
    if (this.isRunning()) return false;
    // 外部改写不能影响用户移回未发送的消息，等取回后再淘汰。
    if (this.hasRecallOnlyParkedPrompts()) return false;
    console.info("[pi-web] 检测到会话文件外部写入，淘汰空闲会话", { sessionId: this.sessionId });
    this.destroy();
    invalidateSessionListCache();
    return true;
  }

  /**
   * 通过 wrapper 自己的 SessionManager 追加 session_info（会话标题/重命名）。
   * 与文件级独立 SessionManager 不同，SDK 会把 entry 同时写进内存与文件，
   * 因此不会把 pi-web 自己的写入变成 wrapper 眼中的外部修改。
   */
  appendSessionInfoName(name: string): void {
    // setSessionName 除写入外还会通知扩展 session_info_changed（#1388）。
    if (typeof this.inner.setSessionName === "function") this.inner.setSessionName(name);
    else this.inner.sessionManager.appendSessionInfo(name);
    invalidateSessionListCache();
  }

  /**
   * 登记 pi-web 自己对这个会话文件的改写（例如删除父会话时的级联 parentSession 重写）。
   * 改写绕不过 SDK 的文件头/entry，只能让新鲜度校验认识这次改写，否则运行中的
   * wrapper 会把自己人写的文件判成外部修改并一直 409。
   */
  adoptSelfAuthoredFileRewrite(rewrite: SessionSelfAuthoredRewrite): void {
    this.diskInspector.adoptSelfAuthoredRewrite(rewrite);
  }

  isChatOnly(): boolean {
    return this.chatOnly;
  }

  /**
   * 扩展 session_start 尚未结束。Chat only 会话不绑定扩展，因此恒为 false；
   * 绑定失败后也为 false，由 extensionsError 表达。
   */
  get extensionsInitializing(): boolean {
    return this.startupModelSwitch !== null
      || (this.extensionBindingPromise !== null && !this.extensionsBound && this.extensionBindingError === null);
  }

  get extensionsError(): string | null {
    const error = this.startupModelSwitchError ?? this.extensionBindingError;
    if (error === null) return null;
    return error instanceof Error ? error.message : String(error);
  }

  hasSuppressedCompletionNotifications(): boolean {
    return this.suppressCompletionNotifications;
  }

  /**
   * What the debug panel shows of this wrapper: its fields and the SDK's plain getters, as
   * counts, flags and times. Never send(): that moves the idle timer, waits for extensions and
   * renders the system prompt.
   */
  getDebugSnapshot(): DebugWrapperSnapshot {
    const inner = this.inner;
    return {
      sessionId: this.sessionId,
      state: this.isAlive() ? "alive" : "closing",
      stale: false,
      subagent: this.suppressCompletionNotifications,
      chatOnly: this.chatOnly,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      closingAt: this.closingAt,
      extensions: this.extensionBindingError !== null
        ? "failed"
        : this.extensionsBound
          ? "bound"
          : this.extensionBindingPromise ? "binding" : "none",
      run: {
        running: this.isRunning(),
        streaming: inner.isStreaming === true,
        promptRunning: this.pendingPrompts.active,
        // The running prompt holds one token until its run ends; a queued steer or follow-up
        // drops its own at once and reads in queuedMessages instead.
        pendingPrompts: Math.max(0, this.pendingPrompts.size - 1),
        bashRunning: inner.isBashRunning === true,
        compacting: inner.isCompacting === true,
        retrying: inner.isRetrying === true,
        queuedMessages: typeof inner.pendingMessageCount === "number" ? inner.pendingMessageCount : 0,
        waitingForMcp: this.mcpPromptWait !== null,
        runningTools: this.activeToolEvents.size,
        mutatingCommands: 0,
        replacement: this.sessionReplacement,
      },
      idle: {
        timeoutMs: this.idleTimeoutMs,
        nextCheckAt: this.idleDeadlineAt,
        lastResetAt: this.idleLastResetAt,
        forcedByStop: this.forceShutdownOnIdle && this.idleDeadlineAt !== null,
      },
      awaitingInput: this.isAwaitingInput(),
      pendingUiRequests: this.pendingUiRequests.size,
      customUis: this.activeCustomUis.size,
      eventListeners: this.listeners.size,
      lastEvent: this.lastEventType !== null && this.lastEventAt !== null
        ? { type: this.lastEventType, at: this.lastEventAt }
        : null,
      lastCommand: this.lastCommandType !== null && this.lastCommandAt !== null
        ? { type: this.lastCommandType, at: this.lastCommandAt }
        : null,
    };
  }

  /** 工作区 MCP 菜单只读取本会话 host，不触发注册或连接。 */
  getMcpServerStates(): McpMenuServerStatus[] {
    return this.mcpHost?.menuServerStates?.() ?? this.mcpHost?.serverStates?.() ?? [];
  }

  /** 第三方适配器持有连接时，优先取结构化快照计数，未收到时回退状态栏；不读取无关的内置 host。 */
  getMcpServerCounts(): SessionMcpCounts | null | undefined {
    const structured = this.mcpHost?.adapterServerCounts?.();
    if (structured !== undefined) return structured;
    return readMcpAdapterCounts(this.extensionCommandCandidates(), this.extensionStatuses.get("mcp"));
  }

  getActiveTools(): SubagentActiveTool[] {
    const now = performance.now();
    return [...this.activeToolEvents.values()].map(({ start, startedAt }) => ({
      toolName: String(start.toolName),
      args: start.args,
      elapsedMs: now - startedAt,
    }));
  }

  /** The MCP host's state for the debug panel; null without a host (Chat only, MCP unavailable). */
  getMcpDebugSnapshot(): DebugMcpHost | null {
    return this.mcpHost?.debugSnapshot?.() ?? null;
  }

  start(): void {
    if (this.sessionFile && !this.subagentSession) {
      this.pendingMessageStore = new PendingMessageStore(this.sessionId, this.sessionFile);
      this.restorePendingMessages();
    }
    this.startedAt = Date.now();
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      event = sessionToolTimings(this.inner.sessionManager)?.observe(event) ?? event;
      this.lastEventType = typeof event.type === "string" ? event.type : null;
      this.lastEventAt = Date.now();
      if (event.type === "queue_update") {
        // SDK 入队时先广播纯文本事件、再写真实队列；等当前同步调用结束后读取附件。
        queueMicrotask(() => {
          if (this._alive) this.emitQueueUpdate();
        });
        return;
      }
      if (event.type === "message_start" && (event.message as { role?: string } | undefined)?.role === "user") {
        this.pendingMessageStore?.bindStartedMessage(event.message as object);
        // 纯图片消息不会触发 SDK 的文字匹配移除，也必须同步实际 drain 后的队列。
        this.emitQueueUpdate();
      }
      // SDK 会先广播 message_end，再把消息追加到 SessionManager。首条用户消息到达时
      // 先创建会话文件，后续 SDK 追加即可直接写盘，侧栏刷新也能立即扫描到该会话。
      if (
        event.type === "message_end"
        && (event.message as { role?: string } | undefined)?.role === "user"
      ) {
        this.persistPendingSession();
      }
      if (event.type === "message_end" && (event.message as { role?: string } | undefined)?.role === "toolResult") {
        const toolResult = event.message as { toolName?: unknown; isError?: unknown; nestedCalls?: unknown };
        if (toolResult.isError !== true && toolResult.nestedCalls && typeof toolResult.toolName === "string") {
          const writtenPaths = extractWrittenPathsFromToolExecution(toolResult.toolName, {}, toolResult, this.cwd);
          if (writtenPaths.length > 0) {
            void recordSessionArtifactTargets(this.sessionId, writtenPaths).catch(() => {});
          }
        }
      }
      if (event.type === "agent_start") {
        this.awaitingAgentSettled = true;
        this.lastRunAborted = false;
        forgetSessionCompletionSummary(this.sessionId);
        // 落盘一条「这一轮还没跑完」的标记：进程被重启时靠它把中断的对话唤醒一次。
        if (!this.subagentSession && !this.stopRequested) {
          markSessionRunStarted({
            sessionId: this.sessionId,
            cwd: this.inner.sessionManager.getCwd(),
            sessionFile: this.sessionFile,
          });
        }
      }
      if (event.type === "agent_settled") {
        this.awaitingAgentSettled = false;
        this.lastRunAborted = event.aborted === true;
      }
      if (event.type === "agent_end") {
        invalidateSessionListCache();
        // Every tool call of the run has finished; nothing is left to replay.
        this.activeToolEvents.clear();
        this.completedToolEvents.clear();
        this.pendingParallelToolCalls.clear();
        // SDK 的 agent_end 携带完整消息数组；缓存到 agent_settled 时做未闭合工具调用检测
        this.lastAgentEndMessages = Array.isArray(event.messages) ? (event.messages as unknown[]) : null;
        this.lastAgentEndWillRetry = event.willRetry === true;
        // 必须先于 running 集合变化记录，轮询看到会话结束时摘要已经就绪。
        if (!this.lastAgentEndWillRetry) this.recordCompletionSummary();
      }
      if (event.type === "agent_settled") {
        // 到这里这一轮（含重试、压缩、排队消息）才算真正结束，不再需要恢复。
        // Stop 的抑制到此为止：结算时被 flush 放出去的排队消息是新的一轮，要照常登记。
        this.stopRequested = false;
        markSessionRunSettled(this.sessionId);
        this.maybeAutoContinueUnfinishedTool();
        // 会话第一轮结束后自动生成标题（文件级独立 services，不与主 agent 争用 transport）
        this.maybeAutoTitleSession();
        // A follow-up command (an extension command sent behind the run) goes now, as its queue
        // row promised; compaction's parked prompts are flushed by compaction_end instead.
        this.flushParkedWhenIdle();
      }
      // A name from setSessionName(), an extension's included: a title generated
      // in the background lands after the run's agent_end, a command's with no
      // run at all, and the sidebar would keep the old one (#1237).
      if (event.type === "session_info_changed") invalidateSessionListCache();
      this.trackActiveToolEvent(event);
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      if (event.type === "compaction_end") {
        // Prompts parked while compaction ran go out now, FIFO, whatever its outcome (as the TUI).
        this.flushParkedPrompts();
      }
      const liveEvent = event.type === "tool_execution_end"
        ? liveToolExecutionEvent(event, this.activeToolEvents.size > 0
          || (!this.inner.agent.signal?.aborted && this.pendingParallelToolCalls.size > 0))
        : event;
      this.emit(
        liveEvent.type === "message_end" ? this.withTranscriptNotices(liveEvent)
          : liveEvent.type === "agent_settled" ? this.withSubagentsActive(liveEvent)
            : liveEvent,
      );
      if (event.type === "agent_start") this.agentRunNeedsCompletion = true;
      if (event.type === "message_end") this.announceUserMessageEntry(event.message);
      if (event.type === "agent_settled") this.notifyAgentRunCompleteIfIdle();
      this.checkExtensionShutdown();
      if (RUNNING_STATE_EVENT_TYPES.has(event.type)) notifyRunningChange();
    });
    this.resetIdleTimer();
    notifyRunningChange();
  }


  private notifyAgentRunCompleteIfIdle(): void {
    if (!this.agentRunNeedsCompletion || this.isRunning()) return;
    this.agentRunNeedsCompletion = false;
    try {
      this.onDirectTurnSettled?.(this.lastRunAborted);
    } catch (error) {
      console.error("[pi-web] 子代理回合结算失败", error);
    }
  }
  /**
   * `user_message_entry` with the entry id of a user message just delivered (the run's prompt,
   * a steer, a follow-up). pi appends the message only after emitting its `message_end`, in the
   * same synchronous step, and announces the id to no one; the chat's "New session" on that
   * message needs it before the run's end reads the file (#1746). The entry holds the very
   * message object the event carried. `timestamp` is the message's, for the page to match it.
   */
  private announceUserMessageEntry(message: unknown): void {
    if ((message as { role?: unknown } | undefined)?.role !== "user") return;
    if (this.listeners.size === 0 && !this.pendingMessageStore) return;
    queueMicrotask(() => {
      if (!this.isAlive()) return;
      const branch = this.inner.sessionManager.getBranch() as unknown as SessionEntry[];
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type !== "message" || (entry as SessionMessageEntry).message !== message) continue;
        // SDK 在 message_end 的同步回调返回后才 append，写入失败会回滚条目。
        // 即使页面已经离开，也要等原对象出现在分支里再清理快照。
        if (this.pendingMessageStore?.confirmPersisted(message as object)) this.savePendingMessages();
        this.emit({
          type: "user_message_entry",
          entryId: entry.id,
          timestamp: (message as { timestamp?: unknown }).timestamp,
        });
        return;
      }
    });
  }

  /**
   * An assistant `message_end` with the notices pi's TUI shows under its
   * `notices.*` settings (#1265), as `transcriptNotices` beside the message.
   * The message itself is left alone: pi writes that object to the file.
   */
  private withTranscriptNotices(event: AgentEvent): AgentEvent {
    const message = event.message as { role?: unknown } | undefined;
    if (this.listeners.size === 0 || message?.role !== "assistant") return event;
    try {
      const manager = this.inner.sessionManager;
      const settings = readNoticeSettings(manager.getCwd());
      // The only two kinds a reply carries.
      if (!settings.cacheMisses && !settings.reasoningDrops) return event;
      const entries = manager.getEntries() as unknown as SessionEntry[];
      const notices = shownNotices(collectLiveAssistantNotices(
        entries,
        manager.getBranch() as unknown as SessionEntry[],
        message,
        withSessionPrices(entries, this.inner.modelRuntime),
      ), settings);
      return notices.length > 0 ? { ...event, transcriptNotices: notices } : event;
    } catch (error) {
      console.warn("[pi-web] transcript notices failed:", error instanceof Error ? error.message : error);
      return event;
    }
  }


  /**
   * 工具中断自动恢复：agent_settled（本轮彻底结束）时，若最后一条 assistant 发出过
   * 工具调用但结果缺失，说明工具执行被中断，自动 follow-up 一次让模型继续完成。
   * 触发限制：用户主动中止（stopReason=aborted）、SDK 即将自动重试（willRetry）或
   * 出错（stopReason=error）时不恢复；每个用户 prompt 周期最多恢复
   * MAX_AUTO_CONTINUE_TURNS 次；同一工具调用不重复恢复（无进展即停止）。
   * 恢复与停止都会向 UI 广播事件。
   */
  private maybeAutoContinueUnfinishedTool(): void {
    if (!this._alive || !this.lastAgentEndMessages) return;
    const unfinished = findUnfinishedToolCall(this.lastAgentEndMessages);
    const willRetry = this.lastAgentEndWillRetry;
    this.lastAgentEndMessages = null;
    this.lastAgentEndWillRetry = false;
    if (!unfinished) return;
    if (willRetry || unfinished.stopReason === "aborted" || unfinished.stopReason === "error") return;
    if (this.autoContinueCount >= MAX_AUTO_CONTINUE_TURNS) {
      this.emit({ type: "auto_continue_stopped", reason: "limit" });
      return;
    }
    if (this.lastAutoContinuedToolCallId === unfinished.toolCallId) {
      this.emit({ type: "auto_continue_stopped", reason: "no_progress" });
      return;
    }
    this.autoContinueCount += 1;
    this.lastAutoContinuedToolCallId = unfinished.toolCallId;
    this.emit({ type: "auto_continue", toolName: unfinished.toolName, toolCallId: unfinished.toolCallId });
    void this.inner.followUp(
      `上一个回合的工具调用 ${unfinished.toolName}（${unfinished.toolCallId}）未能执行完成。`
      + "请继续执行该调用并完成其后续工作；若该调用已不再需要，请说明原因后继续推进剩余任务。",
    ).catch((error) => {
      console.error("[pi-web] auto-continue follow-up failed:", error instanceof Error ? error.message : String(error));
    });
  }

  /** 通知文案不能影响事件处理，失败时后台通知退回固定文案。 */
  private recordCompletionSummary(): void {
    try {
      const manager = this.inner.sessionManager;
      const firstUser = (manager.getEntries() as unknown as SessionEntry[])
        .find((entry) => entry.type === "message" && entry.message.role === "user");
      const content = firstUser?.type === "message" ? (firstUser.message as { content?: unknown }).content : undefined;
      const firstUserText = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.flatMap((block: { type?: string; text?: string }) => block.type === "text" && block.text ? [block.text] : []).join(" ")
          : "";
      const replies = ((this.lastAgentEndMessages ?? []) as AgentMessage[]).map(normalizeAssistantMessage);
      recordSessionCompletionSummary({
        sessionId: this.sessionId,
        title: compactNotificationText(manager.getSessionName() || firstUserText, NOTIFICATION_TITLE_CHARS),
        failed: replies.findLast((message) => message.role === "assistant")?.stopReason === "error",
        preview: getAssistantNotificationPreview(replies),
      });
    } catch (error) {
      console.error("[pi-web] could not record the completion summary:", error instanceof Error ? error.message : error);
    }
  }

  /**
   * 会话第一轮结束后自动生成标题（每个 wrapper 只尝试一次）。
   * 走文件级独立 services（generateTitleForSessionFile），不借用主 agent 的
   * transport/streamFunction，因此与主会话并行也互不干扰；已有标题、
   * 无 user 消息或文件不可读时会静默跳过。生成成功后广播事件让前端刷新列表。
   */
  private maybeAutoTitleSession(): void {
    if (!this._alive || this.autoTitleTriggered) return;
    const sessionFile = this.inner.sessionFile;
    if (!sessionFile || !existsSync(sessionFile)) return;
    this.autoTitleTriggered = true;
    void generateTitleForSessionFile(sessionFile)
      .then((generated) => {
        if (!generated) return;
        invalidateSessionListCache();
        this.emit({ type: "session_title_generated", sessionId: this.inner.sessionId });
      })
      .catch((error) => {
        console.error("[pi-web] auto title generation failed:", error instanceof Error ? error.message : String(error));
      });
  }

  private trackActiveToolEvent(event: AgentEvent): void {
    if (event.type === "message_end") {
      const message = event.message as { role?: string; toolCallId?: string; content?: unknown; stopReason?: unknown } | undefined;
      if (message?.role === "assistant") {
        this.pendingParallelToolCalls = parallelToolCallIds(message.content, this.inner.agent, message.stopReason);
      } else if (message?.role === "toolResult" && message.toolCallId) {
        this.completedToolEvents.delete(message.toolCallId);
        this.pendingParallelToolCalls.delete(message.toolCallId);
      }
      return;
    }
    const toolCallId = event.toolCallId;
    if (typeof toolCallId !== "string" || isNestedToolExecutionEvent(event)) return;
    if (event.type === "tool_execution_start") {
      this.activeToolEvents.set(toolCallId, { start: event, startedAt: performance.now() });
    } else if (event.type === "tool_execution_update") {
      const active = this.activeToolEvents.get(toolCallId);
      if (active) active.update = event;
    } else if (event.type === "tool_execution_end") {
      const active = this.activeToolEvents.get(toolCallId);
      if (event.isError !== true && typeof event.toolName === "string") {
        const writtenPaths = extractWrittenPathsFromToolExecution(
          event.toolName,
          active?.start?.args,
          event.result,
          this.cwd,
        );
        if (writtenPaths.length > 0) {
          void recordSessionArtifactTargets(this.sessionId, writtenPaths).catch(() => {});
        }
      }
      if (event.result) this.completedToolEvents.set(toolCallId, event);
      this.pendingParallelToolCalls.delete(toolCallId);
      this.activeToolEvents.delete(toolCallId);
      const nestedPrefix = `${toolCallId}/`;
      for (const id of this.activeToolEvents.keys()) {
        if (id.startsWith(nestedPrefix)) this.activeToolEvents.delete(id);
      }
    }
  }

  /**
   * SDK 1.1 的 getContextUsage() 在压缩后的分支里遇到缺少 `usage` 的 assistant 消息
   * （旧版本或外部工具写入的会话）会抛 TypeError。用量只是展示信息，读取失败按未知处理，
   * 不能让 get_state 整体失败。
   */
  private readContextUsage(): ReturnType<AgentSessionLike["getContextUsage"]> {
    try {
      return this.inner.getContextUsage();
    } catch (error) {
      console.warn("[pi-web] context usage unavailable:", error instanceof Error ? error.message : error);
      return undefined;
    }
  }

  /**
   * 活动分支上最近一次压缩之后的生成量。`getBranch` 只回溯这条分支，
   * 所以这个数与前端已加载到哪一页无关；读失败时按未知处理，不让 get_state 失败。
   */
  private readThroughput(): SessionThroughput | undefined {
    try {
      const manager = this.inner.sessionManager;
      if (typeof manager?.getBranch !== "function" || typeof manager.getLeafId !== "function") return undefined;
      const leafId = manager.getLeafId();
      if (!leafId) return undefined;
      // SDK 的记录类型与本仓库的结构类型不同，只读这几个字段，按结构转换。
      const branch = manager.getBranch(leafId) as unknown as Parameters<typeof sinceCompactionThroughputFromEntries>[0];
      return sinceCompactionThroughputFromEntries(branch, leafId);
    } catch (error) {
      console.warn("[pi-web] throughput unavailable:", error instanceof Error ? error.message : error);
      return undefined;
    }
  }

  /**
   * `prompt_done`, saying `aborted` when the prompt's run was stopped rather than finished, and
   * `subagentsActive` while a subagent under this session can still start another run here.
   */
  private promptDoneEvent(): AgentEvent {
    return this.withSubagentsActive({ type: "prompt_done", ...(this.lastRunAborted ? { aborted: true } : {}) });
  }

  /** The end of a run of this session's, marked when its subagents keep the task going: no chime yet. */
  private withSubagentsActive(event: AgentEvent): AgentEvent {
    return hasUnsettledSubagentRun(this.sessionId) ? { ...event, subagentsActive: true } : event;
  }

  /** Parked prompts as queue rows: a plain one is a steer, as the TUI parks Enter during compaction. */
  private parkedQueueMessages(entries: readonly ParkedPrompt[]): QueuedMessages {
    const steering: QueuedMessage[] = [];
    const followUp: QueuedMessage[] = [];
    for (const entry of entries) {
      const images = (entry.images ?? []).map(({ data, mimeType }) => ({ data, mimeType }));
      (entry.streamingBehavior === "followUp" ? followUp : steering).push({ text: entry.message, images });
    }
    return { steering, followUp };
  }

  /** pi's own queue plus the prompts parked during compaction, as the TUI's `getAllQueuedMessages()`. */
  private mergedQueuedMessages(): QueuedMessages {
    const queue = readAgentMessageQueue(this.inner.agent, this.pendingMessageStore?.observeQueued);
    const parked = this.parkedQueueMessages(this.parkedDuringCompaction);
    return {
      steering: [...queue.steering, ...parked.steering],
      followUp: [...queue.followUp, ...parked.followUp],
    };
  }

  private restorePendingMessages(): void {
    // 删除失败时的内存副本与磁盘快照是同一批消息，只能恢复一次。
    if (globalThis.__piDeletionQueues?.has(deletionQueueKey(this.sessionId, this.sessionFile))) return;
    try {
      const queue = this.pendingMessageStore?.read();
      if (!queue) return;
      this.pendingRecallNotice = {
        type: "extension_ui_request", id: randomUUID(), method: "notify", notifyType: "warning",
        message: "重启前有未确认送达的消息，请用「移回」核对后再发送。",
      } as ExtensionUiRequest as AgentEvent;
      this.keepForRecall(queue);
    } catch (error) {
      console.warn("[pi-web] 恢复待发消息失败", { sessionId: this.sessionId, error });
      this.addStartupIssue({ type: "warning", message: "读取重启前的待发消息失败，请检查服务日志。" });
    }
  }

  private savePendingMessages(): void {
    if (!this.isAlive() || !this.pendingMessageStore) return;
    try {
      this.pendingMessageStore.save(this.parkedQueueMessages([...this.handingOff, ...this.parkedDuringCompaction]));
    } catch (error) {
      // SDK 已经接收的消息不能再退回或重发；告知用户当前队列无法跨重启恢复。
      console.warn("[pi-web] 保存待发消息失败", { sessionId: this.sessionId, error });
      this.notifyIssue({ type: "warning", message: "保存待发消息失败，请在重启前移回尚未发送的消息。" });
    }
  }

  private emitQueueUpdate(): void {
    const queue = this.mergedQueuedMessages();
    this.savePendingMessages();
    // SDK 的 queue_update 和用户 message_start 可能报告同一批图片。
    // 只跳过重复广播，逐条落盘确认与纯图片出队同步仍照常执行。
    if (!this.listeners.size || isDeepStrictEqual(queue, this.lastBroadcastQueue)) return;
    this.lastBroadcastQueue = queue;
    this.emit({ type: "queue_update", ...queue });
  }

  private trackStartedPrompt(message: string, images: ParkedPrompt["images"], behavior?: ParkedPrompt["streamingBehavior"]): void {
    if (!this.pendingMessageStore) return;
    this.pendingMessageStore.trackStarted(behavior === "followUp" ? "followUp" : "steering", {
      text: message, images: (images ?? []).map(({ data, mimeType }) => ({ data, mimeType })),
    });
  }

  private beginHandoff(index: number, entry: ParkedPrompt): void {
    this.parkedDuringCompaction.splice(index, 1);
    this.handingOff.add(entry);
    this.emitQueueUpdate();
    this.releaseParkedToken(entry);
  }

  private endHandoff(entry: ParkedPrompt): void {
    if (this.handingOff.delete(entry)) this.savePendingMessages();
  }

  /**
   * pi-web 的唤醒消息（定时任务、后台命令结果）在送达前只存在于 SDK 队列里，清空队列会让它们
   * 永久丢失。清空前取出，清空后以不触发回合的方式追加进会话：会话文件里留下记录、聊天里可见，
   * 下次发送时模型能在上下文里看到；Stop 的意图（不再继续运行）不受影响。
   */
  private takeQueuedWakeMessages(): QueuedCustomMessage[] {
    try {
      return readQueuedCustomMessages(this.inner.agent, WAKE_MESSAGE_TYPES);
    } catch {
      return [];
    }
  }

  private keepWakeMessages(messages: QueuedCustomMessage[], reason: "stop" | "clear"): void {
    for (const message of messages) {
      const note = reason === "stop"
        ? "(The user pressed Stop before this was delivered; it is kept here and no turn was started for it.)"
        : "(The user cleared the queue before this was delivered; it is kept here and no turn was started for it.)";
      const content = typeof message.content === "string" ? `${message.content}\n\n${note}` : message.content;
      const details = message.details && typeof message.details === "object"
        ? { ...(message.details as Record<string, unknown>), keptAfter: reason }
        : { keptAfter: reason };
      void this.inner.sendCustomMessage({
        customType: message.customType,
        content: content as string,
        display: message.display ?? true,
        details,
      }, { triggerTurn: false }).catch((error: unknown) => {
        console.warn("[pi-web] could not keep a wake message after the queue was cleared:", error instanceof Error ? error.message : error);
      });
    }
  }

  /** Stop 已经生效，队列读取失败只保留队列行，不能让 Stop 本身报错。 */
  private recallSdkQueueAfterStop(keepWakes = true): RecalledPrompts {
    const wakes = keepWakes ? this.takeQueuedWakeMessages() : [];
    try {
      const recalled = recallAgentMessageQueue(this.inner, this.pendingMessageStore?.forgetRecalled);
      this.keepWakeMessages(wakes, "stop");
      this.emitQueueUpdate();
      return recalled;
    } catch (error) {
      console.error("[pi-web] could not recall the queue after Stop:", error instanceof Error ? error.message : error);
      return { steering: [], followUp: [] };
    }
  }

  /**
   * 新会话的首条消息：扩展绑定可能要很久，等待不能押在页面请求上。这里立即写入会话文件并
   * 返回，消息以队列行的形式由服务端持有，因此切换页面、刷新都不会丢，Stop 和移回也照常可用。
   * 受理凭据跟随会话保存，即使丢失响应后服务重启，相同的首发也只确认一次。
   */
  submitFirstPrompt(input: {
    message: string;
    images?: ParkedPrompt["images"];
    prepare: () => Promise<void>;
  }): void {
    if (this.diskFreshness() !== "current") throw new SessionFileConflictError();
    const manager = this.inner.sessionManager;
    const entries = manager.getEntries();
    // 扩展会改写输入，历史里也可能只有处理命令的结果。受理时只记原提交的摘要，
    // 绑定会话 ID，避免分叉复制到的记录被当成新会话的回执。
    const digest = createHash("sha256").update(JSON.stringify([
      this.sessionId, input.message, (input.images ?? []).map(({ mimeType, data }) => [mimeType, data]),
    ])).digest("hex");
    const receipt = entries.find((entry) => entry.type === "custom" && entry.customType === FIRST_PROMPT_RECEIPT);
    if (receipt?.type === "custom") {
      if (receipt.data !== digest) throw new Error("This session has already accepted a different first message");
      return;
    }
    // 旧会话没有受理凭据，不能把普通历史或待移回消息当作一次新的首发。
    if (this.firstPromptEntry || this.hasRecallOnlyParkedPrompts()
      || entries.some((entry) => entry.type === "message" && entry.message.role === "user")) {
      throw new Error("This session already has messages and cannot accept a first prompt");
    }
    this.assertNotReplacing();
    this.persistPendingSession();
    // 首发在初始化之前就会确认。先保存正文，写盘失败直接拒绝，让客户端保留草稿。
    if (this.pendingMessageStore) {
      const queue = this.parkedQueueMessages([...this.handingOff, ...this.parkedDuringCompaction]);
      queue.steering.push({
        text: input.message,
        images: (input.images ?? []).map(({ data, mimeType }) => ({ data, mimeType })),
      });
      this.pendingMessageStore.save(queue);
    }
    try {
      manager.appendCustomEntry(FIRST_PROMPT_RECEIPT, digest);
    } catch (error) {
      // 凭据没写进去就没有受理，恢复提交前的快照，允许原请求安全重试。
      this.savePendingMessages();
      throw error;
    }
    const token = this.pendingPrompts.begin();
    let settled = false;
    const entry: ParkedPrompt = {
      message: input.message,
      images: input.images,
      // 已由 deliverFirstPrompt 负责投递，压缩结束的 flush 不能再发一次。
      delivering: true,
      // 首条消息永远是普通消息，不是扩展命令。
      command: false,
      // 这条队列行占着一个提交名额，交给强制关闭判定按归属扣掉。
      token,
      settle: () => {
        if (settled) return;
        settled = true;
        this.pendingPrompts.finish(token);
        invalidateSessionListCache();
        notifyRunningChange();
        this.resetIdleTimer();
      },
    };
    this.firstPromptEntry = entry;
    this.parkDuringCompaction(entry);
    notifyRunningChange();
    void this.deliverFirstPrompt(entry, input.prepare);
  }

  /** 首条消息还在等初始化时的正文，侧栏据此显示“创建会话中”。 */
  get startingFirstPrompt(): string | null {
    const entry = this.firstPromptEntry;
    return entry?.delivering && this.parkedDuringCompaction.includes(entry) ? entry.message : null;
  }

  private async deliverFirstPrompt(entry: ParkedPrompt, prepare: () => Promise<void>): Promise<void> {
    const fail = (error: unknown) => {
      // 没发出去就留作队列行，用户可以移回，绝不静默丢弃。标成只等「移回」：
      // 既不会在下一次 flush 时未经用户处理就重发失败的首条消息，也不挡住排在它后面的队列项。
      entry.recallOnly = true;
      entry.delivering = false;
      if (!this.parkedDuringCompaction.includes(entry)) this.parkedDuringCompaction.push(entry);
      this.handingOff.delete(entry);
      this.emitQueueUpdate();
      this.settleParked(entry);
      this.emit({ type: "prompt_error", errorMessage: error instanceof Error ? error.message : String(error) });
      this.emit(this.promptDoneEvent());
      if (this.runningCommands.length === 0) this.flushParkedWhenIdle();
    };
    try {
      // 不设期限：扩展可能在等用户审批或建索引，这里没有等待中的请求。
      await this.whenExtensionsBound();
      await prepare();
    } catch (error) {
      // Stop 已经把消息交还输入框时，不再重新挂回队列。
      if (this.parkedDuringCompaction.includes(entry)) fail(error);
      return;
    }
    const index = this.parkedDuringCompaction.indexOf(entry);
    if (index === -1 || !this._alive) return;
    this.beginHandoff(index, entry);
    try {
      await this.send({ type: "prompt", message: entry.message, ...(entry.images?.length ? { images: entry.images } : {}) }, undefined, entry);
      this.endHandoff(entry);
      this.settleParked(entry);
      // 首条消息若被扩展 `input` 钩子直接处理而未开启回合，没有 `agent_settled` 可驱动后续队列；
      // 会话已空闲且无运行中命令时在这里接力派发。
      if (this.runningCommands.length === 0) this.flushParkedWhenIdle();
    } catch (error) {
      fail(error);
    }
  }

  /** 新会话显式打开 Shadow；扩展未安装时没有可开启的实例，不算初始化失败。 */
  async enableShadowAtStartup(): Promise<void> {
    await this.waitForExtensionsBound();
    if (this.shadowSessionSetting.available) await this.shadowSessionSetting.setEnabled(true);
  }

  /**
   * 暂存项占用的 pendingPrompts 令牌随它进出队列登记：入队时登记，出队派发时撤销（从那一刻
   * 起它是一条真正在跑的提交），结算后不再恢复。`releaseForcedShutdownOnceStopped()` 只减
   * 仍在队列里等着的令牌，才会把一条卡在预检的提交当成「被停掉的工作」，而失败后重新入队、
   * 已经结算的旧行也不会抵消它。
   */
  private parkDuringCompaction(entry: ParkedPrompt, { beforeFollowUp = false }: { beforeFollowUp?: boolean } = {}): void {
    this.handingOff.delete(entry);
    // 重新入队时恢复登记：只有仍占着令牌的项算队列行，已结算的项令牌已置空。
    if (entry.token) this.parkedPromptTokens.add(entry.token);
    if (beforeFollowUp) {
      // 结算空窗期收到的「引导」/直接提交保留优先级，排在所有「后续」项之前。
      const firstFollowUp = this.parkedDuringCompaction.findIndex((item) => item.streamingBehavior === "followUp");
      if (firstFollowUp === -1) this.parkedDuringCompaction.push(entry);
      else this.parkedDuringCompaction.splice(firstFollowUp, 0, entry);
    } else {
      this.parkedDuringCompaction.push(entry);
    }
    this.emitQueueUpdate();
  }

  /** 这一项离开队列去派发：它不再是等待中的队列行（失败重新入队时会再登记）。 */
  private releaseParkedToken(entry: ParkedPrompt): void {
    if (entry.token) this.parkedPromptTokens.delete(entry.token);
  }

  /** 结算一个暂存项：先撤登记再交还名额，之后重新入队也不会把旧令牌算成它的。 */
  private settleParked(entry: ParkedPrompt): void {
    this.releaseParkedToken(entry);
    // 重试核对会话里的回执，已结算的首发无需为此继续持有图片。
    if (this.firstPromptEntry === entry) this.firstPromptEntry = null;
    entry.token = undefined;
    entry.settle();
  }

  /**
   * Take every parked prompt back (Recall, Stop), those a flush has not handed to
   * the SDK yet included: their admissions settle, the texts and images return to
   * the composer.
   */
  private recallParkedPrompts(): RecalledPrompts {
    const parked = this.parkedDuringCompaction;
    if (parked.length === 0) return { steering: [], followUp: [] };
    this.parkedDuringCompaction = [];
    this.pendingRecallNotice = undefined;
    for (const entry of parked) this.settleParked(entry);
    this.emitQueueUpdate();
    // A plain prompt's client waits for prompt_done; nothing ran.
    if (parked.some((entry) => entry.streamingBehavior === undefined)) this.emit({ type: "prompt_done", aborted: true });
    return this.parkedQueueMessages(parked);
  }

  /** 停止与文件提交之间必须先关实例。按 ID 和路径暂存撤回内容，不能让另一份同 ID 文件认领。 */
  preserveQueueForDeletion(): void {
    if (!this.isAlive() || !this.sessionFile) return;
    const queue = this.mergedQueuedMessages();
    if (!queue.steering.length && !queue.followUp.length) return;
    const pending = globalThis.__piDeletionQueues ??= new Map();
    pending.set(deletionQueueKey(this.sessionId, this.sessionFile), queue);
  }

  /** 无论是提交前被重新打开，还是回滚后才打开，原会话都只接收一次，且绝不自动派发。 */
  restoreQueueAfterFailedDeletion(): void {
    const pending = globalThis.__piDeletionQueues;
    if (!pending?.size || !this.sessionFile) return;
    const key = deletionQueueKey(this.sessionId, this.sessionFile);
    const queue = pending.get(key);
    if (!queue) return;
    this.keepForRecall(queue);
    pending.delete(key);
  }

  /** 中止前先取出 SDK 队列，否则这一轮收尾时还会消费引导消息。 */
  private keepForRecall(...queues: RecalledPrompts[]): void {
    const parked = this.parkedDuringCompaction;
    const before = parked.length;
    for (const queue of queues) {
      for (const group of ["steering", "followUp"] as const) {
        for (const { text, images } of queue[group]) {
          parked.push({
            message: text,
            images: images.map(({ data, mimeType }) => ({ type: "image", data, mimeType })),
            streamingBehavior: group === "steering" ? "steer" : "followUp",
            recallOnly: true,
            settle: () => {}, // 原提交已结算，无需再占用运行名额。
          });
        }
      }
    }
    if (parked.length !== before) this.emitQueueUpdate();
  }

  /**
   * Deliver the prompts parked while compaction ran, FIFO: pi's TUI
   * `flushCompactionQueue()` in the wrapper. Each goes through the prompt
   * admission chain like any prompt, so the SDK decides start-or-join for one
   * submission at a time and a prompt sent after compaction_end queues behind
   * them. Each carries a `streamingBehavior` (a plain one as steer), so the
   * first starts a run when idle and the rest join it. An entry stays listed
   * until its delivery holds admission, so Recall and Stop still take it back.
   */
  private flushParkedPrompts(): void {
    for (const entry of this.parkedDuringCompaction) {
      // 被 Stop 拦下的行只等「移回」：自动派发不该替用户把取消过的消息再发一次。
      if (entry.delivering || entry.recallOnly) continue;
      entry.delivering = true;
      void this.deliverParkedPrompt(entry);
    }
  }

  /**
   * Deliver what waited behind the finished turn. pi runs an extension command the moment it
   * arrives, so a follow-up one waits in the parked list (see the prompt case); a message sent
   * while an extension command runs waits there too. Compaction's refusals share that list and
   * `compaction_end` flushes them. The wait is re-checked per entry in `deliverParkedPrompt()`,
   * which compaction's own flush reaches too: a command still running must not be overtaken.
   */
  private flushParkedWhenIdle(): void {
    if (this.parkedDuringCompaction.length === 0) return;
    if (this.inner.isStreaming || this.awaitingAgentSettled || this.inner.isCompacting) return;
    this.flushParkedPrompts();
  }

  /**
   * An extension command returned: it no longer occupies the session, so whatever a prompt was
   * held behind (see the prompt case) goes now. Every completion path calls this, the sync
   * dispatch failure included.
   */
  private forgetRunningCommand(commandText: string): void {
    if (!commandText) return;
    const index = this.runningCommands.indexOf(commandText);
    if (index === -1) return;
    this.runningCommands.splice(index, 1);
    this.flushParkedWhenIdle();
  }

  /**
   * Stop 落在「已派发、pi 还没接收」之间时，这条提交不该再有回合。
   *
   * 有守闸的会话（`lib/submit-guard.ts`）里，pi 的 `input` 钩子最后一道会把它拦下，pi 既不记录也
   * 不开回合，按「没有发出」交还输入框；没有守闸的会话（Chat only、子代理）只能等 pi 开跑之后再
   * 停掉——那一轮的用户消息已经写进记录了，所以不当作没发出去。
   */
  private handleStoppedSubmission(
    result: "handled" | "queued" | "started" | undefined,
    epochAtDispatch: number,
    swallowed: boolean,
  ): "swallowed" | "revived" | null {
    if (swallowed) return "swallowed";
    if (result !== "started" || this.stopEpoch === epochAtDispatch) return null;
    void this.inner.abort().catch((error) => {
      console.warn(
        "[pi-web] stopping a prompt revived by Stop failed:",
        error instanceof Error ? error.message : error,
      );
    });
    return "revived";
  }

  private async deliverParkedPrompt(entry: ParkedPrompt): Promise<void> {
    // 与 flush 里的跳过一致：这类行只由用户「移回」取走，任何自动派发都不碰它。
    if (entry.recallOnly) return;
    const releaseAdmission = await this.acquirePromptAdmission();
    // 提交锁无论如何都要还回去：这个函数由 flush 以 `void` 调用，异常逃出去就等于把
    // promptAdmissionTail 永久挂住，之后所有提交都排在它后面。
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseAdmission();
    };
    try {
      entry.delivering = false;
      const index = this.parkedDuringCompaction.indexOf(entry);
      if (index === -1) {
        // Recalled (Recall, Stop) while it waited.
        return;
      }
      let multiSkill: ReturnType<typeof expandMultiSkillCommand>;
      let commandText: string;
      try {
        multiSkill = expandMultiSkillCommand(entry.message, this.inner.resourceLoader?.getSkills().skills ?? []);
      } catch (error) {
        // 这条消息引用的技能文件已不存在或不可读：标为仅等「移回」并结算令牌，
        // 保留取回能力，同时不再挡住排在它后面的「后续」消息或命令。
        console.error("[pi-web] parked prompt skill expansion failed:", error instanceof Error ? error.message : error);
        entry.recallOnly = true;
        this.settleParked(entry);
        this.emit({
          type: "prompt_error",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      try {
        commandText = !multiSkill.expanded && this.isExtensionCommandPrompt(multiSkill.text)
          ? multiSkill.text.trim()
          : "";
        if (this.isSettlingAgentRun()) return;
        if (!commandText && this.runningCommands.length > 0) return;
        if (commandText && entry.streamingBehavior === "followUp" && (this.inner.isStreaming || this.runningCommands.length > 0)) return;
        if (entry.streamingBehavior === "followUp" && this.hasEarlierActiveParkedEntry(index)) return;
        if (this.diskFreshness() !== "current") {
          this.emit({
            type: "prompt_error",
            errorMessage: "会话文件已被外部修改，排队的消息没有发出，可用「移回」取回",
          });
          return;
        }
      } catch (error) {
        console.error("[pi-web] parked prompt delivery check failed:", error instanceof Error ? error.message : error);
        this.emit({
          type: "prompt_error",
          errorMessage: "读取会话文件失败，排队的消息没有发出，可用「移回」取回",
        });
        return;
      }
      this.beginHandoff(index, entry);
      let disposition: "handled" | "queued" | "started" | undefined;
      let failure: unknown;
      let stopped: "swallowed" | "revived" | null = null;
      const stopEpochAtDispatch = this.stopEpoch;
      const guardTicket = this.submitGuard?.begin(stopEpochAtDispatch);
      // A parked follow-up command starts no run; name it while pi runs it, as a directly submitted
      // one is named (see the prompt case).
      const deliveredCommand = commandText;
      try {
        if (deliveredCommand) this.runningCommands.push(deliveredCommand);
        const promptPromise = this.inner.prompt(multiSkill.text, {
          ...(multiSkill.expanded ? { expandPromptTemplates: false } : {}),
          ...(entry.images?.length ? { images: entry.images } : {}),
          source: "rpc",
          streamingBehavior: entry.streamingBehavior ?? "steer",
          preflightResult: (result) => {
            disposition = result;
            if (result === "started") this.trackStartedPrompt(entry.message, entry.images, entry.streamingBehavior);
            if (!guardTicket?.swallowed) this.endHandoff(entry);
            if (result === "started") this.recordModelOnBranch();
            if (guardTicket) this.submitGuard?.end(guardTicket);
            stopped = this.handleStoppedSubmission(result, stopEpochAtDispatch, guardTicket?.swallowed === true);
            release();
          },
        });
        if (deliveredCommand) {
          this.endHandoff(entry);
          release();
        }
        await promptPromise;
        const continuation = this.waitForCompactionContinuation();
        if (continuation) await continuation;
      } catch (error) {
        failure = error;
      }
      if (guardTicket) this.submitGuard?.end(guardTicket);
      this.forgetRunningCommand(deliveredCommand);
      if (failure === undefined && !stopped) this.endHandoff(entry);
      release();
      if (failure !== undefined && disposition === undefined && isCompactionInProgressError(failure)) {
        // Another compaction started first: wait for that one's end.
        this.parkDuringCompaction(entry);
        return;
      }
      if (stopped === "swallowed") {
        entry.recallOnly = true;
        this.settleParked(entry);
        this.parkDuringCompaction(entry);
        this.emit({
          type: "prompt_error",
          errorMessage: "会话已停止，这条消息没有发出，可用「移回」取回",
        });
        return;
      }
      this.settleParked(entry);
      if (failure !== undefined) {
        // Refused unsent: keep it as a queue row for Recall or the next compaction end, as the TUI's restoreQueue().
        if (disposition === undefined) this.parkDuringCompaction(entry);
        this.emit({
          type: "prompt_error",
          errorMessage: failure instanceof Error ? failure.message : String(failure),
        });
      }
      // The client of a plain prompt waits for prompt_done; the delivery that started
      // the run sends it when that run ends, one that joined a run rides that run's.
      if (disposition === "started" || (disposition !== "queued" && entry.streamingBehavior === undefined)) {
        this.emit(this.promptDoneEvent());
      }
    } finally {
      release();
    }
  }

  setForceEmptySystemPrompt(force: boolean): void {
    this.forceEmptySystemPrompt = force;
  }

  beginExtensionBinding(options: ExtensionBindingOptions = {}): void {
    void this.ensureExtensionsBound(options).catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
    await this.waitForStartupModelSwitch();
  }

  /** 后台工作跟随真实绑定生命周期；调用方的等待超时不能终止审批或绑定。 */
  async whenExtensionsBound(): Promise<void> {
    await this.extensionBindingPromise;
    if (this.extensionBindingError !== null) throw this.extensionBindingFailure(this.extensionBindingError);
  }

  /** 登记启动偏好；手动模型和思考选择分别拥有版本，不能让旧后台任务覆盖新选择。 */
  trackStartupModelSwitch(preferences: { provider: string; modelId: string; thinkingLevel?: ThinkingLevel }): void {
    this.startupModelPreferences = {
      ...preferences,
      modelRevision: this.modelChoiceRevision,
      thinkingRevision: this.thinkingChoiceRevision,
    };
    this.startStartupModelSwitch();
  }

  private startStartupModelSwitch(): void {
    if (this.startupModelSwitch || !this.startupModelPreferences) return;
    const preferences = this.startupModelPreferences;
    this.startupModelSwitchError = null;
    const tracked = this.whenExtensionsBound().then(async () => {
      while (this.isAlive() && preferences.modelRevision === this.modelChoiceRevision) {
        try {
          await this.enqueueModelPreference(async () => {
            if (!this.isAlive() || preferences.modelRevision !== this.modelChoiceRevision) return;
            if (this.isRunning()) throw new Error(`Cannot initialize ${preferences.provider}/${preferences.modelId} while the session is running`);
            await this.selectRuntimeModel(preferences.provider, preferences.modelId);
            const level = preferences.thinkingRevision === this.thinkingChoiceRevision
              ? preferences.thinkingLevel
              : this.manualThinkingLevel;
            if (level) this.applyThinkingLevel(level);
          });
          return;
        } catch (error) {
          if (!isModelRuntimeReloadConflict(error)) throw error;
          // 临时重载冲突不写入永久启动错误；原 Promise 保持等待，重载完成后再按版本复核目标。
          console.info("[pi-web] 启动选模等待重载后重试", {
            sessionId: this.sessionId, provider: preferences.provider, modelId: preferences.modelId,
          });
          await this.waitForRuntimeReloads();
        }
      }
    }).catch((error: unknown) => {
      // 手动选模已成功时，旧任务即使随后失败，也不能把错误写回当前有效选择。
      if (!this.isAlive() || preferences.modelRevision !== this.modelChoiceRevision) return;
      this.startupModelSwitchError = error;
      console.error("[pi-web] startup model initialization failed:", error instanceof Error ? error.message : error);
      this.emit({ type: "extensions_error", errorMessage: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      if (this.startupModelSwitch === tracked) {
        this.startupModelSwitch = null;
        if (this.isAlive() && this.startupModelSwitchError === null) this.emitExtensionsBound();
      }
    });
    this.startupModelSwitch = tracked;
  }

  private emitExtensionsBound(): void {
    const model = this.inner.model;
    this.emit({
      type: "extensions_bound",
      model: model ? { provider: model.provider, modelId: model.id } : undefined,
      thinkingLevel: this.inner.agent.state?.thinkingLevel,
    });
  }
  /** 偏好按提交顺序执行；返回原任务抛出错误，队列尾只负责在失败后继续接收操作。 */
  private enqueueModelPreference<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.modelPreferenceQueue.then(operation);
    this.modelPreferenceQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private assertModelPreferenceWritable(): void {
    if (!this.isAlive()) throw new Error("Session is closed");
    if (this.diskFreshness() !== "current") throw new SessionFileConflictError();
    this.resetIdleTimer();
  }

  private async selectRuntimeModel(provider: string, modelId: string): Promise<{ id: string; provider: string }> {
    // As pi's /model, which refreshes before listing: re-read models.json even for a known id,
    // so reselecting a model applies a saved edit of it (#1273). Like the TUI, a failed or
    // timed-out refresh leaves the cached definitions in use.
    await this.inner.modelRuntime.refresh({
      allowNetwork: false,
      providers: [provider],
      signal: AbortSignal.timeout(MODEL_REFRESH_TIMEOUT_MS),
    }).catch(() => undefined);
    this.fastSessionSetting.assertSelectionReady();
    const model = this.inner.modelRuntime.getModel(provider, modelId);
    if (!model) {
      throw this.chatOnly && findDeferredModel(this.inner.modelRuntime as ModelRuntime, provider, modelId)
        ? chatOnlyExtensionModelError(provider, modelId)
        : new Error(`Model not found: ${provider}/${modelId}`);
    }
    this.assertModelPreferenceWritable();
    const previous = this.inner.model;
    // 相同配置无需重设 SDK，手动选择仍由 set_model 核对分支记录。
    if (isDeepStrictEqual(previous, model)) return { id: model.id, provider: model.provider };
    const sameId = previous?.provider === model.provider && previous.id === model.id;
    const thinkingLevel = this.inner.agent.state?.thinkingLevel;
    await this.fastSessionSetting.selectModel(model, sameId ? {
      expectedModel: previous,
      afterSameModelCommit: () => {
        // 在同步提交阶段读取最新档位；鉴权等待中的扩展改档也必须保留。
        // SDK 先改内存再写记录，失败由同一提交范围恢复模型及档位。
        const level = this.inner.agent.state?.thinkingLevel;
        if (level) this.inner.setThinkingLevel(level);
      },
    } : undefined);
    if (!sameId) this.applyModelDefaultThinking(provider, model.id, thinkingLevel);
    updateCachedDefaultModel(this.cwd, { provider: model.provider, modelId: model.id });
    invalidateSessionListCache();
    return { id: model.id, provider: model.provider };
  }

  /**
   * 切到另一个模型后落一次思考强度：settings.json 里给这个模型写死的档位优先（SDK 已经应用），
   * 其次 `enabledModels` 的 `:level` pin、这个模型最近用过的众数，都没有就沿用切换前的档位。
   * 实际档位由 SDK 按目标模型能力限幅。
   */
  private applyModelDefaultThinking(provider: string, modelId: string, previousLevel: string | undefined): void {
    if (this.inner.settingsManager.getModelThinkingLevel(provider, modelId)) return;
    const pin = this.inner.scopedModels?.find(
      (scoped) => scoped.model.provider === provider && scoped.model.id === modelId,
    )?.thinkingLevel;
    const level = pin ?? readThinkingLevelRecommendation(modelId) ?? previousLevel;
    if (level) this.inner.setThinkingLevel(level);
  }

  private applyThinkingLevel(level: string): void {
    this.assertModelPreferenceWritable();
    this.inner.setThinkingLevel(level);
    // 保留 DeepSeek 的 xhigh→max 兼容映射，不接受 SDK 对 xhigh→high 的限幅。
    if (level === "xhigh" && (this.inner.model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
      this.inner.agent.state.thinkingLevel = "xhigh";
    }
    invalidateSessionListCache();
  }

  async waitForStartupModelSwitch(options: { retry?: boolean } = {}): Promise<void> {
    if (options.retry && this.startupModelSwitchError !== null) this.startStartupModelSwitch();
    const task = this.startupModelSwitch;
    // 超时只拒绝本次请求，后台任务继续等待真实审批，不能写入持久初始化错误。
    if (task) await this.waitForInitialization(task, "模型初始化");
    if (this.startupModelSwitchError !== null) throw this.extensionBindingFailure(this.startupModelSwitchError);
  }

  /**
   * The deferred model (#1240) the session still switches to once session_start has run, null
   * once it has. A model picked meanwhile (a session_start dialog may hold the binding, #1678)
   * stands, so there is none; a level picked meanwhile replaces the target's.
   */
  pendingStartupModel(): StartupModelTarget | null {
    const target = this.startupModelPreferences;
    if (!this.startupModelSwitch || !target || target.modelRevision !== this.modelChoiceRevision) return null;
    return {
      provider: target.provider,
      id: target.modelId,
      thinkingLevel: target.thinkingRevision === this.thinkingChoiceRevision ? target.thinkingLevel : this.manualThinkingLevel ?? undefined,
    };
  }

  /** The model and level the session runs on, or will once its deferred switch is made. */
  startupModel(): { model?: { provider: string; id: string }; thinkingLevel?: string } {
    const pending = this.pendingStartupModel();
    const model = pending ?? this.inner.model;
    return {
      ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
      thinkingLevel: pending?.thinkingLevel ?? this.inner.agent.state?.thinkingLevel,
    };
  }

  /**
   * A subagent run prompts the SDK session directly (`lib/subagent-runtime.ts`), past `send()`:
   * wait for session_start first, as a sent prompt does (a resumed child's deferred model is
   * switched to at its end, and one of its dialogs may hold it, #1678), then connect the
   * session's MCP servers. Stop (`abort`) ends the wait as it ends a sent prompt's, and so does
   * `signal`. Resolves whether the run may start.
   */
  async prepareMcpForRun(signal: AbortSignal): Promise<boolean> {
    const mcpHost = this.mcpHost;
    if (this.inner.isStreaming || (!mcpHost && (this.extensionsBound || !this.extensionBindingPromise))) {
      return !signal.aborted;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    const stopped = new Promise<void>((resolve) => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    // Registered before the binding is awaited, so a Stop meanwhile already ends it.
    const waited = (async () => {
      await Promise.race([this.waitForExtensionsBound(), stopped]);
      if (mcpHost && !controller.signal.aborted) await mcpHost.prepareForPrompt(controller.signal);
    })().catch((error: unknown) => {
      console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
    });
    const wait = { controller, done: waited };
    this.mcpPromptWait = wait;
    try {
      await waited;
    } finally {
      signal.removeEventListener("abort", stop);
      if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
    }
    return !controller.signal.aborted;
  }

  private ensureExtensionsBound(options: ExtensionBindingOptions = {}): Promise<void> {
    if (options.forceEmptySystemPrompt) this.forceEmptySystemPrompt = true;
    if (this.extensionsBound) {
        return Promise.resolve();
    }
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: "rpc";
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: "rpc",
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () => {
            this.extensionShutdownRequested = true;
            this.checkExtensionShutdown();
          },
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, "rpc");
      }
      this.readOnlyTools?.refresh();
      await this.restoreShadowSessionSetting();
      await this.enqueueModelPreference(() => this.fastSessionSetting.restoreAfterRuntimeReset());
      this.extensionsBound = true;
      console.log(`[pi-web] session_start dispatched to extensions for session ${this.inner.sessionId}`);
      // 第二阶段只把绑定状态交给前端，不等它结束；完成时用事件解锁发送。
      if (!this.extensionShutdownRequested && !this.startupModelSwitch) this.emitExtensionsBound();
    })().catch((err) => {
      this.extensionBindingError = err;
      this.emit({
        type: "extensions_error",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }).finally(() => {
      this.checkExtensionShutdown();
    });

    return this.extensionBindingPromise;
  }

  /**
   * 等待扩展绑定，但只限制本次命令请求；真实绑定生命周期不受影响。
   * 绑定完成仍会发 extensions_bound，允许后续请求继续使用同一个 runtime。
   */
  private async waitForExtensionsBound(): Promise<void> {
    await this.waitForInitialization(this.whenExtensionsBound(), "扩展初始化");
  }

  /** 请求级期限只作用于等待，不改变任务的生命周期或失败状态。 */
  private async waitForInitialization(task: Promise<void>, label: string): Promise<void> {
    const timeoutMs = EXTENSION_BINDING_WAIT_TIMEOUT_MS;
    if (timeoutMs === 0) {
      try {
        await task;
      } catch (error) {
        throw this.extensionBindingFailure(error);
      }
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label}超过 ${Math.round(timeoutMs / 1000)}s 仍未完成，可等待它完成后重试`));
      }, timeoutMs);
    });
    try {
      // race 已订阅原任务；请求超时后任务若再失败，也不会变成未处理拒绝。
      await Promise.race([task, expired]);
    } catch (error) {
      throw this.extensionBindingFailure(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private extensionBindingFailure(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }

  /** The session's extension commands as pi looks them up: by invocation name, with the extension's path. */
  private extensionCommandCandidates(): McpCommandCandidate[] {
    try {
      return this.inner.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        sourceInfo: command.sourceInfo,
      }));
    } catch {
      // Unreadable: treat the prompt as one that may start a run, as before.
      return [];
    }
  }

  /**
   * Whether pi dispatches this message to an extension command instead of starting a run. Such a
   * prompt is accepted and then runs for as long as the command's handler does (`/review` can take
   * minutes), so it never awaits a run: see the prompt case for the acknowledgement.
   */
  private isExtensionCommandPrompt(message: string): boolean {
    const name = promptCommandName(message);
    return name !== null && this.extensionCommandCandidates().some((command) => command.name === name);
  }

  /**
   * Whether an earlier message still waits in the parked queue. A message submitted now would
   * otherwise take pi's queue directly and be consumed by the running turn before the flush ever
   * delivers those — B answered before A. It joins the queue instead, whose FIFO delivery keeps
   * the submission order. A parked command does not count: pi runs commands the moment they
   * arrive, and `/review cancel` must reach its handler at once.
   * 判定只读停放时记录的 `command`：这里不能展开消息文本——`/skill:` 会同步读技能文件，文件在
   * 等待期间被删掉时会抛错，一条无关的提交也会因此被拒绝（甚至留下未结算的令牌）。
   */
  private hasParkedUserMessage(): boolean {
    // 只等「移回」的行不会自己派发，新提交不必排到它后面。
    return this.parkedDuringCompaction.some((entry) => entry.command !== true && entry.recallOnly !== true);
  }

  /** 回合已停但 `agent_settled` 尚未到达：SDK 可能处于 `_isEmittingAgentSettled`，此时 `prompt()` 只会延迟登记并立刻返回。 */
  private isSettlingAgentRun(): boolean {
    return !this.inner.isStreaming && this.awaitingAgentSettled;
  }

  /** 停放队列里是否仍有待派发（非仅移回）的项。 */
  private hasActiveParkedEntry(): boolean {
    return this.parkedDuringCompaction.some((entry) => entry.recallOnly !== true);
  }

  /** 当前项之前是否仍有未派发（非仅移回）的停放项，供「后续」保持 FIFO 顺序。 */
  private hasEarlierActiveParkedEntry(index: number): boolean {
    for (let i = 0; i < index; i += 1) {
      if (this.parkedDuringCompaction[i]?.recallOnly !== true) return true;
    }
    return false;
  }

  /** Defer out of the extension callback, including session_start, before awaiting binding. */
  private checkExtensionShutdown(): void {
    if (!this.extensionShutdownRequested) return;
    queueMicrotask(() => {
      if (!this.isAlive() || this.isRunning()) return;
      void this.shutdown().catch((error) => {
        console.error("[pi-web] extension-requested shutdown failed:", error);
      });
    });
  }
  /**
   * get_state 不等扩展绑定：第二阶段要立刻交出身份与状态，绑定进度由
   * extensionsInitializing/extensionsError 字段和 extensions_bound 事件表达。
   */
  private shouldWaitForExtensions(type: string): boolean {
    return type === "prompt"
      || type === "steer"
      || type === "follow_up"
      || type === "get_commands"
      || type === "get_argument_completions"
      || type === "set_shadow_mind_enabled"
      || type === "bash";
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
      notifyRunningChange();
    }
  }
  /** 面板要与实际请求一致（只读）：覆盖独立扩展注入与未装扩展时的团队角色兜底注入。 */
  private projectSystemPromptAddon(systemPrompt: string): string {
    const loaded = this.inner.resourceLoader?.getExtensions?.().extensions.some(isSystemPromptAddonExtension) ?? false;
    const membership = findMembershipBySession(this.inner.sessionId);
    return projectEffectiveSystemPromptAddon(systemPrompt, this.inner.sessionId, {
      addonExtensionLoaded: loaded,
      isTeamMember: Boolean(membership),
      teamMemberPrompt: membership?.member.prompt,
    });
  }

  private async restoreShadowSessionSetting(): Promise<void> {
    const result = await restoreShadowSessionSettingSafely(this.shadowSessionSetting);
    if (!result.ok) {
      console.warn(
        `[pi-web] failed to restore Shadow Mind state for session ${this.inner.sessionId}:`,
        result.error instanceof Error ? result.error.message : result.error,
      );
    }
  }

  /** Apply a coding tool selection; `carry` defaults to the tools active now. */
  setActiveToolSelection(toolNames: string[], carry?: readonly string[]): void {
    this.readOnlyTools?.refresh();
    this.inner.setActiveToolsByName(resolveActiveToolNames(this.inner, toolNames, carry ?? this.inner.getActiveToolNames()));
    // A selection carries the tools active before, so Shadow's tools could come back while it is off.
    if (!this.shadowSessionSetting.current) this.syncShadowMindTools(false);
  }

  /**
   * The top-bar Shadow switch also decides whether the model sees pi-shadow-mind's own tools
   * (list_shadows, create_shadow, …): off removes them from the active tools, on adds them back.
   * Nothing is persisted here; the switch's `pi-web-shadow-mind-state` entry is the state, and
   * every path that rebuilds the active tools (start, reload, set_tools, tree navigation)
   * applies it again.
   */
  private syncShadowMindTools(enabled: boolean): void {
    // Chat only declares no tools, and a subagent's tools are fixed by its profile.
    if (this.chatOnly) return;
    if (readSubagentSessionResources(this.inner.sessionManager.getEntries() as unknown as SessionEntry[])) return;
    const shadowTools = new Set(this.inner.getAllTools()
      .filter((tool) => isShadowMindSource((tool as { sourceInfo?: { path?: string; source?: string } }).sourceInfo))
      .map((tool) => tool.name));
    if (shadowTools.size === 0) return;
    const active = this.inner.getActiveToolNames();
    if (enabled) {
      const missing = [...shadowTools].filter((name) => !active.includes(name));
      if (missing.length > 0) this.inner.setActiveToolsByName([...active, ...missing]);
    } else if (active.some((name) => shadowTools.has(name))) {
      this.inner.setActiveToolsByName(active.filter((name) => !shadowTools.has(name)));
    }
  }

  /**
   * pi restores the target branch's loadout from its transcript when it navigates the tree,
   * which can bring back coding tools the pinned preset leaves out and drop codemode, so a
   * normal session applies its selection again when the set changed, and otherwise keeps the
   * order the prompt was in. Chat only declares no tools, and a subagent's tools are fixed by
   * its profile; both keep what pi restored.
   */
  private async navigateTreeKeepingToolSelection(
    targetId: string,
    options: NavigateTreeOptions,
  ): Promise<{ cancelled: boolean }> {
    this.assertNotReplacing();
    this.assertModelPreferenceWritable();
    if (this.navigatingTree) return { cancelled: true };
    const activeBefore = this.inner.getActiveToolNames();
    this.navigatingTree = true;
    const manager = this.inner.sessionManager;
    // session_before_tree and branch summarization can both wait. Recheck at the SDK's
    // synchronous leaf change, before branchWithSummary can append to a stale file.
    const restore: Array<() => void> = [];
    let result;
    try {
      for (const key of ["branch", "branchWithSummary", "resetLeaf"] as const) {
        const original = manager[key];
        if (typeof original !== "function") continue;
        const descriptor = Object.getOwnPropertyDescriptor(manager, key);
        const guarded = (...args: unknown[]) => {
          this.assertModelPreferenceWritable();
          return Reflect.apply(original, manager, args);
        };
        Object.defineProperty(manager, key, { configurable: true, writable: true, value: guarded });
        restore.push(() => {
          if (manager[key] !== guarded) return;
          if (descriptor) Object.defineProperty(manager, key, descriptor);
          else Reflect.deleteProperty(manager, key);
        });
      }
      result = await this.inner.navigateTree(targetId, options);
    } finally {
      for (const reset of restore) reset();
      this.navigatingTree = false;
    }
    if (result.cancelled || this.chatOnly) return { cancelled: result.cancelled };

    const entries = this.inner.sessionManager.getEntries() as unknown as SessionEntry[];
    if (!readSubagentSessionResources(entries)) {
      this.readOnlyTools?.refresh();
      const activeAfter = this.inner.getActiveToolNames();
      const isToolChanged = activeBefore.length !== activeAfter.length
        || activeBefore.some((name) => !activeAfter.includes(name));
      if (isToolChanged) {
        this.setActiveToolSelection(
          readSessionToolSelection(entries) ?? activeAfter,
          [...activeAfter, ...activeBefore.filter((name) => SESSION_TOOL_NAMES.has(name))],
        );
      }
    }
    return { cancelled: false };
  }

  /**
   * When a prompt starts a run, make the branch record the model the session runs on. A
   * `model_change` made on a branch that an edit-and-resend or a tree move then left stays
   * on that dead branch, and a side chat or a reopened session reads the model from the
   * branch's latest `model_change` (#1715). Called from pi's `preflightResult("started")`,
   * right before pi's own `_recordSelection()`, which records only virtual selections
   * because its resume also reads the latest response's model, which pi-web does not.
   */
  private recordModelOnBranch(): void {
    const model = this.inner.model;
    if (!model) return;
    const manager = this.inner.sessionManager;
    if (typeof manager.getBranch !== "function") return;
    const recorded = getLatestModelChange(manager.getBranch() as unknown as SessionEntry[]);
    if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
    manager.appendModelChange(model.provider, model.id);
  }

  /** The first prompt names a side chat that still has the name it started with. */
  private nameSideChat(message: unknown): void {
    if (this.inner.sessionManager.getSessionName() !== SIDE_SESSION_NAME || typeof message !== "string") return;
    const name = sideChatNameFrom(message);
    if (!name) return;
    this.inner.setSessionName(name);
    invalidateSessionListCache();
  }

  /** A copy of a side chat would be read as one, or show its parent's history as a new session. */
  private refuseForkOfSideChat(): void {
    if (hasSideMetadata(this.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("A side chat cannot be forked");
    }
  }

  private emit(event: AgentEvent): void {
    if (event.type === "extension_error" && event.event === "session_start" && this.startupNotices && !this.extensionsBound) {
      const message = extensionErrorMessage(event.extensionPath, String(event.error));
      console.warn(`[pi-web] session ${this.sessionId}: ${message}`);
      this.notifyIssue({ type: "error", message });
      return;
    }
    if (
      event.type === "tool_execution_start"
      && event.toolName === "ask_user_question"
      && typeof event.toolCallId === "string"
    ) {
      this.activeAskToolStarts.set(event.toolCallId, event);
    } else if (
      event.type === "tool_execution_end"
      && event.toolName === "ask_user_question"
      && typeof event.toolCallId === "string"
    ) {
      this.activeAskToolStarts.delete(event.toolCallId);
    }
    // 固定本次派发快照；单个 SSE 监听器异常不能打断其余客户端或 prompt 收尾。
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error("[pi-web] session event listener failed:", error instanceof Error ? error.message : error);
      }
    }
    // 子代理的交互仍交给自己的会话窗口，不能再通过全局通知流弹窗。
    if (!this.subagentSession) publishAttentionEvent(this.sessionId, event);
  }

  /**
   * Stop's forced shutdown is for what it stopped: the run (a pending prompt, streaming,
   * compacting), with `abort_bash` the `!` command too. Once that is idle, a healthy command
   * beside it keeps the normal idle timer, which leases move.
   */
  private releaseForcedShutdownOnceStopped(): void {
    // 只有 Stop 要停的工作扣着强制关闭。按令牌归属扣掉暂存项与正在跑的扩展命令：两者都不是
    // 被停掉的工作，否则一条排在长命令后面的消息会一直扣着强制关闭，命令到期仍未返回时会话
    // 被直接销毁，导致待发消息无法继续派发。只减真正占着令牌的暂存项
    // （`parkedPromptTokens`）：失败后重新入队的旧行已经结算，不能再抵消一条卡在预检的提交。
    const waitingOnCommands = this.parkedPromptTokens.size + this.runningCommands.length;
    const stoppedWorkRunning = this.pendingPrompts.size > waitingOnCommands
      || this.inner.isStreaming || this.inner.isCompacting
      || (this.forceShutdownCoversShell && this.shellRunning);
    if (this._alive && stoppedWorkRunning) return;
    this.forceShutdownOnIdle = false;
    this.forceShutdownCoversShell = false;
  }

  private resetIdleTimer(): void {
    if (!this._alive) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleDeadlineAt = null;
      return;
    }
    this.releaseForcedShutdownOnceStopped();
    // A stuck user reloads, reopens the session or presses Stop again, and
    // each of those commands lands here. Moving the forced deadline for them
    // would keep a run that Stop cannot unwind alive indefinitely.
    if (this.forceShutdownOnIdle && this.forcedIdleTimerArmed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // A resolved timeout of 0 disables idle shutdown, but a run that Stop could
    // not unwind is still reaped after the default delay; otherwise it stays
    // running until the server restarts (#656).
    let sessionFileBytes = 0;
    if (SESSION_IDLE_TIMEOUT_MS > 0 && !this.forceShutdownOnIdle && this.sessionFile) {
      try {
        sessionFileBytes = statSync(this.sessionFile).size;
      } catch {
        sessionFileBytes = 0;
      }
    }
    const timeoutMs = SESSION_IDLE_TIMEOUT_MS > 0
      ? (this.forceShutdownOnIdle
          ? SESSION_IDLE_TIMEOUT_MS
          : resolveEffectiveIdleTimeoutMs(SESSION_IDLE_TIMEOUT_MS, sessionFileBytes))
      : (this.forceShutdownOnIdle ? DEFAULT_SESSION_IDLE_TIMEOUT_MS : 0);
    this.idleTimeoutMs = timeoutMs;
    this.forcedIdleTimerArmed = timeoutMs !== 0 && this.forceShutdownOnIdle;
    this.idleLastResetAt = Date.now();
    if (timeoutMs === 0) {
      this.idleDeadlineAt = null;
      return;
    }
    this.idleDeadlineAt = this.idleLastResetAt + timeoutMs;
    this.idleTimer = setTimeout(() => {
      this.idleDeadlineAt = null;
      // A subagent run that waits for a slot (or its MCP servers) holds this SDK session and will
      // prompt it: disposing it now would leave that run on a dead session that records nothing (#1590).
      if (!this.forceShutdownOnIdle && (this.isRunning() || this.hasRecallOnlyParkedPrompts()
        || getLiveSubagentStatus(this.sessionId) !== undefined || hasActiveSessionLivenessProvider({
        sessionId: this.sessionId,
        sessionFile: this.sessionFile || undefined,
      }))) {
        this.resetIdleTimer();
        return;
      }
      void this.shutdown().catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, timeoutMs);
  }

  private persistPendingSession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    if (!writeUnflushedSession(manager, sessionFile)) return;

    // 让 SDK 通过公开入口认领刚写入的会话，后续追加不再依赖内部 flushed 标记。
    manager.setSessionFile(sessionFile);
    cacheSessionPath(this.inner.sessionId, sessionFile);
    invalidateSessionListCache();
  }

  onEvent(listener: EventListener): () => void {
    if (this.replacedBy) {
      listener({ type: "session_replaced", sessionId: this.sessionId, newSessionId: this.replacedBy.id });
      return () => {};
    }
    if (this.extensionShutdownComplete) {
      listener({ type: "session_ended", sessionId: this.sessionId });
      return () => {};
    }
    this.listeners.add(listener);
    // 重连后的第一个队列事件必须送达新订阅者。
    this.lastBroadcastQueue = undefined;
    // ask 问卷必须先于逐题 UI 请求重放。
    for (const event of this.activeAskToolStarts.values()) listener(event);
    for (const event of this.pendingUiRequests.values()) listener(event);
    const now = performance.now();
    for (const [toolCallId, { start, update, startedAt }] of this.activeToolEvents) {
      if (!this.activeAskToolStarts.has(toolCallId)) {
        listener({ ...start, elapsedMs: Math.max(0, Math.round(Number(start.elapsedMs ?? 0) + now - startedAt)) });
      }
      if (update) listener(sessionToolTimings(this.inner.sessionManager)?.observe(update) ?? update);
    }
    for (const event of this.completedToolEvents.values()) listener(event);
    for (const event of this.startupNotices ?? []) listener(event);
    if (this.pendingRecallNotice) listener(this.pendingRecallNotice);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.lastBroadcastQueue = undefined;
    };
  }

  /** 向当前会话的 SSE 订阅者广播应用级事件。 */
  emitEvent(event: AgentEvent): void {
    if (!this._alive) return;
    this.emit(event);
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  /**
   * Resolves `true` once the SDK session is disposed, or `false` after `timeoutMs`:
   * session_shutdown hooks are bounded, but a dispose() may still not return.
   */
  waitUntilDisposed(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([this.disposed.then(() => true), timedOut]).finally(() => clearTimeout(timer));
  }

  private async withSessionReplacement<T>(
    replacement: "fork" | "clone",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.sessionReplacement) throw new Error("Session is already being copied");
    this.sessionReplacement = replacement;
    try {
      return await operation();
    } finally {
      if (this._alive) this.sessionReplacement = null;
    }
  }

  private isSessionRunningForReplacement(): boolean {
    return this.shellRunning
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.pendingPrompts.active;
  }

  private async shutdownAfterSessionReplacement(replacement: "fork" | "clone" | "new"): Promise<void> {
    try {
      await this.shutdown();
    } catch (error) {
      console.error(
        `[pi-web] ${replacement} succeeded, but source session shutdown failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  private async acquirePromptAdmission(): Promise<() => void> {
    const previous = this.promptAdmissionTail;
    let release!: () => void;
    this.promptAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  private assertNotReplacing(): void {
    if (this.openingSession || this.replacedBy) throw new Error("Session is being replaced");
  }

  async send(command: Record<string, unknown>, diagnostics?: RequestDiagnostics, firstPrompt?: ParkedPrompt): Promise<unknown> {
    const type = command.type as string;
    const mutation = !canRunWithExternalSessionChange(type) && type !== "extension_ui_response";
    if (mutation) this.assertNotReplacing();
    // Prompts are tracked through their own admission and command queues, beyond the POST.
    const track = mutation && type !== "prompt" && type !== "steer" && type !== "follow_up";
    if (track) this.activeMutations++;
    try {
      return await this.dispatchCommand(command, diagnostics, firstPrompt);
    } finally {
      if (track) this.activeMutations--;
    }
  }

  private async dispatchCommand(command: Record<string, unknown>, diagnostics?: RequestDiagnostics, firstPrompt?: ParkedPrompt): Promise<unknown> {
    // `steer` / `follow_up` 就是带 `streamingBehavior` 的提示，在入口一次归一：每条提交只做一次
    // 启动等待、只经过一个提交锁入口。递归回 `send()` 会让它多等一次扩展绑定与模型初始化，
    // 后到的普通提示反而先拿到锁（流式回合里 B 会插到先提交的 A 前面）。
    if (command.type === "steer" || command.type === "follow_up") {
      command = {
        type: "prompt",
        message: command.message,
        ...(command.images ? { images: command.images } : {}),
        streamingBehavior: command.type === "steer" ? "steer" : "followUp",
      };
    }
    const type = command.type as string;
    // 这条提交到达时的停表值：启动等待、提交锁等待期间发生的 Stop 都发生在它之后，这条消息就不该再发。
    const stopEpochAtArrival = this.stopEpoch;
    // A status read (the chat's reconciliation, every few seconds while it runs) would hide the
    // last command that did something; it never resets the idle timer either.
    if (type !== "get_state") {
      this.resetIdleTimer();
      this.lastCommandType = typeof type === "string" ? type : null;
      this.lastCommandAt = Date.now();
    }
    if (type === "bash" && this.preparingPrompts > 0 && !this.inner.isStreaming) {
      throw new Error("Cannot run a shell command while the session is busy");
    }
    const waitsForPromptStartup = type === "prompt";
    if (waitsForPromptStartup) this.preparingPrompts += 1;
    try {
      if (this.shouldWaitForExtensions(type)) {
        diagnostics?.stage("extension_binding");
        await this.waitForExtensionsBound();
        diagnostics?.stage("startup_model");
        await this.waitForStartupModelSwitch();
      }
    } finally {
      if (waitsForPromptStartup) this.preparingPrompts -= 1;
    }
    // 扩展初始化可能跨越外部写入；实际 dispatch 前再次校验。
    diagnostics?.stage("dispatch_disk_freshness");
    if (!canRunWithExternalSessionChange(type) && this.diskFreshness() !== "current") {
      throw new SessionFileConflictError();
    }

    if (type === "prompt" || type === "steer" || type === "follow_up") {
      const imageError = validateAgentImages(command.images);
      if (imageError) throw new Error(imageError);
    }

    // 项目目录在 pi-web 之外被删除时会话仍可浏览，但运行只会让工具失败（write 还会重建目录）。
    // pi CLI 同样不会恢复这类会话；与 /api/agent/new 一样拒绝。带类型错误，路由据此在输入框提示目录（#1422）。
    if (type === "prompt" && !existsSync(this.cwd)) {
      throw cwdMissingError(this.cwd);
    }

    switch (type) {
      case "prompt": {
        // Serialize only admission. Once the preceding prompt has either
        // passed or failed preflight, the SDK can atomically decide whether
        // this submission starts a run or joins its streaming queue.
        diagnostics?.stage("admission_lock");
        // 等锁、展开引用时还没有 pendingPrompts 令牌。到预检结束前都不能让 ! 命令插队。
        this.preparingPrompts += 1;
        let releaseAdmission: (() => void) | undefined;
        try {
          releaseAdmission = await this.acquirePromptAdmission();
          this.assertNotReplacing();
          // Stop 落在等待期间（启动、提交锁）时，这条提交是 Stop 之前发的，不该再当作新提交开一轮：
          // 否则它会在旧回合结束、锁释放后才读到新代次，被正常接收并发出去。
          if (this.stopEpoch !== stopEpochAtArrival) {
            throw new StoppedBeforeDispatchError();
          }
          const shadowToggle = typeof command.message === "string" ? parseShadowMindToggleCommand(command.message) : null;
          if (shadowToggle !== null) {
            return { kind: "shadow-setting", enabled: await this.shadowSessionSetting.setEnabled(shadowToggle) };
          }
          // The composer's # session references (`[title](#session:uuid)`) expand
          // here, once: the model, a parked prompt and the transcript all see the
          // same expanded content (lib/session-reference.ts). Protected tokens
          // (inside code or escaped) stay as text. After admission, so a prompt
          // whose referenced file is still being read is never overtaken by one
          // sent after it; inside the try, so a failed read releases admission.
          diagnostics?.stage("session_references");
          const promptMessage = await expandSessionReferences(
            command.message as string,
            (id, maxChars) => resolveSessionReferenceForSend(
              id,
              {
                openSessionManager,
                // A cached path can outlive its file: opening it would quote an
                // empty new session instead of saying the file is gone.
                resolveSessionPath: async (id) => {
                  const filePath = await resolveSessionPath(id);
                  return filePath && existsSync(filePath) ? filePath : null;
                },
                // The block's tooltip reads this, so it matches the sidebar's own
                // "last changed" for the same session.
                modifiedAt: async (filePath) => statSync(filePath).mtime.toISOString(),
              },
              maxChars,
            ),
          );
          // A steer or follow-up joins the run beside a `!` command, as pi's TUI
          // queues it; only a prompt that would start a run waits for the command.
          if (this.shellRunning && !(command.streamingBehavior && this.inner.isStreaming)) {
            throw new Error("Cannot send a prompt while a shell command is running");
          }
          if (this.sideChat) this.nameSideChat(command.message);
          const model = this.inner.model;
          if (this.chatOnlyExtensionModel && !(model && this.inner.modelRuntime.getModel(model.provider, model.id))) {
            throw chatOnlyExtensionModelError(this.chatOnlyExtensionModel.provider, this.chatOnlyExtensionModel.id);
          }
          this.renewExtensionUiStop();
          const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
          const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
          let preflightAccepted = false;
          let preflightSettled = false;
          let promptSettled = false;
          // A prompt parked behind compaction is answered with `{ queued: true }`:
          // the message is not a sent one yet.
          let parked = false;
          let acceptPreflight!: () => void;
          let rejectPreflight!: (error: unknown) => void;
          const preflight = new Promise<void>((resolve, reject) => {
            // Acceptance owes no completion: only a run does, and its agent_start says so.
            // An extension command pi handles, or input an extension swallows, starts
            // none, and a run the command starts itself may begin after this (#1345).
            acceptPreflight = () => {
              preflightAccepted = true;
              if (preflightSettled) return;
              preflightSettled = true;
              resolve();
            };
            rejectPreflight = (error) => {
              if (preflightSettled) return;
              preflightSettled = true;
              reject(error);
            };
          });
          // A replacement can begin while session references are resolving.
          this.assertNotReplacing();
          const promptToken = this.pendingPrompts.begin();
          notifyRunningChange();
          const finishPrompt = () => {
            if (promptSettled) return;
            promptSettled = true;
            this.pendingPrompts.finish(promptToken);
            invalidateSessionListCache();
            notifyRunningChange();
            this.resetIdleTimer();
          };

          // A prompt that may start a run first connects the session's MCP servers and
          // waits for the ones still connecting. The SDK runs before_agent_start before a
          // run has an abort signal, so Stop is honoured here: it ends the wait, and the
          // message is rejected unsent, which returns it to the composer. pi runs an
          // extension command before anything else and starts no run for it: another
          // extension's command skips this, and the built-in `/mcp`, which acts on the
          // registered servers, registers them without waiting (`mcpPromptPreparation()`).
          const mcpPreparation = this.mcpHost && !this.inner.isStreaming
            ? mcpPromptPreparation(typeof command.message === "string" ? command.message : "", this.extensionCommandCandidates())
            : "none";
          if (this.mcpHost && mcpPreparation !== "none") {
            diagnostics?.stage("mcp_preparation");
            const controller = new AbortController();
            const waited = this.mcpHost.prepareForPrompt(controller.signal, { wait: mcpPreparation === "wait" })
              .catch((error: unknown) => {
                console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
              })
              .then(() => {
                if (!controller.signal.aborted) return;
                finishPrompt();
                // 只有 Stop 会中止这个等待：按「没有发出」退回，首条消息因此也会被标成只等「移回」。
                throw new StoppedBeforeDispatchError(MCP_WAIT_STOPPED_MESSAGE);
              });
            const wait = { controller, done: waited.then(() => undefined, () => undefined) };
            this.mcpPromptWait = wait;
            try {
              await waited;
            } finally {
              if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
            }
          }
          this.autoContinueCount = 0;
          this.lastAutoContinuedToolCallId = null;
          const loadedSkills = this.inner.resourceLoader?.getSkills().skills ?? [];
          // 派发前的异常（例如 `/skill:` 引用的文件在等待期间被删掉）必须结算提交名额，
          // 否则这条令牌会一直挂着：`pendingPrompts` 不清、会话永远算「运行中」。
          let multiSkill: ReturnType<typeof expandMultiSkillCommand>;
          let commandText: string;
          let dispatchesCommand: boolean;
          try {
            this.assertNotReplacing();
            multiSkill = expandMultiSkillCommand(promptMessage, loadedSkills);
            // pi runs an extension command before anything else and starts no run, then calls back
            // only once its handler returns. Waiting for that acknowledgement would hold the POST,
            // and this admission, for the command's whole lifetime (`/review` runs for minutes), so
            // every later submission — a message answered in its own run, another command — waited
            // for it. A dispatch to a registered command is the acceptance itself.
            dispatchesCommand = !multiSkill.expanded && this.isExtensionCommandPrompt(multiSkill.text);
            commandText = dispatchesCommand ? multiSkill.text.trim() : "";
            if (this.stopEpoch !== stopEpochAtArrival) throw new StoppedBeforeDispatchError();
            if (commandText && streamingBehavior === "followUp" && (this.inner.isStreaming || this.awaitingAgentSettled || this.runningCommands.length > 0 || this.hasActiveParkedEntry())) {
              this.parkDuringCompaction({
                message: promptMessage,
                images: promptImages,
                streamingBehavior: "followUp",
                command: true,
                token: promptToken,
                settle: finishPrompt,
              });
              if (this.runningCommands.length === 0) this.flushParkedWhenIdle();
              return { queued: true };
            }
            if (commandText && this.isSettlingAgentRun()) {
              this.parkDuringCompaction({
                message: promptMessage,
                images: promptImages,
                streamingBehavior,
                command: true,
                token: promptToken,
                settle: finishPrompt,
              }, { beforeFollowUp: true });
              return { queued: true };
            }
            if (!commandText
              && (this.runningCommands.length > 0
                || this.isSettlingAgentRun()
                || (streamingBehavior === "followUp" && this.hasActiveParkedEntry())
                || ((this.inner.isStreaming || this.awaitingAgentSettled) && this.hasParkedUserMessage()))) {
              this.parkDuringCompaction({
                message: promptMessage,
                images: promptImages,
                streamingBehavior,
                command: false,
                token: promptToken,
                settle: finishPrompt,
              }, { beforeFollowUp: this.isSettlingAgentRun() && streamingBehavior !== "followUp" });
              if (this.runningCommands.length === 0) this.flushParkedWhenIdle();
              return { queued: true };
            }
          } catch (error) {
            finishPrompt();
            throw error;
          }
          // A new prompt, not one queued into a run: what an earlier run's Stop said is over.
          // Not at acceptance: pi accepts a command that awaits a run of its own after that
          // run settled, and the run's Stop must still keep its push and chime away.
          if (!streamingBehavior) this.lastRunAborted = false;
          // Which extension command is running (for the composer's label and for Stop, which cannot
          // interrupt one): recorded around the dispatch and cleared when the handler returns.
          if (commandText) this.runningCommands.push(commandText);
          const forgetCommand = () => this.forgetRunningCommand(commandText);
          let prompt: Promise<void>;
          let stopSwallowed = false;
          const stopEpochAtDispatch = this.stopEpoch;
          const guardTicket = this.submitGuard?.begin(stopEpochAtDispatch);
          diagnostics?.stage("sdk_preflight");
          try {
            prompt = this.inner.prompt(multiSkill.text, {
              ...(multiSkill.expanded ? { expandPromptTemplates: false } : {}),
              ...(promptImages?.length ? { images: promptImages } : {}),
              streamingBehavior: streamingBehavior ?? "followUp",
              source: "rpc",
              // Match pi's RPC contract: acknowledge only after synchronous prompt
              // validation and extension preflight have accepted the submission.
              // Every disposition (handled, queued, started) is an acceptance; a
              // rejected prompt never calls this and rejects `prompt` instead. The one
              // exception is a submission Stop voided before pi took it: the guard
              // swallows it (handled) and the POST is rejected as unsent.
              preflightResult: (result) => {
                if (result === "started") {
                  this.recordModelOnBranch();
                  // 首发也经过这里。把交接中的原文转给正在启动的回合，一次写盘，不留空窗。
                  if (firstPrompt) this.handingOff.delete(firstPrompt);
                  this.trackStartedPrompt(command.message as string, promptImages, streamingBehavior);
                  this.savePendingMessages();
                }
                if (guardTicket) this.submitGuard?.end(guardTicket);
                // Stop 落在这条提交「已派发、pi 还没接收」之间：pi 的预检在回合停下后才继续，
                // 它看到会话已空闲，会为这条消息另起一轮。守闸把它拦在入队/开跑之前，那它就
                // 算没发出去（交还输入框）；拦不住时停掉已经开始的这一轮。
                const stopped = this.handleStoppedSubmission(
                  result,
                  stopEpochAtDispatch,
                  guardTicket?.swallowed === true,
                );
                if (stopped === "swallowed") {
                  stopSwallowed = true;
                  rejectPreflight(new StoppedBeforeDispatchError());
                  finishPrompt();
                  return;
                }
                acceptPreflight();
              },
            });
          } catch (error) {
            if (guardTicket) this.submitGuard?.end(guardTicket);
            forgetCommand();
            finishPrompt();
            throw error;
          }
          if (dispatchesCommand) acceptPreflight();

          void prompt.then(async () => {
            // Compatibility fallback if a future SDK resolves without invoking
            // the internal callback. This waits for the run, but never acks early.
            acceptPreflight();
            forgetCommand();
            const continuation = this.waitForCompactionContinuation();
            if (continuation) await continuation;
            finishPrompt();
            if (!streamingBehavior && !stopSwallowed) this.emit(this.promptDoneEvent());
            this.checkExtensionShutdown();
          }, (error) => {
            if (guardTicket) this.submitGuard?.end(guardTicket);
            forgetCommand();
            // pi's SDK refuses prompts while a manual compaction runs. Park the
            // submission and flush it at compaction end (the TUI's
            // compactionQueuedMessages). An extension command typed meanwhile
            // still runs: the SDK executes commands before it refuses. The parked
            // prompt keeps this admission's count outstanding until it settles,
            // so the wrapper cannot idle out from under it.
            if (!preflightAccepted && isCompactionInProgressError(error)) {
              this.parkDuringCompaction({
                message: promptMessage,
                images: promptImages,
                streamingBehavior,
                command: Boolean(commandText),
                token: promptToken,
                settle: finishPrompt,
              });
              parked = true;
              acceptPreflight();
              // The refusal can land after that compaction's end already flushed.
              if (!this.inner.isCompacting) this.flushParkedPrompts();
              return;
            }
            rejectPreflight(error);
            finishPrompt();
            invalidateSessionListCache();
            // A preflight rejection is returned by the POST itself. Only an
            // unexpected failure after acceptance needs the asynchronous event.
            if (preflightAccepted) {
              this.emit({
                type: "prompt_error",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior) this.emit(this.promptDoneEvent());
              this.checkExtensionShutdown();
            }
          }).catch((error) => {
            console.error(
              "[pi-web] prompt completion handler failed:",
              error instanceof Error ? error.message : error,
            );
          });

          await preflight;
          return parked ? { queued: true } : null;
        } finally {
          this.preparingPrompts -= 1;
          releaseAdmission?.();
        }
      }

      case "abort": {
        if (this.aborting) return null;
        // pi gives an extension command no abort signal (`ctx.signal` exists only during a run and
        // `agent.abort()` never reaches a handler), so nothing here can stop one. Say so instead of
        // returning a no-op that looks like a stop: the composer names the command and points at its
        // own cancel entry (`/review cancel`). A run, a compaction or a shell command still stops.
        if (!this.inner.isStreaming && !this.inner.isCompacting && !this.shellRunning
          && this.runningCommands.length > 0 && !this.hasBlockingUiRequest()) {
          // 命令停不了，但排队等它的消息可以交还输入框：说了「停」之后它们不该再发出去。
          // 命令自己的执行不受影响，所以不设置 aborting、不关挂起的弹窗。内部中止
          // （abortForUiFailure）拿不到返回值，不能替它清空，消息留在队列里。
          // 还没入队的两条也一并作废：更新代次让等提交锁的提交被退回，放掉正等 MCP 连接的那条
          // （它已经过了代次检查，只能中止等待），否则命令结束、连接就绪后它们会自己发出去。
          if (command.keepQueue !== true) {
            this.stopEpoch += 1;
            // 用户要求停：重启后不该再自动续跑这个会话（这里没有回合，清的是可能残留的标记）。
            markSessionRunSettled(this.sessionId);
            // 标记可能已经被一次恢复认领走了（删的是文件里的记录），所以还要推进 Stop 代次，
            // 让那条正在等初始化的恢复消息在投递前失效。
            noteSessionStopped(this.sessionId);
            this.submitGuard?.cancelInFlight();
            if (this.mcpPromptWait) {
              const wait = this.mcpPromptWait;
              wait.controller.abort();
              await wait.done;
            }
          }
          const recalled: RecalledPrompts = command.keepQueue === true
            ? { steering: [], followUp: [] }
            : this.recallParkedPrompts();
          if (command.keepQueue === "recallOnly") {
            this.keepForRecall(recalled);
            return { blockedByCommands: [...this.runningCommands], steering: [], followUp: [] };
          }
          return {
            blockedByCommands: [...this.runningCommands],
            steering: recalled.steering,
            followUp: recalled.followUp,
          };
        }
        this.stopEpoch += 1;
        // 用户说了「停」，取消意图立刻落盘：工具或扩展不响应中止时 `inner.abort()` 会一直等着，
        // `agent_settled` 也就一直不来；只靠它清标记的话，这期间重启会把用户已经取消的任务重新唤醒。
        // 同时挡住这段时间里迟到的 agent_start（同一轮重试），免得标记又被写回去。
        if (command.keepQueue !== true) {
          // 抑制只跟「被取消的 agent 回合」绑定：手动压缩、`!` 命令这类停止没有 agent 回合，
          // 也就不会有迟到的 agent_start 要挡，而它又不产生 agent_settled 去复位——
          // 标志留着会把这个会话之后正常提问的标记一起挡掉。
          this.stopRequested = this.inner.isStreaming || this.awaitingAgentSettled;
          markSessionRunSettled(this.sessionId);
          noteSessionStopped(this.sessionId);
        }
        // 仍在 pi 手里的那条提交（卡在异步 input 钩子里）不在任何队列，只有守闸能拦住它。
        this.submitGuard?.cancelInFlight();
        this.aborting = true;
        this.forceShutdownOnIdle = true;
        this.resetIdleTimer();
        clearAttentionSession(this.sessionId);
        // Stop ends the compaction, whose end would send the parked prompts:
        // they go back to the composer instead, as the TUI's abort restores
        // queued messages to the editor. An internal abort (`abortForUiFailure`)
        // discards the return value, so it must leave them queued.
        const recalled: RecalledPrompts = command.keepQueue === true
          ? { steering: [], followUp: [] }
          : this.recallParkedPrompts();
        const wakes = command.keepQueue === true ? [] : this.takeQueuedWakeMessages();
        // 先取走仍在 SDK 队列里的消息，避免 agent 在 abort 到达前取走下一批 steering。
        const beforeStop = command.keepQueue === true ? { steering: [], followUp: [] } : this.recallSdkQueueAfterStop(false);
        if (command.keepQueue === "recallOnly") this.keepForRecall(beforeStop, recalled);
        try {
          // Stop 必须先打断等待用户输入的扩展命令，否则 SDK 会一直等待 idle。
          this.extensionUiAbortController.abort(new DOMException("Extension UI cancelled by Stop", "AbortError"));
          if (this.mcpPromptWait) {
            const wait = this.mcpPromptWait;
            wait.controller.abort();
            await wait.done;
          }
          this.activeAskToolStarts.clear();
          await this.withFinalRunningNotification(() => this.inner.abort());
          // pi 在 Stop 后不再消费自己的队列，留着的消息既发不出去，也会随 Stop 触发的
          // 空闲关闭丢失。等运行停下再移回，避免和 agent loop 抢同一批消息。内部中止的
          // 调用方拿不到返回值，不能替它清空。
          const sdkQueue: RecalledPrompts = command.keepQueue === true
            ? { steering: [], followUp: [] }
            : this.recallSdkQueueAfterStop();
          this.keepWakeMessages(wakes, "stop");
          if (command.keepQueue === "recallOnly") {
            this.keepForRecall(sdkQueue);
            return null;
          }
          const returned: RecalledPrompts = {
            steering: [...beforeStop.steering, ...sdkQueue.steering, ...recalled.steering],
            followUp: [...beforeStop.followUp, ...sdkQueue.followUp, ...recalled.followUp],
          };
          return returned.steering.length || returned.followUp.length ? returned : null;
        } finally {
          this.aborting = false;
          // 兜底复位：settle 已经复位过就不生效；万一某条路径没等到 settle，也不会永久失明。
          this.stopRequested = false;
        }
        return null;
      }

      case "get_state": {
        const model = this.inner.model;
        const contextUsage = this.readContextUsage();
        const queuedMessages = this.mergedQueuedMessages();
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.pendingPrompts.active,
          isBashRunning: this.shellRunning,
          // The extension commands pi is running, by their submitted text: they start no run, so the
          // composer needs this to name what is going on and to point at the command's own cancel.
          runningCommands: [...this.runningCommands],
          isCompacting: this.inner.isCompacting,
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: queuedMessages.steering.length + queuedMessages.followUp.length,
          queuedMessages,
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          // Computed from the live entries on every read, like `GET /api/sessions/[id]`
          // does for a snapshot: the SDK's stats carry no active time, and a panel that
          // kept a snapshot while messages streamed in showed the pre-gap value for the
          // rest of the run, however long it lasted (#1334).
          totalActiveMs: typeof this.inner.sessionManager?.getEntries === "function" ? computeLiveSessionTotalActiveMs(this.inner.sessionManager) : undefined,
          // 平均吐字速度按整条活动分支算（不是前端那一页）：运行中每次读状态都能拿到新值。
          throughput: this.readThroughput(),
          // An exact prompt is projected onto each run by the inline extension. Every other
          // session reports `agent.state.systemPrompt`, which replays the transcript: that is
          // what the model actually saw, including sections a `before_agent_start` handler
          // changed for the run. It stays empty until the first run persists a system message,
          // so a session that has not sent anything yet falls back to the session getter, which
          // renders the prompt from the current options. The getter alone would drop those
          // per-run changes again once the run ends.
          // 系统提示词几乎就是整份回复的大小（几十到几百 KB，含上下文文件、技能与
          // 工具说明）。只有顶栏「系统」面板需要它，读的时候显式带上 includeSystemPrompt：
          // 思考强度偏好、自动压缩开关、状态轮询这些读取不该拖着一整份提示词。
          ...(command.includeSystemPrompt === true
            ? {
                systemPrompt: this.projectSystemPromptAddon(
                  this.exactSystemPrompt?.() ?? (this.inner.agent.state?.systemPrompt || this.inner.systemPrompt || ""),
                ),
              }
            : {}),
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          fastEnabled: this.fastSessionSetting.current,
          fastAvailable: this.fastSessionSetting.available,
          shadowMindEnabled: this.shadowSessionSetting.current,
          shadowMindAvailable: this.shadowSessionSetting.available,
          extensionsInitializing: this.extensionsInitializing,
          extensionsError: this.extensionsError,
          extensionStatuses: this.getExtensionStatuses(),
          extensionWidgets: this.getExtensionWidgets(),
        };
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        return this.enqueueModelPreference(async () => {
          const previous = this.inner.model;
          const selected = await this.selectRuntimeModel(provider, modelId);
          // 旧模型下架时 SDK 可能已回退到用户所选的模型。同身份重选不会走 SDK
          // setModel，必须把用户确认的选择补到当前分支，否则重新打开仍会恢复旧模型。
          if (previous?.provider === selected.provider && previous.id === selected.id) {
            this.assertModelPreferenceWritable();
            this.recordModelOnBranch();
          }
          // 只有成功的手动选择才废弃启动目标；失败不能取消原本仍可完成的初始化。
          this.modelChoiceRevision += 1;
          this.startupModelPreferences = null;
          this.startupModelSwitchError = null;
          return selected;
        });
      }

      case "fork": {
        if (this.shellRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        this.refuseForkOfSideChat();
        const entryId = command.entryId as string;
        const entry = this.inner.sessionManager.getEntry(entryId);
        if (entry && await this.forkCancelledByExtension(entryId, entry.type === "message" && entry.message.role === "assistant" ? "at" : "before")) {
          return { cancelled: true };
        }
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;

        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
        if (!existsSync(currentSessionFile)) throw new Error("Session has not been saved yet");

        // 文件级 Fork 不改变当前 AgentSession，因此原会话生成期间也可复制已落盘历史。
        // 条目与截断点都取自存活 SessionManager：超大会话只复制最后一次压缩之后的历史。
        const entries = sessionManager.getEntries();
        const target = forkLeafFor(entries, entryId);
        const plan = target.leafId ? forkPlanFor(sessionManager.getBranch(target.leafId)) : { cut: null };
        const { newSessionId, newSessionFile } = createForkedSession(currentSessionFile, entryId, { entries, ...plan });
        cacheSessionPath(newSessionId, newSessionFile);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId };
      }

      case "fork_branch": {
        if (this.shellRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        this.refuseForkOfSideChat();
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
        if (!existsSync(currentSessionFile)) throw new Error("Session has not been saved yet");
        const selectedEntry = sessionManager.getEntry(entryId);
        if (selectedEntry?.type !== "message" || selectedEntry.message.role !== "assistant") {
          throw new Error("Only assistant messages can start a quoted branch");
        }
        if (await this.forkCancelledByExtension(entryId, "at")) return { cancelled: true };

        // 使用隔离暂存目录创建文件级分支，不能让 SDK 替换当前会话实例或源文件。
        const entries = sessionManager.getEntries();
        const plan = forkPlanFor(sessionManager.getBranch(entryId));
        const { newSessionId, newSessionFile } = createForkedSession(currentSessionFile, entryId, { entries, ...plan });
        cacheSessionPath(newSessionId, newSessionFile);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId };
      }

      case "clone": {
        if (this.isRunning()) throw new Error("Cannot clone while the session is running");
        this.refuseForkOfSideChat();
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        const leafId = typeof command.leafId === "string" ? command.leafId : sessionManager.getLeafId();
        // 无 assistant 历史时没有可复制的答复，按原生命令契约返回取消。
        if (leafId && !sessionManager.getBranch(leafId).some((entry) => entry.type === "message" && entry.message.role === "assistant")) {
          return { cancelled: true };
        }
        if (!sessionManager.isPersisted() || !currentSessionFile || !existsSync(currentSessionFile) || !leafId) {
          return { cancelled: true };
        }

        if (await this.forkCancelledByExtension(leafId, "at")) return { cancelled: true, byExtension: true };
        const entries = sessionManager.getEntries();
        const plan = forkPlanFor(sessionManager.getBranch(leafId));
        const { newSessionId, newSessionFile } = createClonedSession(currentSessionFile, leafId, { entries, ...plan });
        cacheSessionPath(newSessionId, newSessionFile);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId };
      }

      case "navigate_tree": {
        if (this.shellRunning) {
          throw new Error("Cannot navigate while a shell command is running");
        }
        // pi's navigateTree() asks `session_before_tree` handlers first: an earlier Stop
        // must not close their dialog before it shows. A Stop while it waits still lets the
        // move through (pi moves inside navigateTree() right after the hook); the page shows
        // Stop then only when a prompt was sent while the dialog waited.
        this.renewExtensionUiStop();
        return this.navigateTreeKeepingToolSelection(command.targetId as string, {});
      }

      case "set_thinking_level": {
        const level = command.level as string;
        return this.enqueueModelPreference(async () => {
          this.applyThinkingLevel(level);
          this.thinkingChoiceRevision += 1;
          this.manualThinkingLevel = level;
          return null;
        });
      }

      case "set_shadow_mind_enabled": {
        const enabled = await this.shadowSessionSetting.setEnabled(command.enabled === true);
        return { enabled };
      }

      case "set_fast_enabled": {
        return this.enqueueModelPreference(async () => {
          // 入队后可能等过鉴权/模型刷新；出队时再次验证，不能沿外部已改写的旧分支追加。
          this.assertModelPreferenceWritable();
          const enabled = await this.fastSessionSetting.setEnabled(command.enabled === true);
          return { enabled, available: this.fastSessionSetting.available };
        });
      }

      case "compact": {
        // `session_before_compact` handlers may ask too: an earlier Stop must not close their dialog.
        this.renewExtensionUiStop();
        try {
          return await this.withFinalRunningNotification(() =>
            (this.compactWithoutContinuation ?? this.inner.compact.bind(this.inner))(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        this.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        return {
          ...this.inner.getSessionStats(),
          sessionName: this.inner.sessionManager.getSessionName(),
        };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight. Prompts
        // parked during compaction come back too, as the TUI's clearAllQueues().
        const wakes = this.takeQueuedWakeMessages();
        const cleared = recallAgentMessageQueue(this.inner, this.pendingMessageStore?.forgetRecalled);
        this.keepWakeMessages(wakes, "clear");
        if (this.parkedDuringCompaction.length === 0) {
          this.emitQueueUpdate();
          return cleared;
        }
        const recalled = this.recallParkedPrompts();
        return {
          steering: [...cleared.steering, ...recalled.steering],
          followUp: [...cleared.followUp, ...recalled.followUp],
        };
      }

      case "get_tools": {
        // A hidden tool is withdrawn: pi ignores it when setting the active tools.
        const all: ToolInfo[] = this.inner.getAllTools().filter((t) => t.exposure !== "hidden");
        const active = new Set<string>(this.inner.getActiveToolNames());
        if (command.summary === true) {
          return all.map((tool) => ({ name: tool.name, description: "", active: active.has(tool.name) }));
        }
        // 扩展可能通过 prepareLoadout 改写工具描述。Pi 1.10 的 codemode 列表单独写入系统提示。
        const declared = new Map((this.inner.agent.state?.tools ?? []).map((t) => [t.name, t.description]));
        // Active and callable, but requests leave the declaration out: codemode's "only" mode
        // does this to active `direct` tools. The set is private to pi 0.99's AgentSession.
        const hiddenDeclarations: unknown = Reflect.get(this.inner, "_hiddenDeclarations");
        const hidden = hiddenDeclarations instanceof Set ? hiddenDeclarations : new Set<unknown>();
        return all.map((t) => ({
          ...t,
          description: declared.get(t.name) ?? t.description,
          active: active.has(t.name),
          declarationHidden: hidden.has(t.name),
        }));
      }

      case "get_tool_selection": {
        // 当前分支上钉死的内置工具名单；null 表示没有钉死，跟随 settings.json 的 defaultTools。
        // 按分支读：`get_tools` 的激活集合也跟着分支，两处口径一致，翻到旧分支时不会拿着
        // 后来那条名单显示。`readSessionToolSelection` 取最新一条有效记录，`cleared` 等于没钉死。
        const entries = this.inner.sessionManager.getBranch() as unknown as SessionEntry[];
        return { pinned: readSessionToolSelection(entries) ?? null };
      }

      case "get_argument_completions": {
        const name = command.name;
        const prefix = command.prefix;
        if (typeof name !== "string" || typeof prefix !== "string") {
          throw new Error("name and prefix must be strings");
        }
        const registered = this.inner.extensionRunner.getCommand(name);
        const getCompletions = registered?.getArgumentCompletions;
        return getCompletions ? await getCompletions(prefix) : null;
      }

      case "get_commands": {
        const commands: SlashCommandInfo[] = [];
        for (const registered of this.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of this.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of this.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
      }

      case "set_tools": {
        const toolNames = command.toolNames as string[];
        this.setForceEmptySystemPrompt(toolNames.length === 0);
        this.setActiveToolSelection(toolNames);
            return null;
      }

      case "reload": {
        // A reload invalidates the extension ctx the running turn still holds,
        // and the turn dies at its next extension hook (#1172). pi refuses too.
        if (this.isSessionRunningForReplacement()) {
          throw new Error("Wait for the current response to finish before reloading.");
        }
        if (this.extensionUiAbortController.signal.aborted) {
          this.extensionUiAbortController = new AbortController();
        }
        await this.waitForExtensionsBound();
        const activeToolNames = this.inner.getActiveToolNames();
        await this.reloadRuntime();
        this.reportReloadIssues();
        // pi rebuilds from the tools active before, then extensions adjust them as they start
        // again; carry that result so a tool one switched off during reload stays off.
        this.setActiveToolSelection(activeToolNames);
        if (typeof this.inner.bindExtensions !== "function") {
          this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
        }
        await this.restoreShadowSessionSetting();
        await this.enqueueModelPreference(() => this.fastSessionSetting.restoreAfterRuntimeReset());
        invalidateModelsCache(this.cwd);
        // /reload 会让编辑过的扩展生效；provider 列表使用的 runtime 一并失效。
        invalidateModelRuntimeWithExtensions();
        return { success: true };
      }

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "replay_pending_ui": {
        // 共享 SSE 上游只对第一个订阅者触发服务端的按连接重放；后接入的窗口
        // （或转发到本会话的其他窗口）需要显式请求一次，事件走同一条流广播给所有人。
        for (const event of this.activeAskToolStarts.values()) this.emit(event);
        for (const event of this.pendingUiRequests.values()) this.emit(event);
        for (const [toolCallId, { start, update, startedAt }] of this.activeToolEvents) {
          if (!this.activeAskToolStarts.has(toolCallId)) {
            this.emit({ ...start, elapsedMs: Math.max(0, Math.round(Number(start.elapsedMs ?? 0) + performance.now() - startedAt)) });
          }
          if (update) this.emit(sessionToolTimings(this.inner.sessionManager)?.observe(update) ?? update);
        }
        return null;
      }

      case "extension_ui_response": {
        this.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return null;
      }

      case "extension_ui_input": {
        this.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "bash": {
        if (((this.pendingPrompts.active || this.preparingPrompts > 0) && !this.inner.isStreaming) || this.inner.isCompacting || this.shellRunning) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        const bashCommand = command.command as string;
        const excludeFromContext = command.excludeFromContext === true;
        const { promise: done, resolve: finish } = Promise.withResolvers<void>();
        const pending = { done, cancelled: false };
        this.userBashPending = pending;
        const liveOutput = this.createBashOutputSnapshots(bashCommand);
        const timings = sessionToolTimings(this.inner.sessionManager);
        const shellClock = timings?.beginShell(bashCommand);
        let shellSucceeded = false;
        notifyRunningChange();
        try {
          // pi's TUI and RPC mode ask `user_bash` handlers first: one may run the
          // command itself (a sandbox, a remote host) or hand over how to. A handler
          // that throws has been reported by the runner and runs nothing, as there.
          const hooked = await this.inner.extensionRunner.emitUserBash?.({
            type: "user_bash",
            command: bashCommand,
            excludeFromContext,
            cwd: this.inner.sessionManager.getCwd(),
          }).catch((error: unknown) => {
            // The runner's extension_error is the notice, as pi's TUI shows it once.
            throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: EXTENSION_REPORTED_CODE });
          });
          let result;
          if (hooked?.result) {
            this.inner.recordBashResult?.(bashCommand, hooked.result, { excludeFromContext });
            result = hooked.result;
          } else {
            // 取消可能早于 SDK 创建中止控制器。钩子返回后不能再把已取消的命令交给执行器。
            if (pending.cancelled) return { output: "", cancelled: true, truncated: false };
            result = await this.inner.executeBash(bashCommand, liveOutput.onChunk, {
              excludeFromContext,
              // An extension's operations get what pi gives them: no `env` (its
              // executor's own, a sandbox's). Wrapping them would hand the host's
              // environment and agent bin directory into that sandbox.
              operations: hooked?.operations ?? createProjectCommandBashOperations({
                shellPath: this.inner.settingsManager.getShellPath(),
              }),
            });
          }
          this.persistPendingSession();
          shellSucceeded = true;
          return shellClock && timings ? { ...result, toolTiming: timings.finishShell(shellClock) } : result;
        } finally {
          if (shellClock && timings) { timings.finishShell(shellClock); if (!shellSucceeded) timings.discardShell(shellClock); }
          this.userBashPending = null;
          finish();
          liveOutput.stop();
          // A run that ended while the command went on reports its end now (isRunning() held it).
          this.notifyAgentRunCompleteIfIdle();
          this.resetIdleTimer();
          invalidateSessionListCache();
          notifyRunningChange();
        }
      }

      case "abort_bash": {
        this.forceShutdownOnIdle = true;
        this.forceShutdownCoversShell = true;
        this.resetIdleTimer();
        if (this.userBashPending) this.userBashPending.cancelled = true;
        this.inner.abortBash();
        return null;
      }

      default:
        throw new Error(`Unsupported command: ${type}`);
    }
  }

  /**
   * Once, as closing starts and before extensions hear session_shutdown: the
   * MCP host's own handler runs after every other extension's, and one that
   * never returns would leave its records behind (lib/mcp-host.ts).
   */
  private disposeMcpHost(): void {
    if (this.mcpHostDisposed) return;
    this.mcpHostDisposed = true;
    try {
      this.mcpHost?.dispose();
    } catch (error) {
      console.error("[pi-web] MCP host dispose failed:", error instanceof Error ? error.message : error);
    }
  }

  destroy(): void {
    if (!this._alive) return;
    this._alive = false;
    clearAttentionSession(this.sessionId);
    this.closingAt ??= Date.now();
    this.disposeMcpHost();
    // Tell attached SSE listeners to drop this instance so the browser
    // EventSource errors and reconnects instead of staying OPEN on a dead wrapper.
    if (!this.extensionShutdownRequested) this.emit({ type: "session_shutdown" });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleDeadlineAt = null;
    if (this.inner.isBashRunning) this.inner.abortBash();
    this.unsubscribe?.();
    this.cancelExtensionUi();
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.activeAskToolStarts.clear();
    this.activeToolEvents.clear();
    this.completedToolEvents.clear();
    this.pendingParallelToolCalls.clear();
    this.clearExtensionWidgets(false);

    const finishDispose = () => {
      try {
        this.inner.dispose();
      } finally {
        releaseDisposedSessionMemory(this.inner);
        try {
          this.onDestroyCallback?.();
        } finally {
          if (this.extensionShutdownRequested) {
            this.extensionShutdownComplete = true;
            this.emit({ type: "session_ended", sessionId: this.sessionId });
          }
          // Here rather than in the registry's onDestroy callback, which a replacement swaps out.
          recordSessionClosed(this);
          notifyRunningChange();
          this.resolveDisposed();
        }
      }
    };

    // Always emit session_shutdown before dispose, even when callers skip
    // shutdown() (process exit, direct destroy). Await when possible so
    // extension MCP children can reap before the runner is invalidated.
    if (this.sessionShutdownEmitted) {
      finishDispose();
      return;
    }

    this.sessionShutdownEmitted = true;
    const emit = this.inner.extensionRunner?.emit;
    if (typeof emit !== "function") {
      finishDispose();
      return;
    }

    void this.emitSessionShutdown(emit)
      .catch((error) => {
        console.error(
          "[pi-web] session_shutdown before dispose failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(finishDispose);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;
    // Closing starts before the first await, so a request that arrives while
    // extensions shut down starts a fresh wrapper instead of prompting this one.
    this.closing = true;
    this.closingAt ??= Date.now();

    this.shutdownPromise = (async () => {
      try {
        try {
          // A session_start handler waiting on a dialog would hold the binding as long as nobody
          // answers it, and idle cleanup runs when nobody is there (#1678): it gets the cancelled
          // answer destroy() gives. Whatever else holds the binding gets the hooks' deadline.
          if (this.extensionBindingPromise && !this.extensionsBound) {
            this.cancelExtensionUi();
            if (await this.raceShutdownDeadline(this.waitForExtensionsBound()) === "timeout") {
              console.warn(
                `[pi-web] extensions did not finish session_start for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; shutting it down anyway`,
              );
            }
          }
        } catch (error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            error instanceof Error ? error.message : error,
          );
        }
        // After binding, so the host's session_start has run and finds nothing to record later.
        this.disposeMcpHost();
        if (!this.sessionShutdownEmitted) {
          this.sessionShutdownEmitted = true;
          const emit = this.inner.extensionRunner?.emit;
          if (typeof emit === "function") await this.emitSessionShutdown(emit);
        }
      } finally {
        this.destroy();
      }
    })();
    return this.shutdownPromise;
  }

  /**
   * Gives extensions at most SESSION_SHUTDOWN_DEADLINE_MS to handle
   * session_shutdown, then returns so the SDK session is disposed and
   * unregistered anyway. Closing an MCP connection has no upper bound: it waits
   * for a token refresh in flight and for a stdio child whose daemonized
   * grandchild may never close stdout.
   */
  private async emitSessionShutdown(
    emit: NonNullable<AgentSessionLike["extensionRunner"]["emit"]>,
  ): Promise<void> {
    // A synchronous throw becomes a rejection, and a rejection that arrives
    // after the deadline is still handled by the race.
    const handled = (async () => {
      await emit.call(this.inner.extensionRunner, this.replacedBy
        ? { type: "session_shutdown", reason: "new", targetSessionFile: this.replacedBy.file }
        : { type: "session_shutdown", reason: "quit" });
    })();
    if (await this.raceShutdownDeadline(handled) === "timeout") {
      console.warn(
        `[pi-web] extensions did not finish session_shutdown for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; disposing it anyway`,
      );
    }
  }

  /** `work`, or "timeout" once SESSION_SHUTDOWN_DEADLINE_MS has passed; a later rejection of `work` stays handled. */
  private async raceShutdownDeadline(work: Promise<unknown>): Promise<"done" | "timeout"> {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      deadlineTimer = setTimeout(() => resolve("timeout"), SESSION_SHUTDOWN_DEADLINE_MS);
      // A quitting process must not wait for an extension's cleanup.
      deadlineTimer.unref?.();
    });
    try {
      return await Promise.race([work.then(() => "done" as const), deadline]);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /** Every open extension dialog and custom overlay gets the answer a closed one gets. */
  private cancelExtensionUi(): void {
    for (const pending of Array.from(this.pendingUiResponses.values())) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
  }

  private resolveExtensionUiResponse(response: ExtensionUiResponse): void {
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    pending.resolve(response);
  }

  private getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  private getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values()).filter((widget) => widget.lines.length > 0);
  }

  private nextExtensionWidgetGeneration(key: string): number {
    const generation = (this.extensionWidgetGenerations.get(key) ?? 0) + 1;
    this.extensionWidgetGenerations.set(key, generation);
    return generation;
  }

  private disposeExtensionWidgetComponent(component: unknown): void {
    if (!component || (typeof component !== "object" && typeof component !== "function")) return;
    const dispose = (component as { dispose?: unknown }).dispose;
    if (typeof dispose !== "function") return;
    try {
      dispose.call(component);
    } catch {
      // Ignore dispose errors from extension widgets.
    }
  }

  private setExtensionStatus(key: string, text: string | undefined): void {
    if (text === undefined) this.extensionStatuses.delete(key);
    else this.extensionStatuses.set(key, text);
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setStatus",
      statusKey: key,
      statusText: text,
    } as ExtensionUiRequest as AgentEvent);
  }

  private emitExtensionWidgetClear(key: string): void {
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: key,
      widgetLines: undefined,
      widgetPlacement: undefined,
    } as ExtensionUiRequest as AgentEvent);
  }

  private clearExtensionWidget(key: string, emitClear = true): number {
    const generation = this.nextExtensionWidgetGeneration(key);

    const active = this.activeExtensionWidgets.get(key);
    this.activeExtensionWidgets.delete(key);
    this.extensionWidgets.delete(key);
    if (active) this.disposeExtensionWidgetComponent(active.component);
    if (this.extensionWidgetGenerations.get(key) !== generation) return generation;
    if (emitClear) this.emitExtensionWidgetClear(key);
    return generation;
  }

  private clearExtensionWidgets(emitClear: boolean): void {
    const keys = new Set([
      ...this.extensionWidgets.keys(),
      ...this.activeExtensionWidgets.keys(),
    ]);
    for (const key of keys) this.clearExtensionWidget(key, emitClear);
  }

  private resetExtensionWidgetsForReload(): void {
    this.extensionWidgetsResetting = true;
    try {
      // 所有 widget 均广播现有删除事件，失败重载的客户端不能依赖成功后的快照刷新。
      this.clearExtensionWidgets(true);
    } finally {
      this.extensionWidgetsResetting = false;
    }
  }

  private emitExtensionWidgetError(key: string, error: unknown): void {
    this.emit({
      type: "extension_error",
      extensionPath: `extension-widget:${key}`,
      event: "setWidget",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private failExtensionWidget(
    key: string,
    generation: number,
    error: unknown,
    clearEmitted: boolean,
    component?: unknown,
  ): void {
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }

    const active = this.activeExtensionWidgets.get(key);
    let shouldEmitClear = !clearEmitted;
    if (active?.generation === generation) {
      shouldEmitClear = active.rendered || !active.clearEmitted;
      this.activeExtensionWidgets.delete(key);
      this.disposeExtensionWidgetComponent(active.component);
    } else {
      this.disposeExtensionWidgetComponent(component);
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.emitExtensionWidgetError(key, error);
      return;
    }
    this.extensionWidgets.delete(key);
    if (shouldEmitClear) this.emitExtensionWidgetClear(key);
    this.emitExtensionWidgetError(key, error);
  }

  private renderExtensionWidget(active: ActiveExtensionWidget): void {
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    let lines: unknown;
    try {
      lines = active.component.render(DEFAULT_CUSTOM_UI_COLUMNS);
    } catch (error) {
      this.failExtensionWidget(active.key, active.generation, error, active.clearEmitted);
      return;
    }
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) {
      this.failExtensionWidget(
        active.key,
        active.generation,
        new Error("Extension widget render must return string[]"),
        active.clearEmitted,
      );
      return;
    }
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    const widgetLines = lines as string[];
    this.extensionWidgets.set(active.key, {
      key: active.key,
      lines: widgetLines,
      placement: active.placement,
    });
    active.rendered = true;
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: active.key,
      widgetLines,
      widgetPlacement: active.placement,
    } as ExtensionUiRequest as AgentEvent);
  }

  private setExtensionWidgetFactory(
    key: string,
    factory: ExtensionWidgetFactory,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void {
    const hadPrevious = this.extensionWidgets.has(key) || this.activeExtensionWidgets.has(key);
    const generation = this.clearExtensionWidget(key, hadPrevious);
    if (this.extensionWidgetGenerations.get(key) !== generation) return;
    const tui = createHeadlessCustomUiTui(() => {
      const active = this.activeExtensionWidgets.get(key);
      if (active?.generation === generation) this.renderExtensionWidget(active);
    }, DEFAULT_CUSTOM_UI_COLUMNS);

    let component: unknown;
    try {
      component = factory(tui, extensionUiTheme());
    } catch (error) {
      this.failExtensionWidget(key, generation, error, hadPrevious);
      return;
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }
    if (
      !component
      || (typeof component !== "object" && typeof component !== "function")
      || typeof (component as { render?: unknown }).render !== "function"
    ) {
      this.failExtensionWidget(
        key,
        generation,
        new Error("Extension widget factory must return a component with render(width)"),
        hadPrevious,
        component,
      );
      return;
    }

    const active: ActiveExtensionWidget = {
      key,
      component: component as ExtensionWidgetComponent,
      placement: options?.placement ?? "aboveEditor",
      generation,
      clearEmitted: hadPrevious,
      rendered: false,
    };
    this.activeExtensionWidgets.set(key, active);
    this.renderExtensionWidget(active);
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  private handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: unknown,
    options?: unknown,
  ): Promise<T> {
    if (typeof factory !== "function") return Promise.resolve(undefined as T);
    if (!this._alive) return Promise.reject(closedSessionUiError());
    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve, reject) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        stopSignal.removeEventListener("abort", onStop);
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) {
          this.closeCustomUi(id, value);
        } else {
          finish(value);
        }
      };
      const onStop = () => done(undefined as T);
      stopSignal.addEventListener("abort", onStop, { once: true });

      Promise.resolve()
        .then(() => completed ? undefined : factory(tui, extensionUiTheme(), CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed) {
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // Ignore dispose errors from a component completed before mounting.
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    options: { timeout?: number; signal?: AbortSignal; required?: boolean } = {},
  ): Promise<T> {
    if (!this._alive) return Promise.reject(closedSessionUiError());
    const required = options.required === true;
    const rawTimeout = options.timeout;
    // As pi's TUI (`opts.timeout > 0`, counted down in seconds): only a positive number is a
    // deadline, and a huge one (Infinity, Number.MAX_SAFE_INTEGER) waits for the person.
    const timeout = typeof rawTimeout === "number" && rawTimeout > 0 && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
    const signal = options.signal;
    const stopSignal = this.extensionUiAbortController.signal;
    const abortForUiFailure = (reason: string, reject: (error: Error) => void): void => {
      reject(new Error(`Required user interaction failed: ${reason}`));
      if (required && !this.aborting) {
        void this.send({ type: "abort", keepQueue: true }).catch((error) => {
          console.error(`[pi-web] failed to abort after ask UI failure (${reason}):`, error instanceof Error ? error.message : error);
        });
      }
    };
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);
    if (signal?.aborted) {
      if (required) return Promise.reject(new Error("Required user interaction was aborted"));
      return Promise.resolve(defaultValue);
    }
    const abortSignal = signal ? AbortSignal.any([signal, stopSignal]) : stopSignal;

    const id = randomUUID();
    const deadline = Date.now() + (timeout ?? 0);
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: deadline } : {}),
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        abortSignal.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
        this.emit({ type: "extension_ui_closed", id });
      };
      const fail = (reason: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (required) abortForUiFailure(reason, reject);
        else resolve(defaultValue);
      };
      const settle = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onAbort = () => {
        if (!stopSignal.aborted) {
          fail("abort or cancellation");
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        reject(stopSignal.reason);
      };

      // setTimeout fires after 1 ms past 2^31 - 1 ms, so a long deadline is waited in steps.
      const armTimeout = () => {
        const left = deadline - Date.now();
        timeoutId = left <= MAX_TIMER_MS
          ? setTimeout(() => fail("timeout"), Math.max(0, left))
          : setTimeout(armTimeout, MAX_TIMER_MS);
      };
      if (timeout) armTimeout();
      abortSignal.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as AgentEvent);
      this.pendingUiResponses.set(id, {
        resolve: (response) => {
          if (required && ("cancelled" in response || !("value" in response) && !("confirmed" in response))) {
            fail("user cancelled");
            return;
          }
          settle(parseResponse(response));
        },
        cancel: () => stopSignal.aborted ? onAbort() : fail("wrapper shutdown"),
      });
      this.emit(fullRequest as AgentEvent);
    });
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) => this.requestExtensionUi(
        { method: "select", title, options },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        { timeout: opts?.timeout, signal: opts?.signal },
      ),
      requiredSelect: (title, options, opts) => this.requestExtensionUi(
        { method: "select", title, options, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        { timeout: opts?.timeout, signal: opts?.signal, required: true },
      ),
      confirm: (title, message, opts) => this.requestExtensionUi(
        { method: "confirm", title, message },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        { timeout: opts?.timeout, signal: opts?.signal },
      ),
      input: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        { timeout: opts?.timeout, signal: opts?.signal },
      ),
      requiredInput: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        { timeout: opts?.timeout, signal: opts?.signal, required: true },
      ),
      editor: (title, prefill, opts) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        { timeout: opts?.timeout, signal: opts?.signal },
      ),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => this.setExtensionStatus(key, text),
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (!this._alive || this.extensionWidgetsResetting) return;
        if (typeof content === "function") {
          this.setExtensionWidgetFactory(
            key,
            content as unknown as ExtensionWidgetFactory,
            options,
          );
          return;
        }
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.clearExtensionWidget(key);
          return;
        }
        const generation = this.activeExtensionWidgets.has(key)
          ? this.clearExtensionWidget(key)
          : this.nextExtensionWidgetGeneration(key);
        if (this.extensionWidgetGenerations.get(key) !== generation) return;
        this.extensionWidgets.set(key, {
          key,
          lines: content,
          placement: options?.placement ?? "aboveEditor",
        });
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      // pi's RPC mode has no paste and sends set_editor_text; its TUI inserts at the
      // caret. The page is the TUI's editor here, so it gets an event of its own.
      pasteToEditor: (text) => {
        this.emit({ type: "editor_paste", text });
      },
      setEditorText: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return extensionUiTheme(); },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported in Pi Web extension UI yet" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  /** A command owns its prompt until its handler returns. Never leave other work on a retiring wrapper. */
  private canOpenSession(): boolean {
    return this.isAlive() && !this.extensionShutdownRequested && !this.forceShutdownOnIdle
      && !this.sessionReplacement && !this.replacedBy && !this.navigatingTree
      && !this.activeMutations && !this.runtimeReloadsInProgress && !this.shellRunning
      && !this.inner.isStreaming && !this.inner.isCompacting && !this.inner.isRetrying
      && !this.manualCompactionWork.size && !this.mcpPromptWait && this.runningCommands.length <= 1
      && !this.parkedDuringCompaction.length && !this.inner.agent.hasQueuedMessages()
      && !hasUnsettledSubagentRun(this.sessionId) && this.diskFreshness() === "current";
  }

  private async runExtensionNewSession(options?: NewSessionOptions): Promise<{ cancelled: boolean }> {
    const start = this.startNewSession;
    const { sessionManager, sessionFile, extensionRunner } = this.inner;
    const cancelled = { cancelled: true };
    if (!start || this.openingSession || !sessionFile || !sessionManager.isPersisted() || !this.canOpenSession()) return cancelled;
    const epoch = this.stopEpoch;
    if (extensionRunner.hasHandlers?.("session_before_switch")) {
      const result = await extensionRunner.emit?.({ type: "session_before_switch", reason: "new" }) as { cancel?: boolean } | undefined;
      // A dialog can outlive a Stop, a queued message, another switch or an external write.
      if (result?.cancel || this.openingSession || epoch !== this.stopEpoch || !this.canOpenSession()) return cancelled;
    }

    this.openingSession = true;
    try {
      const manager = SessionManager.create(sessionManager.getCwd(), dirname(sessionFile), {
        parentSession: options?.parentSession || sessionFile,
      });
      const file = manager.getSessionFile();
      if (!file || !writeUnflushedSession(manager, file)) throw new Error("Missing new session header");
      const id = manager.getSessionId();
      cacheSessionPath(id, file);
      invalidateSessionListCache();
      const { model, thinkingLevel } = this.startupModel();
      const toolNames = readSessionToolSelection(sessionManager.getEntries() as unknown as SessionEntry[]);
      const next = await start(id, file, {
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
        allowInitialModelFallback: true,
        initialModelExplicit: false,
        thinkingLevelExplicit: false,
        ...(isThinkingLevel(thinkingLevel) ? { thinkingLevel } : {}),
      });
      await next.waitUntilReady();
      if (epoch !== this.stopEpoch || !this.canOpenSession()) return cancelled;
      next.assertModelPreferenceWritable();
      const setup = options?.setup;
      if (setup) {
        await withSessionReloadWriteGuard(next.inner.sessionManager, () => next.assertModelPreferenceWritable(),
          () => setup(next.inner.sessionManager));
        next.assertModelPreferenceWritable();
        next.inner.refreshContext?.();
      }
      if (epoch !== this.stopEpoch || !this.canOpenSession()) return cancelled;
      this.replacedBy = { id, file };
      invalidateSessionListCache();
      // A kickoff in withSession belongs to the destination. Tell the source streams first.
      this.emit({ type: "session_replaced", sessionId: this.sessionId, newSessionId: id });
      if (options?.withSession) {
        if (!next.inner.createReplacedSessionContext) throw new Error("Missing replacement session context");
        await options.withSession(next.inner.createReplacedSessionContext());
      }
      return { cancelled: false };
    } finally {
      this.openingSession = false;
      if (this.replacedBy) void this.shutdownAfterReplacingCommand();
    }
  }

  private async shutdownAfterReplacingCommand(): Promise<void> {
    // SDK-injected commands can run outside send(). Give their handler a turn to unwind too.
    do {
      await new Promise<void>((resolve) => setTimeout(resolve, 50).unref());
    } while (this.isAlive() && (this.isRunning() || this.preparingPrompts > 0));
    if (this.isAlive() && !this.parkedDuringCompaction.length && !this.inner.agent.hasQueuedMessages()) {
      await this.shutdownAfterSessionReplacement("new");
    }
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: (options) => this.runExtensionNewSession(options),
      fork: async () => ({ cancelled: true }),
      navigateTree: (targetId, options) => this.sideChat || this.subagentSession
        ? Promise.resolve({ cancelled: true })
        : this.navigateTreeKeepingToolSelection(targetId, options ?? {}),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {
        // As pi's TUI: a command runs inside its own prompt, so the pending
        // prompt does not count; only a streaming or compacting turn does.
        const busy = this.inner.isStreaming
          ? "Wait for the current response to finish before reloading."
          : this.inner.isCompacting
            ? "Wait for compaction to finish before reloading."
            : null;
        if (busy) {
          this.emit({
            type: "extension_ui_request",
            id: randomUUID(),
            method: "notify",
            notifyType: "warning",
            message: busy,
          } as ExtensionUiRequest as AgentEvent);
          return;
        }
        this.assertNotReplacing();
        await this.reloadRuntime({
          beforeSessionStart: () => {
            this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
          },
        });
        await this.enqueueModelPreference(() => this.fastSessionSetting.restoreAfterRuntimeReset());
        // 与 reload 命令一致：provider 列表使用的 runtime 一并失效。
        invalidateModelRuntimeWithExtensions();
      },
    };
  }

  /** A startup issue found once the wrapper exists (the model it could not restore); none for a subagent or side chat. */
  addStartupIssue(issue: StartupIssue): void {
    if (this.startupNotices) this.notifyIssue(issue);
  }

  /** Tells the streams open now; a session's own wrapper keeps the notice for the ones opened later. */
  private notifyIssue(issue: StartupIssue): void {
    const notice = {
      type: "extension_ui_request",
      id: randomUUID(),
      method: "notify",
      notifyType: issue.type,
      message: issue.message,
    } as ExtensionUiRequest as AgentEvent;
    if (this.startupNotices && this.startupNotices.length < STARTUP_NOTICE_LIMIT) this.startupNotices.push(notice);
    this.emit(notice);
  }

  /**
   * pi's TUI lists `[Extension issues]` again after `/reload`: an edited extension that broke says
   * so to every stream on the session, and they replace the startup notices later streams get.
   */
  private reportReloadIssues(): void {
    let issues: StartupIssue[];
    try {
      issues = collectStartupIssues({ extensions: this.inner.resourceLoader?.getExtensions?.() });
    } catch {
      return; // The reload itself went through; its report is best effort.
    }
    for (const issue of issues) console.warn(`[pi-web] session ${this.sessionId} reload: ${issue.message}`);
    if (this.startupNotices) this.startupNotices.length = 0;
    for (const issue of limitStartupNotices(issues)) this.notifyIssue(issue);
  }

  /**
   * The Stop signal extension dialogs answer to, renewed when an earlier Stop left it aborted
   * (Stop rejects every dialog shown under it). A `session_before_*` hook needs it renewed too:
   * pi's runner logs a handler that throws and goes on as if it had not answered, so a guard's
   * "Fork anyway?" would never show and the fork would go through.
   */
  private renewExtensionUiStop(): AbortSignal {
    if (this.extensionUiAbortController.signal.aborted) {
      this.extensionUiAbortController = new AbortController();
    }
    return this.extensionUiAbortController.signal;
  }

  /**
   * As AgentSessionRuntime.emitBeforeFork(): only when a handler listens, and true on `{ cancel: true }`.
   * A Stop while it runs counts as a cancel: it closes the handler's dialog, which pi's TUI answers
   * with `undefined` and a guard reads as no.
   */
  private async forkCancelledByExtension(entryId: string, position: "before" | "at"): Promise<boolean> {
    const stopSignal = this.renewExtensionUiStop();
    // Bound first, as pi forks only a bound session: before that a handler sees no UI
    // (`ctx.hasUI` false) and takes its non-interactive branch. A binding that failed
    // leaves no handler to ask; the copy goes on.
    try {
      await this.waitForExtensionsBound();
    } catch {
      return false;
    }
    const runner = this.inner.extensionRunner;
    if (!runner.emit || !runner.hasHandlers?.("session_before_fork")) return false;
    const result = await runner.emit({ type: "session_before_fork", entryId, position });
    return (result as { cancel?: unknown } | undefined)?.cancel === true || stopSignal.aborted;
  }

  private syncProjectTrust(): void {
    const status = getProjectTrustStatus(this.cwd, getAgentDir());
    this.inner.settingsManager.setProjectTrusted(status.trusted);
  }
}

// ============================================================================
// Session registry
// ============================================================================

declare global {
  var __piSessions: Map<string, AgentSessionWrapper> | undefined;
  var __piDeletionQueues: Map<string, RecalledPrompts> | undefined;
  var __piStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  /** Debug panel: the id a `__new__…`/`__recreate__…` start registered its wrapper under, while its lock is held. */
  var __piStartRegisteredIds: Map<string, string> | undefined;
  var __piStartingSessionCwds: Map<string, number> | undefined;
  var __piRunningListeners: Set<(ids: string[]) => void> | undefined;
}

function deletionQueueKey(sessionId: string, path: string): string {
  return JSON.stringify([sessionId, sessionPathKey(path)]);
}

/** 仅在文件操作和外层事务都成功后丢弃，失败时由原路径下一次启动接管。 */
export function forgetDeletionQueue(sessionId: string, path: string): void {
  globalThis.__piDeletionQueues?.delete(deletionQueueKey(sessionId, path));
  try {
    forgetPendingMessages(sessionId, path);
  } catch (error) {
    console.warn("[pi-web] 清理已移除会话的待发消息失败", { sessionId, error });
  }
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__piSessions) {
    globalThis.__piSessions = new Map();
    const cleanup = () => globalThis.__piSessions?.forEach((s) => s.destroy());
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__piSessions;
}

/**
 * Each session id's wrapper starts and last close, for the debug panel: a wrapper reaped and
 * rebuilt reads apart from one that stayed up. On globalThis, as the registry, so a hot reload
 * keeps it; bounded, oldest first, never dropping an id that still has a wrapper.
 */
const SESSION_LIFECYCLE_KEY = Symbol.for("pi-web:session-lifecycle");
const SESSION_LIFECYCLE_LIMIT = 1000;

function readSessionLifecycles(): Map<string, DebugSessionLifecycle> | null {
  const existing = (globalThis as Record<PropertyKey, unknown>)[SESSION_LIFECYCLE_KEY];
  return existing instanceof Map ? existing as Map<string, DebugSessionLifecycle> : null;
}

// Bookkeeping only: a failure here must never keep a wrapper from starting.
function recordSessionStart(sessionId: string): void {
  try {
    let lifecycles = readSessionLifecycles();
    if (!lifecycles) {
      lifecycles = new Map();
      (globalThis as Record<PropertyKey, unknown>)[SESSION_LIFECYCLE_KEY] = lifecycles;
    }
    const now = Date.now();
    const previous = lifecycles.get(sessionId);
    lifecycles.delete(sessionId);
    lifecycles.set(sessionId, {
      starts: (typeof previous?.starts === "number" ? previous.starts : 0) + 1,
      firstStartedAt: typeof previous?.firstStartedAt === "number" ? previous.firstStartedAt : now,
      lastStartedAt: now,
      lastClosedAt: typeof previous?.lastClosedAt === "number" ? previous.lastClosedAt : null,
    });
    const sessions = globalThis.__piSessions;
    for (const id of lifecycles.keys()) {
      if (lifecycles.size <= SESSION_LIFECYCLE_LIMIT) break;
      if (id !== sessionId && !sessions?.has(id)) lifecycles.delete(id);
    }
  } catch {
    // The panel shows no history for this id.
  }
}

// Called from finishDispose(): it must never throw past resolveDisposed().
/**
 * 会话彻底 dispose 后原地释放 SessionManager 内存条目缓存。
 * 即使第三方扩展闭包意外持有旧 ctx/SessionManager，也只会留住空壳对象，
 * 不会把数百 MB 的 fileEntries 长期钉死在 V8 堆里。
 */
function releaseDisposedSessionMemory(inner: unknown): void {
  const sm = (inner as { sessionManager?: unknown } | null | undefined)?.sessionManager as {
    fileEntries?: unknown[];
    byId?: Map<unknown, unknown>;
    labelsById?: Map<unknown, unknown>;
  } | undefined;
  if (!sm || typeof sm !== "object") return;
  if (Array.isArray(sm.fileEntries)) sm.fileEntries.length = 0;
  if (sm.byId instanceof Map) sm.byId.clear();
  if (sm.labelsById instanceof Map) sm.labelsById.clear();
}

function recordSessionClosed(wrapper: { readonly sessionId: string }): void {
  try {
    const lifecycle = readSessionLifecycles()?.get(wrapper.sessionId);
    if (lifecycle) lifecycle.lastClosedAt = Date.now();
  } catch {
    // The panel shows no close time for this id.
  }
}

function registerRpcWrapper(wrapper: AgentSessionWrapper): void {
  const registry = getRegistry();
  const sessionId = wrapper.sessionId;
  if (wrapper.sessionFile) cacheSessionPath(sessionId, wrapper.sessionFile);
  // A closing wrapper reports itself dead while extensions shut down, so the
  // next request registers a replacement under the same id. Finishing later,
  // the closing wrapper must not unregister that replacement.
  wrapper.onDestroy(() => {
    if (registry.get(sessionId) === wrapper) registry.delete(sessionId);
  });
  // A wrapper registered before a hot reload still unregisters by id alone.
  const previous = registry.get(sessionId);
  if (previous && previous !== wrapper && typeof previous.onDestroy === "function") {
    previous.onDestroy(() => {});
  }
  recordSessionStart(sessionId);
  registry.set(sessionId, wrapper);
  wrapper.start();
  if (!wrapper.isChatOnly()) wrapper.beginExtensionBinding();
  evictExcessIdleSessions(sessionId);
}

/**
 * 超过空闲上限时按最久未活动淘汰多余的空闲 wrapper；
 * 当用户通过 PI_WEB_IDLE_TIMEOUT_MS=0 显式禁用空闲回收时跳过。
 */
export function evictExcessIdleSessions(
  excludeSessionId?: string,
  maxIdle = MAX_IDLE_SESSIONS,
  maxRetainedBytes = MAX_RETAINED_SESSION_BYTES,
): string[] {
  if (SESSION_IDLE_TIMEOUT_MS === 0 || maxIdle < 0) return [];
  const candidates: AgentSessionWrapper[] = [];
  const sizes = new Map<AgentSessionWrapper, number>();
  let retainedBytes = 0;
  for (const wrapper of getRegistry().values()) {
    if (typeof wrapper.isAlive === "function" && !wrapper.isAlive()) continue;
    let bytes = 0;
    if (wrapper.sessionFile) {
      try {
        bytes = statSync(wrapper.sessionFile).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn("[pi-web] 读取会话容量失败", { sessionId: wrapper.sessionId, error });
        }
      }
    }
    const storage = wrapper.inner?.sessionManager ? getRuntimeEntryStorage(wrapper.inner.sessionManager) : undefined;
    if (storage?.isActive) bytes = storage.estimatedRetainedBytes();
    retainedBytes += bytes;
    sizes.set(wrapper, bytes);
    if (excludeSessionId && wrapper.sessionId === excludeSessionId) continue;
    if (typeof wrapper.isIdleEvictable === "function" && wrapper.isIdleEvictable()) candidates.push(wrapper);
  }
  candidates.sort((a, b) => a.getIdleActivityAt() - b.getIdleActivityAt());
  const toEvict: AgentSessionWrapper[] = [];
  let idleCount = candidates.length;
  for (const wrapper of candidates) {
    if (idleCount <= maxIdle && (maxRetainedBytes < 0 || retainedBytes <= maxRetainedBytes)) break;
    toEvict.push(wrapper);
    idleCount -= 1;
    retainedBytes -= sizes.get(wrapper) ?? 0;
  }
  const evictedIds: string[] = [];
  for (const wrapper of toEvict) {
    evictedIds.push(wrapper.sessionId);
    void wrapper.shutdown().catch((error) => {
      console.error("[pi-web] failed to evict excess idle session:", error instanceof Error ? error.message : error);
    });
  }
  return evictedIds;
}

/**
 * 按文件路径查找存活 wrapper：pi-web 自己的文件级写入必须优先复用它的 SessionManager。
 * 否则 wrapper 内存 entries 会少一条记录，运行中的会话随后持续被判成“外部修改”。
 * 传入 sessionId 时只认属于该会话的 wrapper（路径缓存过期时按路径会命中别的会话）。
 */
function findLiveSessionWrapperByFile(filePath: string, sessionId?: string): AgentSessionWrapper | undefined {
  const target = sessionPathKey(filePath);
  for (const wrapper of getRegistry().values()) {
    if (!wrapper.isAlive()) continue;
    if (sessionId !== undefined && wrapper.sessionId !== sessionId) continue;
    const sessionFile = wrapper.sessionFile;
    if (sessionFile && sessionPathKey(sessionFile) === target) return wrapper;
  }
  return undefined;
}

// 存活 wrapper 优先写入 session_info（见 lib/session-info-writer.ts）：
// 只有在「内存与磁盘一致」时才写，否则放弃写入而不是退回文件级写入。
registerLiveSessionInfoWriter((filePath, name, options) => {
  const wrapper = findLiveSessionWrapperByFile(filePath, options.sessionId);
  if (!wrapper) return "no-live-session";
  // 名称基线必须先建立在新鲜的内存上：外部手工改名会让内存里的名称过期，
  // 用它当基线会把用户刚写的名字覆盖掉，也会把这次写入追加到过期的内容后面。
  // 热更新前创建的 wrapper 可能没有这个方法：拿不到一致性结论时同样拒绝写入。
  if (typeof wrapper.diskFreshness !== "function" || wrapper.diskFreshness() !== "current") return "stale";
  if (options.requireName !== undefined) {
    const currentName = wrapper.inner.sessionManager.getSessionName() ?? null;
    if (currentName !== options.requireName) return "stale";
  }
  if (typeof wrapper.appendSessionInfoName === "function") {
    wrapper.appendSessionInfoName(name);
  } else {
    // 热更新/升级前创建的 wrapper 没有这个便捷方法：直接用它的 SessionManager 追加，
    // 效果相同（entry 同时进内存与文件），否则旧会话的重命名和自动命名会直接抛 TypeError。
    wrapper.inner.sessionManager.appendSessionInfo(name);
    invalidateSessionListCache();
  }
  return "written";
});

const SUBAGENT_CONTROLLER = createSubagentController({
  getSession: (sessionId) => getRegistry().get(sessionId),
  registerSession: (inner, options) => {
    const wrapper = new AgentSessionWrapper(inner, new Set(), "subagent", {
      ...(options?.exactSystemPrompt !== undefined
        ? { exactSystemPrompt: options.exactSystemPrompt }
        : {}),
      chatOnly: options?.chatOnly,
      // 子代理由父会话的回合驱动：它自己不登记恢复标记，父会话才是重启后的恢复入口。
      subagentSession: true,
      suppressCompletionNotifications: true,
      onDirectTurnSettled: (aborted) => SUBAGENT_CONTROLLER.settleDirectTurn(inner.sessionId, aborted),
      ...(options?.mcpHost ? { mcpHost: options.mcpHost } : {}),
    });
    registerRpcWrapper(wrapper);
    return wrapper;
  },
  reopenSession: async (sessionId, sessionFile, options) => (
    await startRpcSession(sessionId, sessionFile, undefined, options)
  ).session,
  resolveSessionPath,
  invalidateSessionList: invalidateSessionListCache,
  isBuiltInSubagentsEnabled,
});

export function getSubagentRun(sessionId: string) {
  return SUBAGENT_CONTROLLER.get(sessionId);
}

export function steerSubagent(sessionId: string, message: string) {
  return SUBAGENT_CONTROLLER.steer(sessionId, message);
}

export function abortSubagent(sessionId: string) {
  return SUBAGENT_CONTROLLER.abort(sessionId);
}

export const stopSubagentForDeletion = SUBAGENT_CONTROLLER.stopForDeletion;

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (!globalThis.__piStartLocks) globalThis.__piStartLocks = new Map();
  return globalThis.__piStartLocks;
}

// Bookkeeping for getRpcStartingSessionIds() only: a failure here must never fail a start.
function recordStartRegisteredId(startKey: string, realSessionId: string): void {
  try {
    if (startKey === realSessionId) return;
    if (!(globalThis.__piStartRegisteredIds instanceof Map)) globalThis.__piStartRegisteredIds = new Map();
    globalThis.__piStartRegisteredIds.set(startKey, realSessionId);
  } catch {
    // The panel counts this start as starting until its lock goes.
  }
}

function forgetStartRegisteredId(startKey: string): void {
  try {
    const registered = globalThis.__piStartRegisteredIds;
    if (registered instanceof Map) registered.delete(startKey);
  } catch {
    // Nothing reads a key whose lock is gone.
  }
}

const CLOSING_SESSION_WAIT_MARGIN_MS = 1_000;
const closingSessionWaits = new WeakMap<AgentSessionWrapper, { done: boolean; promise: Promise<void> }>();

/**
 * The wait for a wrapper of `sessionId` that is shutting down, or null when there is none
 * left to wait for. Until it is disposed the closing wrapper still owns the session: an
 * extension's session_shutdown may append to the file, which a replacement opened earlier
 * would branch away from, and dispose() releases provider resources (a Codex websocket) by
 * session id, which the replacement shares. The wait covers shutdown()'s two deadlines (the
 * binding, then session_shutdown) and is bounded itself, so a dispose that never returns
 * cannot keep the session from starting again. One wait per closing wrapper: its bound runs
 * from the first caller and later callers share it, so a shutdown that began before the
 * first caller asked can be overtaken.
 */
function closingRpcSessionWait(sessionId: string): Promise<void> | null {
  const closing = getRegistry().get(sessionId);
  // A wrapper from before a hot reload may lack waitUntilDisposed.
  if (!closing || closing.isAlive() || typeof closing.waitUntilDisposed !== "function") return null;
  let wait = closingSessionWaits.get(closing);
  if (!wait) {
    const entry = { done: false, promise: Promise.resolve() };
    // shutdown() bounds the binding wait and then the session_shutdown hooks, each by the deadline.
    entry.promise = closing.waitUntilDisposed(2 * SESSION_SHUTDOWN_DEADLINE_MS + CLOSING_SESSION_WAIT_MARGIN_MS)
      .then((disposed) => {
        if (!disposed) console.warn(`[pi-web] session ${sessionId} is still shutting down; starting it again anyway`);
      })
      .finally(() => { entry.done = true; });
    closingSessionWaits.set(closing, entry);
    wait = entry;
  }
  return wait.done ? null : wait.promise;
}

function getStartingSessionCwds(): Map<string, number> {
  if (!globalThis.__piStartingSessionCwds) globalThis.__piStartingSessionCwds = new Map();
  return globalThis.__piStartingSessionCwds;
}

function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  const key = realPathOrResolved(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

/**
 * The session's wrapper while it is alive, for reads that should come from its in-memory
 * `SessionManager` rather than the file. A closing wrapper is left out: its replacement may
 * already be reading the file.
 */
export function getLiveRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  const rpc = getRpcSession(sessionId);
  return rpc?.isAlive() ? rpc : undefined;
}

/**
 * 该会话正在启动或关闭的任务（没有则 undefined）。
 *
 * 直接写会话文件的调用方必须先在同一个同步片段里查一次：
 * `startRpcSession()` 在返回给调用方之前就把启动任务放进这张表，启动任务内部也只读一次会话内容，
 * 所以「查完立刻同步写」能确保不与启动竞态——否则启动中的实例会按旧内容起来，
 * 调用方却以为新值已经生效（`setRpcSessionTools()` 等这张表也是同一个道理）。
 */
export function getPendingRpcSessionLifecycle(sessionId: string): Promise<unknown> | undefined {
  return closingRpcSessionWait(sessionId) ?? getLocks().get(sessionId) ?? undefined;
}

/**
 * Settings › General changed pi's global `steeringMode` or `followUpMode`: each open
 * session takes the values its own settings resolve now (a project's .pi/settings.json
 * still wins), as pi's TUI applies its /settings choice to the running session at once.
 * Queued messages stay queued; they go out by the new mode.
 */
export async function applyQueueModesToLiveSessions(): Promise<void> {
  await Promise.all(Array.from(getRegistry().values(), async (wrapper) => {
    if (!wrapper.isAlive()) return;
    const { settingsManager, agent } = wrapper.inner;
    try {
      await settingsManager.reload();
      agent.steeringMode = settingsManager.getSteeringMode();
      agent.followUpMode = settingsManager.getFollowUpMode();
    } catch {
      // Unreadable settings keep this session's mode until it reloads.
    }
  }));
}

/**
 * The sidebar's rename (#1388). A session a wrapper holds is renamed through
 * `AgentSession.setSessionName()`, as pi's `/name`, so the `session_info` entry hangs off the live
 * leaf and extensions get `session_info_changed`; appended to the file from outside, it was a dead
 * branch the running session never saw. Like the `set_session_name` command it does not wait for
 * session_start: handlers are registered at load, and a session_start that never settles (an
 * unanswered dialog) must not hold the rename. A start in flight is awaited (its `SessionManager`
 * has already read the file), as is a wrapper shutting down (its extensions may still append from
 * its leaf). With no wrapper and no start, `writeToDisk` runs synchronously right after that check,
 * so nothing can open the file between the two. Resolves what `writeToDisk` returns, or true.
 */
export async function renameRpcSession(sessionId: string, name: string, writeToDisk: () => boolean): Promise<boolean> {
  for (;;) {
    const wrapper = getRegistry().get(sessionId);
    // 存活 wrapper 由调用方的写入边界负责（lib/session-info-writer.ts），保留外部改名的 stale 语义。
    if (wrapper?.isAlive()) {
      if (writeToDisk()) return true;
      // 尚未落盘的会话没有文件可写，名称只进 wrapper（首条消息落盘时一并写入）。
      wrapper.appendSessionInfoName(name);
      return true;
    }
    const pending = getLocks().get(sessionId) ?? closingRpcSessionWait(sessionId);
    if (!pending) return writeToDisk();
    await pending.catch(() => undefined);
  }
}

export interface SetRpcSessionToolsResult {
  session: AgentSessionWrapper;
  sessionId: string;
  recreated: boolean;
}

/**
 * Persist a normal session's tool selection and rebuild when resource policy changes.
 * An undefined requestedToolNames returns the session to pi's configured defaults:
 * the pin is retracted and the session is rebuilt, because the loadout that
 * settings.json defaultTools resolves to is only known once pi builds the session.
 */
export async function setRpcSessionTools(
  sessionId: string,
  sessionFile: string | undefined,
  requestedToolNames: unknown,
): Promise<SetRpcSessionToolsResult> {
  const toolNames = requestedToolNames === undefined
    ? undefined
    : validateSessionToolSelection(requestedToolNames);
  const existing = getRpcSession(sessionId);

  if (!existing?.isAlive()) {
    if (!sessionFile) throw new Error("Session not found");
    // A wrapper still closing, or a start already under way, owns the file: wait for it and
    // apply the selection to whatever it left, or a start that opened the file first would
    // come up without the selection while this call reported success.
    const pending = closingRpcSessionWait(sessionId) ?? getLocks().get(sessionId);
    if (pending) {
      await pending.catch(() => undefined);
      return setRpcSessionTools(sessionId, sessionFile, requestedToolNames);
    }
    if (!existsSync(sessionFile)) {
      invalidateSessionPathCache(sessionId);
      invalidateSessionListCache();
      throw sessionNotFoundError();
    }
    const manager = SessionManager.open(sessionFile, undefined);
    if (new SessionDiskInspector(manager, true).inspect(sessionFile) !== "current") {
      throw new SessionFileConflictError();
    }
    if (readSubagentSessionResources(manager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("Subagent tool selection is fixed by its profile");
    }
    if (hasSideMetadata(manager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("Side chat tools are fixed when it is forked");
    }
    if (toolNames === undefined) appendClearedSessionToolSelection(manager);
    else appendSessionToolSelection(manager, toolNames);
    invalidateSessionListCache();
    const started = await startRpcSession(sessionId, sessionFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: false };
  }

  if (existing.isRunning()) throw new Error("Cannot change tools while the session is running");
  if (existing.diskFreshness() !== "current") throw new SessionFileConflictError();
  if (readSubagentSessionResources(existing.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
    throw new Error("Subagent tool selection is fixed by its profile");
  }
  if (hasSideMetadata(existing.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
    throw new Error("Side chat tools are fixed when it is forked");
  }

  const hasCurrentResourcePolicy = typeof existing.isChatOnly === "function"
    && typeof existing.setActiveToolSelection === "function";
  const crossesChatOnlyBoundary = toolNames === undefined
    || !hasCurrentResourcePolicy
    || existing.isChatOnly() !== (toolNames.length === 0);
  // 重建实例时队列必须先移回（原地更新会保留它），而且要在写入工具选择之前拒绝：
  // 先请用户移回，别静默吞掉正文和附件，也别留下一条应用不了的选择记录。
  if (crossesChatOnlyBoundary && existing.hasRecallOnlyParkedPrompts()) {
    throw new Error("Cannot change tools while messages wait for Recall");
  }
  if (toolNames === undefined) appendClearedSessionToolSelection(existing.inner.sessionManager);
  else appendSessionToolSelection(existing.inner.sessionManager, toolNames);
  invalidateSessionListCache();

  if (toolNames !== undefined && !crossesChatOnlyBoundary) {
    existing.setActiveToolSelection(toolNames);
    return { session: existing, sessionId, recreated: false };
  }

  const persistedFile = existing.sessionFile && existsSync(existing.sessionFile)
    ? existing.sessionFile
    : undefined;
  const sessionCwd = existing.cwd;
  // The deferred model it was about to switch to, while a session_start dialog held the switch
  // (#1678): the shutdown below ends that session_start without it. A wrapper from before a hot
  // reload may lack startupModel().
  const { model, thinkingLevel: currentThinkingLevel } = typeof existing.startupModel === "function"
    ? existing.startupModel()
    : { model: existing.inner.model, thinkingLevel: existing.inner.agent.state?.thinkingLevel };
  await existing.shutdown();

  if (persistedFile) {
    const started = await startRpcSession(sessionId, persistedFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: true };
  }

  const started = await startRpcSession(`__recreate__${randomUUID()}`, "", sessionCwd, {
    ...(toolNames !== undefined ? { toolNames } : {}),
    ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
    allowInitialModelFallback: true,
    ...(isThinkingLevel(currentThinkingLevel)
      ? { thinkingLevel: currentThinkingLevel }
      : {}),
  });
  return { session: started.session, sessionId: started.realSessionId, recreated: true };
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  if (entry.message.role === "bashExecution") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => block.type === "text" ? block.text : "")
    .filter(Boolean)
    .join(" ");
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/** 目录枚举后才写入的子代理已有文件。按扫描实际覆盖的路径排除，不能按文件是否存在排除。 */
export function getLiveSubagentLinks(coveredPaths: ReadonlySet<string>) {
  const links = [];
  for (const session of getRegistry().values()) {
    if (!session.isAlive() || !session.sessionFile || coveredPaths.has(sessionPathKey(session.sessionFile))) continue;
    const manager = session.inner?.sessionManager;
    if (!manager) continue;
    const metadata = subagentMetadataData(manager.getEntries() as unknown as SessionEntry[]);
    if (!metadata?.parentSessionPath) continue;
    links.push({
      id: session.sessionId, path: session.sessionFile,
      parentSessionId: metadata.parentSessionId, parentSessionPath: metadata.parentSessionPath,
    });
  }
  return links;
}

/**
 * A subagent's status as the session list and viewer show it. Only this process can finish a
 * run, so a running wrapper or the live run map decides; a persisted `running` / `queued` with
 * neither was left by a process that stopped mid-run and reads as `interrupted`, as
 * `get_subagent_result` reports it. Applied per response, never to the cached scan.
 */
export function subagentDisplayStatus(sessionId: string, persisted: SubagentSessionStatus): SubagentSessionStatus {
  if (getRegistry().get(sessionId)?.isRunning()) return "running";
  return getLiveSubagentStatus(sessionId) ?? settleOrphanedSubagentStatus(persisted);
}

export function withSubagentDisplayStatus(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.map((session) => {
    const relation = session.relation;
    if (relation?.kind !== "subagent") return session;
    const status = subagentDisplayStatus(session.id, relation.status);
    return status === relation.status ? session : { ...session, relation: { ...relation, status } };
  });
}

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until an assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 */
export function getRpcSessionInfos(options: { includeTransient?: boolean } = {}): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const session of getRegistry().values()) {
    if (typeof session.isAlive !== "function" || !session.isAlive()) continue;

    const manager = session.inner?.sessionManager;
    if (!manager) continue;
    const header = manager.getHeader();
    const entries = manager.getEntries() as unknown as Array<
      { type: string; timestamp: string } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));
    const subagent = readSubagentRun(entries as unknown as SessionEntry[], header?.id ?? session.sessionId, sessionFile ?? "");
    const side = subagent ? null : readSideRelation(entries as unknown as SessionEntry[]);

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && !options.includeTransient && (!session.isRunning() || !firstUserMessage)) continue;

    const created = header?.timestamp ?? entries[0]?.timestamp ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    let lastActivityMs = Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp;
    for (const message of messages) {
      const activityMs = runtimeMessageActivityMs(message);
      if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }

    let runtimeModel: { provider: string; modelId: string } | undefined;
    const liveModel = session.inner?.model;
    if (liveModel && typeof liveModel.provider === "string" && liveModel.provider.trim() && typeof liveModel.id === "string" && liveModel.id.trim()) {
      runtimeModel = { provider: liveModel.provider.trim(), modelId: liveModel.id.trim() };
    } else {
      const activeBranch = (typeof manager.getBranch === "function" ? manager.getBranch() : entries) as unknown as Array<{
        type?: string;
        provider?: unknown;
        modelId?: unknown;
        message?: { role?: unknown; provider?: unknown; model?: unknown };
      }>;
      let modelChange: { provider: string; modelId: string } | undefined;
      let responseModel: { provider: string; modelId: string } | undefined;
      for (let i = activeBranch.length - 1; i >= 0 && modelChange === undefined; i -= 1) {
        const entry = activeBranch[i];
        if (entry.type === "model_change" && typeof entry.provider === "string" && entry.provider.trim() && typeof entry.modelId === "string" && entry.modelId.trim()) {
          modelChange = { provider: entry.provider.trim(), modelId: entry.modelId.trim() };
        } else if (responseModel === undefined && entry.type === "message" && entry.message?.role === "assistant" && typeof entry.message.provider === "string" && entry.message.provider.trim() && typeof entry.message.model === "string" && entry.message.model.trim()) {
          responseModel = { provider: entry.message.provider.trim(), modelId: entry.message.model.trim() };
        }
      }
      runtimeModel = modelChange ?? responseModel;
    }
    sessions.push({
      path: sessionFile ?? "",
      id: header?.id ?? session.sessionId,
      cwd: header?.cwd ?? session.cwd,
      name: manager.getSessionName(),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length,
      firstMessage: catalogFirstMessage(firstUserMessage ? runtimeMessageText(firstUserMessage) || "(no messages)" : "(no messages)"),
      ...(subagent ? {
        parentSessionId: subagent.parentSessionId,
        relation: {
          kind: "subagent" as const,
          parentSessionId: subagent.parentSessionId,
          profile: subagent.profile,
          description: subagent.description,
          status: session.isRunning() ? "running" as const : subagent.status,
        },
      } : side ? {
        parentSessionId: side.parentSessionId,
        relation: { kind: "side" as const, ...side },
      } : {}),
      transient: !persisted,
      ...(runtimeModel ? { model: runtimeModel } : {}),
    });
  }
  return sessions;
}

/** 统一生成会话运行快照，避免 alive/running/busy 在不同路由中产生不同语义。 */
export async function getRpcSessionSnapshot(
  sessionId: string,
  options: { includeSystemPrompt?: boolean } = {},
): Promise<AgentRuntimeSnapshot> {
  const session = getRpcSession(sessionId);
  if (!session?.isAlive()) return { alive: false, busy: false };

  const state = await session.send({
    type: "get_state",
    ...(options.includeSystemPrompt ? { includeSystemPrompt: true } : {}),
  }) as AgentRuntimeState;
  return { alive: true, busy: session.isRunning(), state };
}

export function hasBusyRpcSessionForCwd(cwd: string): boolean {
  const targetCwd = realPathOrResolved(cwd);
  if (getStartingSessionCwds().has(targetCwd)) return true;
  return Array.from(getRegistry().values()).some(
    (session) => realPathOrResolved(session.cwd) === targetCwd && session.isRunning(),
  );
}

/**
 * 信任项目会重建整个目录的实例，先让用户移回消息，避免依赖可能写入失败的磁盘快照。
 */
export function hasRecallOnlyRpcMessagesForCwd(cwd: string): boolean {
  const targetCwd = realPathOrResolved(cwd);
  return Array.from(getRegistry().values()).some(
    (session) => realPathOrResolved(session.cwd) === targetCwd
      && typeof session.hasRecallOnlyParkedPrompts === "function"
      && session.hasRecallOnlyParkedPrompts(),
  );
}

export async function destroyRpcSessionsForCwd(cwd: string): Promise<number> {
  const targetCwd = realPathOrResolved(cwd);
  const sessions = Array.from(getRegistry().values()).filter(
    (session) => realPathOrResolved(session.cwd) === targetCwd,
  );
  await Promise.all(sessions.map((session) => session.shutdown()));
  return sessions.length;
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** 只读实例身份，避免为每次轮询扫描会话文件。子代理自己和等待回报的父会话是两组 ID。 */
export function getSubagentRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.subagentSession) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/**
 * The running sessions parked on an extension's dialog, a subset of
 * getRunningRpcSessionIds(): same poll, so the sidebar can tell a run that needs
 * a person from one that is still working.
 */
export function getAwaitingInputRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isAwaitingInput()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** 首条消息仍在等待初始化的会话，供侧栏显示“创建会话中”。 */
export function getStartingRpcSessions(): Array<{ sessionId: string; firstMessage: string }> {
  const sessions = new Map<string, string>();
  for (const [sessionId, session] of getRegistry()) {
    const firstMessage = session.startingFirstPrompt;
    if (firstMessage !== null) sessions.set(session.sessionId || sessionId, firstMessage);
  }
  return [...sessions].map(([sessionId, firstMessage]) => ({ sessionId, firstMessage }));
}

/** One registered wrapper as the debug panel reads it (lib/debug-snapshot.ts). */
export interface RpcSessionDebugEntry {
  snapshot: DebugWrapperSnapshot;
  /** Matches liveness providers registered by file; never sent to the browser. */
  sessionFile: string | null;
  /** The MCP host's state; read for the session the panel shows only. */
  readMcp(): DebugMcpHost | null;
}

type MaybeStaleWrapper = Partial<Pick<AgentSessionWrapper, "isAlive" | "isRunning" | "getDebugSnapshot" | "getMcpDebugSnapshot">>;

/** A wrapper built before a hot reload has no getDebugSnapshot(): only state and running are known. */
function staleWrapperSnapshot(sessionId: string, wrapper: MaybeStaleWrapper): DebugWrapperSnapshot {
  let alive = false;
  let running = false;
  try { alive = typeof wrapper.isAlive === "function" && wrapper.isAlive() === true; } catch { /* unknown: closing */ }
  try { running = typeof wrapper.isRunning === "function" && wrapper.isRunning() === true; } catch { /* unknown: idle */ }
  return {
    sessionId,
    state: alive ? "alive" : "closing",
    stale: true,
    subagent: false,
    chatOnly: false,
    createdAt: null,
    startedAt: null,
    closingAt: null,
    extensions: "none",
    run: {
      running,
      streaming: false,
      promptRunning: false,
      pendingPrompts: 0,
      bashRunning: false,
      compacting: false,
      retrying: false,
      queuedMessages: 0,
      waitingForMcp: false,
      runningTools: 0,
      mutatingCommands: 0,
      replacement: null,
    },
    idle: { timeoutMs: SESSION_IDLE_TIMEOUT_MS, nextCheckAt: null, lastResetAt: null, forcedByStop: false },
    awaitingInput: false,
    pendingUiRequests: 0,
    customUis: 0,
    eventListeners: 0,
    lastEvent: null,
    lastCommand: null,
  };
}

/**
 * Every registered wrapper, closing ones included, for the debug panel. Reads the registry
 * global itself (getRegistry() installs process handlers) and only reads each wrapper: one
 * that fails to describe itself is listed as stale rather than failing the rest.
 */
export function getRpcSessionDebugSnapshots(): RpcSessionDebugEntry[] {
  const registry = globalThis.__piSessions;
  if (!(registry instanceof Map)) return [];
  const entries: RpcSessionDebugEntry[] = [];
  for (const [key, session] of registry) {
    const wrapper = session as MaybeStaleWrapper & { readonly sessionFile?: unknown };
    let snapshot: DebugWrapperSnapshot;
    try {
      snapshot = typeof wrapper.getDebugSnapshot === "function"
        ? wrapper.getDebugSnapshot()
        : staleWrapperSnapshot(key, wrapper);
    } catch {
      snapshot = staleWrapperSnapshot(key, wrapper);
    }
    if (!snapshot.sessionId) snapshot = { ...snapshot, sessionId: key };
    let sessionFile: string | null = null;
    try {
      sessionFile = typeof wrapper.sessionFile === "string" && wrapper.sessionFile ? wrapper.sessionFile : null;
    } catch { /* matched by id only */ }
    entries.push({
      snapshot,
      sessionFile,
      readMcp: () => typeof wrapper.getMcpDebugSnapshot === "function" ? wrapper.getMcpDebugSnapshot() : null,
    });
  }
  return entries;
}

/** The start and close history of a session id; null when no wrapper was started for it. */
export function getRpcSessionLifecycle(sessionId: string): DebugSessionLifecycle | null {
  const lifecycle = readSessionLifecycles()?.get(sessionId);
  if (!lifecycle || typeof lifecycle.starts !== "number") return null;
  return {
    starts: lifecycle.starts,
    firstStartedAt: lifecycle.firstStartedAt,
    lastStartedAt: lifecycle.lastStartedAt,
    lastClosedAt: lifecycle.lastClosedAt ?? null,
  };
}

/**
 * The startRpcSession() calls under way with no alive wrapper yet: a lock outlives the
 * wrapper's registration while a deferred model is switched to. `__new__…` and
 * `__recreate__…` keys name a start whose id pi has not chosen yet; once its wrapper is
 * registered, the key is looked up under that id.
 */
export function getRpcStartingSessionIds(): string[] {
  const locks = globalThis.__piStartLocks;
  if (!(locks instanceof Map)) return [];
  const sessions = globalThis.__piSessions;
  const registered = globalThis.__piStartRegisteredIds;
  const ids: string[] = [];
  for (const key of locks.keys()) {
    const registeredId = registered instanceof Map ? registered.get(key) : undefined;
    const id = typeof registeredId === "string" && registeredId ? registeredId : key;
    const wrapper = sessions instanceof Map ? sessions.get(id) as MaybeStaleWrapper | undefined : undefined;
    let alive = false;
    try { alive = typeof wrapper?.isAlive === "function" && wrapper.isAlive() === true; } catch { /* starting */ }
    if (!alive) ids.push(key);
  }
  return ids;
}

export function getCompletionNotificationSuppressedRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning() && session.hasSuppressedCompletionNotifications()) {
      ids.add(session.sessionId || sessionId);
    }
  }
  // 团队普通成员完成任务后只需汇报给 Leader 或相关成员，不触发 pi-web 浏览器/声音完成通知。
  for (const sessionId of listTeamMemberSessionIds()) ids.add(sessionId);
  return [...ids];
}

// ----------------------------------------------------------------------------
// Running-status broadcaster
//
// Pushes the current set of running session ids to subscribers whenever any
// session's running state may have changed. This lets the sidebar receive live
// updates over SSE instead of polling. Listeners live on globalThis so they
// survive Next.js hot-reload.
// ----------------------------------------------------------------------------

function getRunningListeners(): Set<(ids: string[]) => void> {
  if (!globalThis.__piRunningListeners) globalThis.__piRunningListeners = new Set();
  return globalThis.__piRunningListeners;
}

/** Subscribe to running-session-id changes. Returns an unsubscribe function. */
export function subscribeRunningSessions(listener: (ids: string[]) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}


let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, if it changed since the last
 * notification, broadcast it to subscribers.
 */
export function notifyRunningChange(): void {
  const listeners = getRunningListeners();
  if (listeners.size === 0) {
    // A future subscriber receives its own initial snapshot. Clear this one so
    // its first state transition cannot match stale state from an old listener.
    lastRunningSnapshot = "";
    return;
  }
  const ids = getRunningRpcSessionIds();
  const snapshot = JSON.stringify([...ids].sort());
  if (snapshot === lastRunningSnapshot) return;
  lastRunningSnapshot = snapshot;
  for (const listener of listeners) {
    try { listener(ids); } catch { /* ignore listener errors */ }
  }
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure active tools (empty = all disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const { initialModel, allowInitialModelFallback, thinkingLevel: requestedThinkingLevel, thinkingLevelExplicit = true, thinkingLevelModel, fastEnabled } = options;
  let thinkingLevel = requestedThinkingLevel;
  const requestedToolNames = options.toolNames === undefined
    ? undefined
    : validateSessionToolSelection(options.toolNames);
  const registry = getRegistry();
  const locks = getLocks();

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const closingWait = closingRpcSessionWait(sessionId);
  if (closingWait) {
    // Concurrent starts share this lock, then the one start that follows it.
    const waiting: Promise<{ session: AgentSessionWrapper; realSessionId: string }> = closingWait.then(() => {
      if (locks.get(sessionId) === waiting) locks.delete(sessionId);
      return startRpcSession(sessionId, sessionFile, cwd, options);
    });
    locks.set(sessionId, waiting);
    return waiting;
  }

  let sessionManager: SessionManager;
  if (sessionFile) {
    // A shutdown hook can delete the file while this start waits for disposal.
    // SDK open() creates a fresh session for a missing path, so check after that wait.
    if (!existsSync(sessionFile)) {
      invalidateSessionPathCache(sessionId);
      invalidateSessionListCache();
      throw sessionNotFoundError();
    }
    sessionManager = openRuntimeSessionManager(sessionFile);
  } else {
    if (!cwd) throw new Error("cwd is required for a new session");
    sessionManager = SessionManager.create(cwd, undefined);
  }
  attachRuntimeEntryStorage(sessionManager);
  isolateSessionEntryPersistence(sessionManager);
  const sessionCwd = sessionManager.getCwd();
  const sessionEntries = sessionManager.getEntries() as unknown as SessionEntry[];
  const hasPersistedSubagentSnapshot = sessionFile && hasSubagentResourceSnapshot(sessionEntries);
  const subagentResources = sessionFile
    ? readSubagentSessionResources(sessionEntries)
    : null;
  if (hasPersistedSubagentSnapshot && !subagentResources) {
    throw new Error("Invalid subagent resource snapshot");
  }
  // 侧栏直接打开子代理时没有传入父运行时，优先使用仍存活的父会话。
  const parentId = subagentResources ? readSubagentParentSessionId(sessionEntries) : null;
  const parent = parentId ? registry.get(parentId) : undefined;
  const parentModelRuntime = subagentResources
    ? options.parentModelRuntime ?? (parent?.isAlive() ? parent.inner.modelRuntime as ModelRuntime : undefined)
    : undefined;
  const persistedToolNames = subagentResources
    ? undefined
    : readSessionToolSelection(sessionEntries);
  const pinnedToolNames = subagentResources?.tools ?? persistedToolNames ?? requestedToolNames;
  if (!subagentResources && persistedToolNames === undefined && requestedToolNames !== undefined) {
    appendSessionToolSelection(sessionManager, requestedToolNames);
  }
  const subagentLoadsResources = Boolean(
    subagentResources?.loadExtensions || subagentResources?.loadSkills || subagentResources?.codemode || subagentResources?.mcp,
  );
  const chatOnly = pinnedToolNames?.length === 0 && !subagentLoadsResources;
  // A side chat (ADR 0007) starts as a normal session, or as Chat only, with fewer tools.
  const isSideChat = hasSideMetadata(sessionEntries);
  if (isSideChat && !readSideRelation(sessionEntries)) throw new Error("Invalid side chat metadata");
  const sideChatTools = isSideChat && !chatOnly;
  const selectedToolNames = sideChatTools
    ? sideToolNames(pinnedToolNames, sessionManager.getBranch().flatMap((entry) => (
        entry.type === "message" && entry.message.role === "system" ? [entry.message] : []
      )))
    : pinnedToolNames;
  const finishStartingSession = trackStartingSession(sessionCwd);
  const startupStartedAt = performance.now();
  const startupTimings: RpcStartupTimings = {};
  let startupStage = "setup";
  const starting = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    if (!chatOnly) initTheme();
    const agentDir = getAgentDir();

    // Determine which tools to pass based on requested toolNames.
    // Since v0.68.0, session creation expects string[] tool names instead of Tool[] instances.
    // A subagent's tools come from its snapshot (subagentToolOptions() below).
    let toolsOption: string[] | undefined;
    if (!subagentResources && selectedToolNames !== undefined) {
      // toolNames === [] -> "all off" (an empty allow-list disables every tool).
      // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
      // set allowedToolNames to coding builtins only, which filtered every
      // extension/package-provided tool (e.g. subagents, web access) out of the
      // tool registry — so they were unavailable in Pi Web sessions even though the
      // `pi` CLI keeps them. Leaving the allow-list unset lets the SDK register all
      // tools (and activate extension tools); we narrow the ACTIVE set below.
      toolsOption = selectedToolNames.length === 0 ? [] : undefined;
    }

    // Build services first so extension-registered providers are available
    // before the SDK restores the saved model from the session file.
    // Gate untrusted project extensions so opening a repository does not run
    // its .pi/extensions code automatically (see lib/project-trust.ts, #236).
    const trustReloadOptions = subagentResources
      ? subagentLoadsResources
        ? projectTrustReloadOptions(sessionCwd, agentDir)
        : undefined
      : chatOnly
        ? undefined
        : projectTrustReloadOptions(sessionCwd, agentDir);
    // Trusted only by the folder's decision, as `syncProjectTrust()` reads it: created trusted
    // by default, a session that resolves no trust on load (a subagent that loads no
    // resources, Chat only) read the project settings of a folder never trusted.
    const settingsManager = SettingsManager.create(sessionCwd, agentDir, {
      projectTrusted: getProjectTrustStatus(sessionCwd, agentDir).trusted,
    });
    startupStage = "services";
    let stageStartedAt = performance.now();
    const configBeforeStartedAt = performance.now();
    const modelConfigSnapshot = await readModelsConfigSnapshot();
    startupTimings.servicesConfigBefore = elapsedMs(configBeforeStartedAt);
    // Here the allow-list is the point: extensions stay loaded, their tools and what
    // the parent did not have stay out of the registry.
    if (sideChatTools) toolsOption = resolveShellTools(selectedToolNames ?? [], settingsManager.getDefaultTools());
    // Chat-only sessions and subagents that replace Pi's prompt send an exact
    // system prompt. The prompt is resolved at prompt time through this inline
    // extension: it may read the session's context files, which exist only
    // after the session is created, so the getter is filled in below.
    const exactSystemPromptRef: { current?: () => string } = {};
    // Stop 与「已派发、pi 还没接收」提交之间的仲裁，和一个内联扩展一起装进会话。
    const submitGuard = new SubmitGuard();
    const exactSystemPromptExtension = createExactSystemPromptExtension(() => exactSystemPromptRef.current?.());
    // codemode, tool-search, and mcp, as the pi CLI loads them, and the host that decides
    // which MCP servers the session connects (ADR 0006).
    const builtins = subagentResources || chatOnly || sideChatTools
      ? undefined
      : await createPiWebBuiltinExtensions({ agentDir });
    const subagentCodemode = subagentResources?.codemode
      ? await createSubagentCodemodeExtension({
          agentDir,
          cwd: sessionCwd,
          projectTrusted: () => settingsManager.isProjectTrusted(),
        })
      : undefined;
    const subagentMcp = subagentResources?.mcp
      ? await createSubagentMcpExtensions({
          agentDir,
          cwd: sessionCwd,
          projectTrusted: () => settingsManager.isProjectTrusted(),
          codemode: subagentResources.codemode === true,
        })
      : undefined;
    const subagentExactPrompt = subagentResources
      ? subagentResources.exactSystemPrompt ?? (chatOnly ? subagentResources.appendSystemPrompt[0] ?? "" : undefined)
      : undefined;
    const skillsBinding = subagentResources ? createSubagentSkillsBinding({
      loadSkills: subagentResources.loadSkills,
      skills: subagentResources.skills,
      exactSystemPrompt: subagentExactPrompt,
    }) : undefined;
    const subagentProjectCommandExtensions = subagentResources && !chatOnly
      ? createProjectCommandShellExtensions({ cwd: sessionCwd, settings: settingsManager, tools: subagentResources.tools })
      : [];
    const subagentExtensionFactories = [
      ...(parentModelRuntime ? [] : [llamaCppExtension]),
      ...(subagentCodemode ? [subagentCodemode] : []),
      ...(subagentMcp && subagentResources
        ? [...subagentMcp.extensions, createSubagentMcpPolicyExtension(() => subagentResources)]
        : []),
      ...(skillsBinding?.loaderOptions.extensionFactories ?? []),
      ...subagentProjectCommandExtensions,
    ];
    const subagentBaseLoaderOptions = subagentResources
      ? subagentExtensionLoaderOptions(subagentResources, configuredPackageRoots(sessionCwd, agentDir, settingsManager))
      : undefined;
    const subagentExtensionsOverride = subagentBaseLoaderOptions && subagentProjectCommandExtensions.length > 0
      ? (base: Parameters<typeof preferUserProjectCommandExtensions>[0]) => preferUserProjectCommandExtensions(
          subagentBaseLoaderOptions.extensionsOverride ? subagentBaseLoaderOptions.extensionsOverride(base) : base,
        )
      : subagentBaseLoaderOptions?.extensionsOverride;
    let loadedServices: Awaited<ReturnType<typeof createAgentSessionServices>> | null = null;
    const servicesSdkStartedAt = performance.now();
    const services = await createAgentSessionServices({
      cwd: sessionCwd,
      agentDir,
      ...(parentModelRuntime ? { modelRuntime: parentModelRuntime } : {}),
      settingsManager,
      resourceLoaderOptions: subagentResources
        ? {
            ...subagentBaseLoaderOptions,
            ...(subagentExtensionsOverride ? { extensionsOverride: subagentExtensionsOverride } : {}),
            ...skillsBinding!.loaderOptions,
            extensionFactories: subagentExtensionFactories,
            ...subagentPromptLoaderOptions({
              appendSystemPrompt: subagentResources.appendSystemPrompt,
              exactSystemPrompt: subagentExactPrompt,
            }),
          }
        : chatOnly
          ? { ...CHAT_ONLY_RESOURCE_LOADER_OPTIONS, extensionFactories: [exactSystemPromptExtension] }
        : {
            extensionFactories: [
              llamaCppExtension,
              ...(builtins?.extensions ?? []),
              createReadOnlyMcpPolicyExtension(),
              createProjectCommandBashExtension({
                cwd: sessionCwd,
                settings: settingsManager,
              }),
              createDevServerExtension({
                cwd: sessionCwd,
                isEnabled: () => isDevServersEnabled(),
              }),
              createBackgroundCommandExtension({
                cwd: sessionCwd,
                isEnabled: () => isBackgroundCommandsEnabled(),
                shell: settingsManager,
              }),
              createScheduledTaskExtension({
                cwd: sessionCwd,
                isEnabled: () => isScheduledTasksEnabled(),
                ensureScheduler: () => {
                  void import("./scheduled-task-scheduler")
                    .then(({ ensureScheduledTaskScheduler }) => ensureScheduledTaskScheduler())
                    .catch(() => undefined);
                },
              }),
              createProjectCommandPowerShellExtension({ cwd: sessionCwd }),
              createSubagentExtension(
                SUBAGENT_CONTROLLER.extensionRuntime,
                () => listSubagentProfiles(sessionCwd),
                isBuiltInSubagentsEnabled,
              ),
              createTeamExtension({
                sessionId: sessionManager.getSessionId(),
                hasSystemPromptAddonExtension: () =>
                  loadedServices?.resourceLoader.getExtensions().extensions.some(isSystemPromptAddonExtension) ?? false,
              }),
              // 内联扩展排在发现的扩展之后，这道守闸于是是所有 `input` 钩子的最后一道。
              createSubmitGuardExtension(() => submitGuard),
            ],
            extensionsOverride: (base) => preferUserPowerShellExtension(
              preferUserBashExtension(preferPiWebSubagentExtension(base)),
            ),
          },
      ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
    });
    startupTimings.servicesSdk = elapsedMs(servicesSdkStartedAt);
    loadedServices = services;
    if (subagentResources?.codemode
      && !services.resourceLoader.getExtensions().extensions.some((extension) => extension.tools.has("codemode"))) {
      throw new Error("Code mode is unavailable: builtin:codemode was not registered");
    }
    // 第二次读取用于检测 SDK 初始化期间的并发配置变更，不能省略或跨初始化持锁。
    const configAfterStartedAt = performance.now();
    const modelConfigAfterServices = await readModelsConfigSnapshot();
    startupTimings.servicesConfigAfter = elapsedMs(configAfterStartedAt);
    if (modelConfigSnapshot.generation !== modelConfigAfterServices.generation) {
      throw new Error("模型配置在 runtime 创建期间发生变化，请重试");
    }
    startupTimings.services = elapsedMs(stageStartedAt);

    startupStage = "modelScope";
    stageStartedAt = performance.now();
    const enabledModels = services.settingsManager.getEnabledModels();
    const scope = await resolveVisibleModels(services.modelRuntime, enabledModels);
    startupTimings.modelScope = elapsedMs(stageStartedAt);
    // A provider an extension registers only at session_start (lib/deferred-provider-models.ts)
    // has no model in this runtime yet: build on the default, switch once extensions are bound.
    const deferredInitialModel = initialModel && !services.modelRuntime.getModel(initialModel.provider, initialModel.modelId)
      ? findDeferredModel(services.modelRuntime, initialModel.provider, initialModel.modelId)
      : undefined;
    // Chat only loads no extensions, so that switch never comes: refuse the model the browser chose.
    if (chatOnly && deferredInitialModel && !allowInitialModelFallback) {
      throw chatOnlyExtensionModelError(deferredInitialModel.provider, deferredInitialModel.id);
    }
    const defaultProvider = services.settingsManager.getDefaultProvider();
    const defaultModelId = services.settingsManager.getDefaultModel();
    // 系统消息描述运行时提示词，不代表对话已经开始；已有会话优先恢复分支记录的模型。
    const defaultModel = defaultProvider && defaultModelId
      ? { provider: defaultProvider, modelId: defaultModelId }
      : undefined;
    const branch = sessionManager.getBranch();
    const hasExistingMessages = branch.some((entry) => entry.type === "message" && entry.message.role !== "system");
    const isTeamMemberSession = branch.some((entry) => entry.type === "custom" && entry.customType === TEAM_MEMBER_ENTRY_TYPE);
    const savedModel = (hasExistingMessages || isTeamMemberSession)
      ? getLatestModelChange(branch as unknown as SessionEntry[])
      : null;
    const savedTeamThinking = isTeamMemberSession && !hasExistingMessages && !thinkingLevel
      ? (branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel as ThinkingLevel | undefined)
      : undefined;
    const restoredModel = savedModel
      ? services.modelRuntime.getModel(savedModel.provider, savedModel.modelId)
      : undefined;
    // 当前会话的范围解析已经检查过可用性。只有指定了范围外的模型才需要完整名单，
    // 允许回退的请求仍独立核对最新可用性。
    const useVisibleModels = !sessionFile && !chatOnly && !allowInitialModelFallback && (
      !initialModel || scope.visible.some((model) => model.provider === initialModel.provider && model.id === initialModel.modelId)
    );
    const availableModels = useVisibleModels ? scope.visible : await services.modelRuntime.getAvailable();
    const effectiveInitialModel = initialModel && !deferredInitialModel && (
      !allowInitialModelFallback
      || availableModels.some((model) => model.provider === initialModel.provider && model.id === initialModel.modelId)
    ) ? initialModel : undefined;
    const initial = hasExistingMessages
      ? { scopedModels: [...scope.scopedModels] }
      : selectInitialModelScope(scope, {
        ...(effectiveInitialModel ? { requestedModel: effectiveInitialModel } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(thinkingLevel && !thinkingLevelModel ? { thinkingLevel } : {}),
        availableModels,
      });
    const startupModel = restoredModel && services.modelRuntime.hasConfiguredAuth(restoredModel.provider)
      ? restoredModel
      : initial?.model;
    // A registered default the session starts on is in scope with deferred models counted too
    // (globs and exact entries only gain matches), unless the scope fell back to every model.
    const startsOnDefault = Boolean(initial?.model && defaultModel
      && initial.model.provider === defaultModel.provider && initial.model.id === defaultModel.modelId
      && (scope.scopedModels.length > 0 || !enabledModels?.some((pattern) => pattern.trim())));
    // pi's pick with deferred providers counted in, as /api/models shows it (#1240): a deferred
    // model asked for gets its enabledModels pin; with no usable model asked for, the browser shows
    // that pick and sends none, so a deferred pick is switched to as well.
    const deferredStartup = !hasExistingMessages && !chatOnly && (deferredInitialModel || (!effectiveInitialModel && !startsOnDefault))
      ? await findDeferredStartupModel(services.modelRuntime, enabledModels, deferredInitialModel
        ? { requestedModel: { provider: deferredInitialModel.provider, modelId: deferredInitialModel.id } }
        : defaultModel ? { defaultModel } : {})
      : undefined;
    const deferredModel = (hasExistingMessages || (isTeamMemberSession && savedModel))
      ? savedModel && !restoredModel
        ? findDeferredModel(services.modelRuntime, savedModel.provider, savedModel.modelId)
        : undefined
      : deferredInitialModel ?? deferredStartup?.model;
    // 已知启动模型（含延迟 provider 目标）在 SDK 创建前核对，直接以构造参数定档，
    // 避免在 session_start/UI 绑定前额外触发 thinking_level_select。仅未知的 SDK 兜底留到创建后。
    thinkingLevel = thinkingLevelModel
      ? resolveStartupThinkingRecommendation(requestedThinkingLevel, thinkingLevelModel, deferredModel ?? startupModel)
      : requestedThinkingLevel;
    // set_model applies the model's modelThinkingLevels entry, else defaultThinkingLevel, else keeps
    // the current level: the stand-in model's (clamped, or its own pin). Apply what pi's
    // createAgentSession gives this model at startup instead: a resumed session's last saved level,
    // else the default; a new one's requested level, else the model's enabledModels pin, its
    // modelThinkingLevels entry, else the default.
    const deferredSavedStartup = !hasExistingMessages && !chatOnly && isTeamMemberSession && savedModel && !restoredModel
      ? await findDeferredStartupModel(services.modelRuntime, enabledModels, { requestedModel: savedModel })
      : undefined;
    const deferredThinkingPin = deferredModel && deferredSavedStartup && deferredSavedStartup.model === deferredModel
      ? deferredSavedStartup.thinkingLevelPin
      : deferredModel && deferredStartup && deferredStartup.model === deferredModel
        ? deferredStartup.thinkingLevelPin
        : undefined;
    const deferredThinkingLevel = !deferredModel
      ? undefined
      : hasExistingMessages
        ? (branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel as ThinkingLevel | undefined)
          ?? services.settingsManager.getDefaultThinkingLevel()
          ?? SDK_DEFAULT_THINKING_LEVEL
        : thinkingLevel
          ?? savedTeamThinking
          ?? deferredThinkingPin
          ?? services.settingsManager.getModelThinkingLevel(deferredModel.provider, deferredModel.id)
          ?? services.settingsManager.getDefaultThinkingLevel()
          ?? SDK_DEFAULT_THINKING_LEVEL;
    // The extension's model a Chat-only session wanted (saved, chosen or default); a prompt names
    // it when the session ended up with no model at all.
    const chatOnlyExtensionModel = chatOnly
      ? deferredModel ?? (!hasExistingMessages && defaultProvider && defaultModelId
        ? findDeferredModel(services.modelRuntime, defaultProvider, defaultModelId)
        : undefined)
      : undefined;
    startupStage = "sessionCreate";
    stageStartedAt = performance.now();
    // 仅在首次启动（无历史消息）时计算显式思考强度；已有消息的会话交给 SDK 从历史记录恢复。
    const restoredThinkingPin = restoredModel && services.modelRuntime.hasConfiguredAuth(restoredModel.provider)
      ? scope.scopedModels.find(
        (scoped) => scoped.model === restoredModel
          || (scoped.model.provider === restoredModel.provider && scoped.model.id === restoredModel.id),
      )?.thinkingLevel
      : undefined;
    const startupThinkingLevel = hasExistingMessages
      ? undefined
      : (thinkingLevel
        ?? savedTeamThinking
        ?? (restoredModel && services.modelRuntime.hasConfiguredAuth(restoredModel.provider)
          ? (restoredThinkingPin ?? services.settingsManager.getModelThinkingLevel(restoredModel.provider, restoredModel.id))
          : initial.thinkingLevel));
    const { session: inner, modelFallbackMessage } = await createAgentSessionFromServices({
      services,
      sessionManager,
      ...(startupModel ? { model: startupModel } : {}),
      ...(startupThinkingLevel ? { thinkingLevel: startupThinkingLevel } : {}),
      ...(scope.scopedModels.length > 0 ? { scopedModels: [...scope.scopedModels] } : {}),
      ...(subagentResources
        ? subagentToolOptions(subagentResources)
        : toolsOption !== undefined ? { tools: toolsOption } : {}),
    });
    if (!hasExistingMessages && !deferredModel && !startupModel && thinkingLevelModel) {
      // 无默认模型/作用域时由 SDK 兜底选模，不能拿空 startupModel 提前否决正确的推荐。
      thinkingLevel = resolveStartupThinkingRecommendation(requestedThinkingLevel, thinkingLevelModel, inner.model);
      if (thinkingLevel && inner.thinkingLevel !== thinkingLevel) inner.setThinkingLevel(thinkingLevel);
    }
    startupTimings.sessionCreate = elapsedMs(stageStartedAt);

    startupStage = "preferences";
    stageStartedAt = performance.now();
    // 记住默认偏好是附带动作：写 settings.json 撞上并发的文件锁（proper-lockfile 的
    // "Lock file is already being held"）不该让整个会话创建失败，这次运行已经按上面的
    // 显式选择生效，只是「下次新建会话的默认值」没更新。真实场景里连着开多个会话会撞上。
    let persistedPreferences: { modelDefaultChanged: boolean } = { modelDefaultChanged: false };
    try {
      persistedPreferences = await persistExplicitStartupPreferences(
        services.settingsManager,
        {
          ...(effectiveInitialModel && options.initialModelExplicit !== false ? { model: effectiveInitialModel } : {}),
          // 只有显式选择才更新全局默认档位；自动推荐只作用于这个会话。
          ...(thinkingLevel && thinkingLevelExplicit ? { thinkingLevel } : {}),
        },
        {
          ...(inner.model
            ? { model: { provider: inner.model.provider, modelId: inner.model.id } }
            : {}),
          thinkingLevel: inner.thinkingLevel,
          supportsThinking: inner.supportsThinking(),
        },
      );
    } catch (error) {
      console.warn(`[rpc-manager] 未能记住默认偏好，会话按本次选择继续创建：${error instanceof Error ? error.message : String(error)}`);
    }
    startupTimings.preferences = elapsedMs(stageStartedAt);
    if (persistedPreferences.modelDefaultChanged && inner.model) {
      updateCachedDefaultModel(sessionCwd, { provider: inner.model.provider, modelId: inner.model.id });
    }

    // A pinned selection replaces only the coding tools of the SDK's initial loadout, which
    // already holds the extension tools pi activates on registration and whatever
    // `defaultTools` names (such as `+codemode`), so installed extensions stay usable in
    // Pi Web just like in the `pi` CLI.
    if (!subagentResources && !chatOnly) {
      const initialToolNames = inner.getActiveToolNames();
      inner.setActiveToolsByName(
        resolveActiveToolNames(inner, selectedToolNames ?? initialToolNames, initialToolNames),
      );
    }

    skillsBinding?.setActiveToolsGetter(() => inner.getActiveToolNames());
    const exactSystemPrompt = subagentResources
      ? skillsBinding!.getExactSystemPrompt
      : chatOnly
        ? () => contextFilesSystemPrompt(inner.resourceLoader.getAgentsFiles().agentsFiles)
        : undefined;
    exactSystemPromptRef.current = exactSystemPrompt;
    const mcpHost = builtins?.mcpHost ?? subagentMcp?.mcpHost;
    const startupIssues = collectStartupIssues({
      diagnostics: services.diagnostics,
      modelsJsonError: services.modelRuntime.getError(),
      extensions: services.resourceLoader.getExtensions(),
    });
    for (const issue of startupIssues) console.warn(`[pi-web] session ${inner.sessionId}: ${issue.message}`);
    const wrapper = new AgentSessionWrapper(
      inner,
      modelConfigSnapshot.fastModels,
      modelConfigSnapshot.generation,
      {
        exactSystemPrompt,
        chatOnly,
        submitGuard,
        suppressCompletionNotifications: Boolean(subagentResources) || isSideChat,
        ...(subagentResources
          ? { onDirectTurnSettled: (aborted: boolean) => SUBAGENT_CONTROLLER.settleDirectTurn(inner.sessionId, aborted) }
          : {}),
        sideChat: isSideChat,
        subagentSession: Boolean(subagentResources),
        ...(!subagentResources && !isSideChat ? {
          startNewSession: async (id: string, file: string, startOptions: RpcSessionStartOptions) =>
            (await startRpcSession(id, file, undefined, startOptions)).session,
        } : {}),
        persistedSessionFile: Boolean(sessionFile),
        ...(subagentResources || isSideChat ? {} : { startupIssues: limitStartupNotices(startupIssues) }),
        ...(mcpHost ? { mcpHost } : {}),
        ...(chatOnlyExtensionModel ? { chatOnlyExtensionModel } : {}),
      },
    );
    registerRpcWrapper(wrapper);
    if (fastEnabled !== undefined) {
      try {
        await wrapper.send({ type: "set_fast_enabled", enabled: fastEnabled });
      } catch (error) {
        wrapper.destroy();
        throw error;
      }
    }

    const realSessionId = inner.sessionId as string;
    const realSessionFile = inner.sessionFile as string | undefined;
    if (realSessionFile) cacheSessionPath(realSessionId, realSessionFile);
    recordStartRegisteredId(sessionId, realSessionId);

    if (!chatOnly) {
      // create 不等待扩展审批。只有确实需要延迟切模的会话才登记启动模型门槛；
      // 目录发现属于独立后台工作，失败不能把已经选定正确模型的会话锁死。
      if (deferredModel) {
        wrapper.trackStartupModelSwitch({
          provider: deferredModel.provider,
          modelId: deferredModel.id,
          ...(deferredThinkingLevel ? { thinkingLevel: deferredThinkingLevel } : {}),
        });
      }
      void wrapper.whenExtensionsBound().then(() => rememberProviderModels(inner.modelRuntime as ModelRuntime)).catch((error: unknown) => {
        console.warn("[pi-web] provider catalog discovery failed:", error instanceof Error ? error.message : error);
      });
    }
    if (modelFallbackMessage && !chatOnly && inner.model && services.modelRuntime.getModel(inner.model.provider, inner.model.id)) {
      const reportFallback = () => wrapper.addStartupIssue({ type: "warning", message: modelFallbackMessage });
      // 延迟提供商绑定后仍无法还原，才报告实际采用的占位模型。
      if (deferredModel) void wrapper.waitForStartupModelSwitch().catch(reportFallback);
      else reportFallback();
    }

    console.info("[pi-web] RPC session startup", {
      sessionId: realSessionId,
      cwd: sessionCwd,
      existingSession: Boolean(sessionFile),
      total: elapsedMs(startupStartedAt),
      ...startupTimings,
    });
    wrapper.restoreQueueAfterFailedDeletion();
    return { session: wrapper, realSessionId };
  })().catch((error) => {
    console.error("[pi-web] RPC session startup failed", {
      cwd: sessionCwd,
      existingSession: Boolean(sessionFile),
      stage: startupStage,
      total: elapsedMs(startupStartedAt),
      ...startupTimings,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }).finally(() => {
    locks.delete(sessionId);
    forgetStartRegisteredId(sessionId);
    finishStartingSession();
  });

  locks.set(sessionId, starting);
  return starting;
}
