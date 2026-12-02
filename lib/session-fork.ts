import { basename, join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import {
  SessionManager,
  type SessionEntry,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { randomBytes, randomUUID } from "node:crypto";
import { writePrivateFileCreateAtomicSync } from "./atomic-file";
import { SIDE_SESSION_NAME } from "./session-family";
import { createSessionToolSelectionEntry, readSessionToolSelection } from "./session-tool-selection";
import { createSideBoundaryEntry, createSideMetadataEntry, readSideRelation } from "./side-session";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents";
import type { SessionEntry as WebSessionEntry } from "./types";

export interface ForkedSession {
  newSessionId: string;
  newSessionFile: string;
}

function isMessageEntry(entry: SessionEntry): entry is SessionMessageEntry {
  return entry.type === "message";
}

type ToolResultEntry = SessionMessageEntry & {
  message: Extract<SessionMessageEntry["message"], { role: "toolResult" }>;
};

function isToolResultEntry(entry: SessionEntry): entry is ToolResultEntry {
  return isMessageEntry(entry) && entry.message.role === "toolResult";
}

/** 从 SDK 原始 assistant 消息中提取工具调用 ID。 */
function getToolCallIds(entry: SessionMessageEntry): string[] {
  if (entry.message.role !== "assistant") return [];
  return entry.message.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
}

/**
 * 工具结果是 assistant 后续的独立树节点。分叉 assistant 时必须把本轮所有
 * 工具结果一并纳入，否则新会话会留下无法恢复的未完成工具调用。
 */
function resolveAssistantLeaf(entry: SessionMessageEntry, entries: SessionEntry[]): string {
  const pendingToolCallIds = new Set(getToolCallIds(entry));
  if (pendingToolCallIds.size === 0) return entry.id;

  let leafId = entry.id;
  while (pendingToolCallIds.size > 0) {
    const result = entries.find((candidate): candidate is ToolResultEntry => (
      candidate.parentId === leafId
      && isToolResultEntry(candidate)
      && pendingToolCallIds.has(candidate.message.toolCallId)
    ));
    if (!result) {
      throw new Error("Cannot fork an assistant message with unfinished tool calls");
    }
    pendingToolCallIds.delete(result.message.toolCallId);
    leafId = result.id;
  }
  return leafId;
}

/** 拒绝复制仍有工具调用等待结果的分支，避免生成无法继续的会话历史。 */
function assertCompleteToolCallHistory(branch: SessionEntry[]): void {
  const pendingToolCallIds = new Set<string>();
  for (const entry of branch) {
    if (isMessageEntry(entry) && entry.message.role === "assistant") {
      for (const toolCallId of getToolCallIds(entry)) pendingToolCallIds.add(toolCallId);
      continue;
    }
    if (isToolResultEntry(entry)) pendingToolCallIds.delete(entry.message.toolCallId);
  }
  if (pendingToolCallIds.size > 0) {
    throw new Error("Cannot clone a branch with unfinished tool calls");
  }
}

/** 压缩边界之前且未被保留的原始消息不属于克隆后的有效模型上下文。 */
function getCloneValidationBranch(branch: SessionEntry[]): SessionEntry[] {
  const compactionIndex = branch.findLastIndex((entry) => entry.type === "compaction");
  if (compactionIndex < 0) return branch;

  const compaction = branch[compactionIndex] as SessionEntry & { firstKeptEntryId?: unknown };
  const firstKeptIndex = typeof compaction.firstKeptEntryId === "string"
    ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId)
    : -1;
  return [
    ...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
    ...branch.slice(compactionIndex + 1),
  ];
}

/** SDK 可能延迟写盘，统一从 manager 序列化完整 JSONL。 */
function serializeSession(manager: SessionManager): string {
  const header = manager.getHeader();
  if (!header) throw new Error("Forked session is missing its header");
  return [header, ...manager.getEntries()]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n";
}

function validateSessionFile(sessionFile: string, sessionDir: string, expectedSessionId: string): void {
  const reopened = SessionManager.open(sessionFile, sessionDir);
  if (reopened.getSessionId() !== expectedSessionId) {
    throw new Error("Forked session ID changed after persistence");
  }
}

/** 发布失败不取得最终路径所有权；发布成功后的校验失败才回滚目标。 */
function publishValidatedSession(
  content: string,
  finalSessionFile: string,
  sessionDir: string,
  expectedSessionId: string,
): void {
  writePrivateFileCreateAtomicSync(finalSessionFile, content);
  try {
    validateSessionFile(finalSessionFile, sessionDir, expectedSessionId);
  } catch (error) {
    try {
      unlinkSync(finalSessionFile);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
    }
    throw error;
  }
}

/**
 * 创建独立会话文件。成功返回时文件一定已落盘且可用相同 ID 立即重新打开。
 * 此服务不修改运行中的 AgentSession，也不处理前端草稿。
 */
export function createForkedSession(sourceSessionFile: string, entryId: string): ForkedSession {
  const sourceManager = SessionManager.open(sourceSessionFile);
  const entries = sourceManager.getEntries();
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry || !isMessageEntry(entry)) throw new Error("Invalid message entry ID for forking");

  const role = entry.message.role;
  if (role !== "user" && role !== "assistant") {
    throw new Error("Only user or assistant messages can be forked");
  }

  const sessionDir = sourceManager.getSessionDir();
  const stagingDir = mkdtempSync(join(sessionDir, ".pi-web-fork-"));
  let prepared: { content: string; fileName: string; sessionId: string };
  try {
    let forkedManager: SessionManager;
    let stagedSessionFile: string;

    if (role === "user" && !entry.parentId) {
      forkedManager = SessionManager.create(sourceManager.getCwd(), stagingDir);
      const path = forkedManager.newSession({ parentSession: sourceSessionFile });
      if (!path) throw new Error("Failed to create an empty forked session");
      stagedSessionFile = path;
    } else {
      const leafId = role === "user"
        ? entry.parentId!
        : resolveAssistantLeaf(entry, entries);
      // SDK 只能以替换语义写分支，先限制在唯一暂存目录，避免触碰真实会话路径。
      forkedManager = SessionManager.open(sourceSessionFile, stagingDir);
      const path = forkedManager.createBranchedSession(leafId);
      if (!path) throw new Error("Failed to create forked session");
      stagedSessionFile = path;
    }

    const sessionId = forkedManager.getSessionId();
    if (!existsSync(stagedSessionFile)) {
      writePrivateFileCreateAtomicSync(stagedSessionFile, serializeSession(forkedManager));
    }
    validateSessionFile(stagedSessionFile, stagingDir, sessionId);
    prepared = {
      content: readFileSync(stagedSessionFile, "utf8"),
      fileName: basename(stagedSessionFile),
      sessionId,
    };
  } finally {
    // Commit 前完成所有暂存清理；此后不再执行可能覆盖成功返回的资源清理。
    rmSync(stagingDir, { recursive: true, force: true });
  }

  const newSessionFile = join(sessionDir, prepared.fileName);
  publishValidatedSession(prepared.content, newSessionFile, sessionDir, prepared.sessionId);
  return { newSessionId: prepared.sessionId, newSessionFile };
}

/** 将当前分支完整复制为独立会话，源会话及其运行实例保持不变。 */
export function createClonedSession(
  sourceSessionFile: string,
  leafId: string,
  options: { allowWithoutAssistant?: boolean; allowUnfinishedToolCalls?: boolean } = {},
): ForkedSession {
  const sourceManager = SessionManager.open(sourceSessionFile);
  const branch = sourceManager.getBranch(leafId);
  if (!options.allowWithoutAssistant && !branch.some((entry) => isMessageEntry(entry) && entry.message.role === "assistant")) {
    throw new Error("Cannot clone an empty or assistant-free session branch");
  }
  if (!options.allowUnfinishedToolCalls) assertCompleteToolCallHistory(getCloneValidationBranch(branch));

  const sessionDir = sourceManager.getSessionDir();
  const stagingDir = mkdtempSync(join(sessionDir, ".pi-web-clone-"));
  let prepared: { content: string; fileName: string; sessionId: string };
  try {
    const clonedManager = SessionManager.open(sourceSessionFile, stagingDir);
    const stagedSessionFile = clonedManager.createBranchedSession(leafId);
    if (!stagedSessionFile) throw new Error("Failed to clone current session branch");
    const sessionId = clonedManager.getSessionId();
    if (!existsSync(stagedSessionFile)) {
      writePrivateFileCreateAtomicSync(stagedSessionFile, serializeSession(clonedManager));
    }
    validateSessionFile(stagedSessionFile, stagingDir, sessionId);
    prepared = {
      content: readFileSync(stagedSessionFile, "utf8"),
      fileName: basename(stagedSessionFile),
      sessionId,
    };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  const newSessionFile = join(sessionDir, prepared.fileName);
  publishValidatedSession(prepared.content, newSessionFile, sessionDir, prepared.sessionId);
  return { newSessionId: prepared.sessionId, newSessionFile };
}

export type SessionForkRefusal = "not_found" | "unsaved" | "empty" | "subagent" | "side" | "cwd-invalid" | "cwd-exists";

/** A fork route refusal, its code the client's translated notice. */
export class SessionForkError extends Error {
  constructor(readonly code: SessionForkRefusal, message: string) {
    super(message);
    this.name = "SessionForkError";
  }
}

/**
 * The current branch copied as a side chat (ADR 0007, `lib/side-session.ts`): the metadata entry
 * goes directly after the header, where the list's bounded head read finds it, with the first
 * copied entry chained under it, and the hidden boundary message goes last, as the new leaf. The
 * tool pin is written again before the boundary: one set on another branch still binds the side
 * chat. The copy has no wrapper yet, so this is the only rewrite it ever gets. The copy itself
 * goes through the fork's staged publish (`createClonedSession()`), so a running source is safe.
 */
export function createSideSession(
  sourcePath: string,
  liveLeafId?: string | null,
  name: string = SIDE_SESSION_NAME,
): { sessionId: string; path: string } {
  const copy = copySessionBranch(sourcePath, liveLeafId, () => name);
  const [header, first, ...rest] = readFileSync(copy.path, "utf8").trimEnd().split("\n");
  const firstEntry = JSON.parse(first) as { parentId?: string | null };
  const metadata = createSideMetadataEntry(copy.sourceSessionId, `side-${randomUUID()}`, firstEntry.parentId ?? null);
  firstEntry.parentId = metadata.id;
  const leaf = JSON.parse(rest.at(-1) ?? first) as { id: string };
  const pin = copy.toolSelection && createSessionToolSelectionEntry(copy.toolSelection, `side-tools-${randomUUID()}`, leaf.id);
  const boundary = createSideBoundaryEntry(`side-boundary-${randomUUID()}`, pin?.id ?? leaf.id);
  const added = [...(pin ? [pin] : []), boundary].map((entry) => JSON.stringify(entry));
  writeFileSync(copy.path, [header, JSON.stringify(metadata), JSON.stringify(firstEntry), ...rest, ...added].join("\n") + "\n", { encoding: "utf8" });
  return { sessionId: copy.sessionId, path: copy.path };
}

/**
 * pi's Fork for a session whose folder is gone (pi 1.5.2, `switchToForkedSession()`):
 * `SessionManager.forkFrom()` copies the whole file, every branch and its
 * `session_info` names, into a new session of `targetCwd`, filed under that
 * folder's session directory, header `parentSession` = the source. The source
 * stays as it was. Like the sidebar's Fork, it runs on disk with no runtime,
 * and refuses what that refuses: a subagent's or side chat's metadata would
 * fold the copy into a family it no longer belongs to. Offered only where pi
 * offers it: a source whose own folder still exists is refused (`cwd-exists`).
 */
export function forkSessionIntoCwd(sourcePath: string, targetCwd: string): { sessionId: string; path: string } {
  if (!existsSync(sourcePath)) throw new SessionForkError("not_found", "Session not found");
  let isDirectory = false;
  try {
    isDirectory = statSync(targetCwd).isDirectory();
  } catch {
    // Missing or unreadable: refused below.
  }
  if (!isDirectory) throw new SessionForkError("cwd-invalid", `Directory does not exist: ${targetCwd}`);

  const source = SessionManager.open(sourcePath);
  const sourceCwd = source.getCwd();
  if (sourceCwd && existsSync(sourceCwd)) {
    throw new SessionForkError("cwd-exists", `The session's folder still exists: ${sourceCwd}`);
  }
  const entries = source.getEntries() as unknown as WebSessionEntry[];
  if (readSubagentRun(entries, "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  if (readSideRelation(entries)) throw new SessionForkError("side", "A side chat cannot be forked");
  if (!entries.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }

  const fork = SessionManager.forkFrom(sourcePath, targetCwd);
  const path = fork.getSessionFile();
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  return { sessionId: fork.getSessionId(), path };
}

function copySessionBranch(
  sourcePath: string,
  liveLeafId: string | null | undefined,
  nameFor: (source: SessionManager) => string | undefined,
): { sessionId: string; path: string; name: string | undefined; sourceSessionId: string; toolSelection: string[] | undefined } {
  const live = liveLeafId !== undefined;
  if (!existsSync(sourcePath)) {
    throw live
      ? new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.")
      : new SessionForkError("not_found", "Session not found");
  }
  const manager = SessionManager.open(sourcePath);
  const leafId = live ? liveLeafId : manager.getLeafId();
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  if (!manager.getEntry(leafId)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }
  const branch = manager.getBranch(leafId);
  if (branch.some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  // Forking a side chat would leak its parent's context into a visible session (ADR 0007).
  if (readSideRelation(branch as unknown as WebSessionEntry[])) {
    throw new SessionForkError("side", "A side chat cannot be forked");
  }
  // 只有 shell 命令的分支也能分出侧聊（pi-web 保留这类会话）。
  if (!branch.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }
  const sourceSessionId = manager.getSessionId();
  const toolSelection = readSessionToolSelection(manager.getEntries() as unknown as WebSessionEntry[]);
  // 来源运行中，工具结果尚未写入是常态。侧聊只把继承内容当背景，不会接着执行；
  // 缺结果的调用由 pi-ai 发送前补齐。
  const copy = createClonedSession(sourcePath, leafId, { allowWithoutAssistant: true, allowUnfinishedToolCalls: true });
  const copyName = nameFor(manager);
  if (copyName) {
    const lines = readFileSync(copy.newSessionFile, "utf8").trimEnd().split("\n");
    const last = JSON.parse(lines.at(-1)!) as { id?: string };
    const named = {
      type: "session_info",
      id: `side-name-${randomUUID()}`,
      parentId: last.id ?? null,
      timestamp: new Date().toISOString(),
      name: copyName,
    };
    writeFileSync(copy.newSessionFile, [...lines, JSON.stringify(named)].join("\n") + "\n", "utf8");
  }
  return { sessionId: copy.newSessionId, path: copy.newSessionFile, name: copyName, sourceSessionId, toolSelection };
}
