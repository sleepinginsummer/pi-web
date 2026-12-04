import { basename, dirname, join } from "node:path";
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdtempSync, openSync, readSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  SessionManager,
  type SessionEntry,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { randomBytes, randomUUID } from "node:crypto";
import { SIDE_SESSION_NAME } from "./session-family";
import { createSessionToolSelectionEntry, readSessionToolSelection } from "./session-tool-selection";
import { createSideBoundaryEntry, createSideMetadataEntry, readSideRelation } from "./side-session";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents";
import type { SessionEntry as WebSessionEntry } from "./types";
import {
  FORK_TRUNCATE_MIN_BYTES,
  readFirstLineSync,
  readHeadLinesSync,
  readLastLineSync,
  rewriteFileHeadSync,
  rewriteFirstLineSync,
  scanForkSource,
  shouldTruncateFork,
  writeForkTruncatedSource,
  type ForkCut,
} from "./session-fork-truncate";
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

/** 校验时允许全量解析的上限；更大的文件只核对首行与末行，避免为了校验再占一份内存。 */
const FULL_VALIDATE_MAX_BYTES = 32 * 1024 * 1024;

/** 调用方已经用存活的 SessionManager 解析过条目时，把结果传进来就不必再解析一遍源文件。 */
export interface ForkSourceContext {
  entries?: readonly SessionEntry[];
  /** 截断点：体积够大时只复制压缩之后的历史，模型上下文与整份复制一致。 */
  cut?: ForkCut | null;
  /** 目标分支上的模型/思考强度条目（`forkPlanFor()` 给出）：按文件顺序取会拿到别的分支。 */
  modelLines?: readonly string[];
}

/** 分支（根到叶）的本地实现，与 SDK 的 getBranch 同构；给定了内存条目时不再打开会话文件。 */
function branchFor(entries: readonly SessionEntry[], leafId: string): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const path: SessionEntry[] = [];
  const visited = new Set<string>();
  let cursor = byId.get(leafId);
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    path.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return path.reverse();
}

/**
 * 解析 Fork 目标的角色与真正的复制终点。
 * user 消息复制它之前的历史；assistant 消息连同本轮的工具结果一起复制。
 */
export function forkLeafFor(
  entries: readonly SessionEntry[],
  entryId: string,
): { role: "user" | "assistant"; leafId: string | null } {
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry || !isMessageEntry(entry)) throw new Error("Invalid message entry ID for forking");
  const role = entry.message.role;
  if (role !== "user" && role !== "assistant") {
    throw new Error("Only user or assistant messages can be forked");
  }
  if (role === "user") return { role, leafId: entry.parentId ?? null };
  return { role, leafId: resolveAssistantLeaf(entry, entries as SessionEntry[]) };
}

/** SDK 可能延迟写盘，统一从 manager 逐行落盘，不拼整份字符串。 */
function writeSessionLines(manager: SessionManager, filePath: string): void {
  const header = manager.getHeader();
  if (!header) throw new Error("Forked session is missing its header");
  const fd = openSync(filePath, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(header)}\n`);
    for (const entry of manager.getEntries()) writeSync(fd, `${JSON.stringify(entry)}\n`);
  } finally {
    closeSync(fd);
  }
}

/** 源会话文件 header 里的工作目录；没有 sourceManager 时用它，绝不退回服务进程的 cwd。 */
function readSourceCwd(sourceSessionFile: string): string {
  try {
    const header = JSON.parse(readFirstLineSync(sourceSessionFile)) as { cwd?: unknown };
    if (typeof header.cwd === "string" && header.cwd) return header.cwd;
  } catch {
    // header 读不出来时交由 SDK 的默认目录处理。
  }
  return process.cwd();
}

/** 大文件只读首行与末行：确认 header 的 id 正确、文件以完整条目收尾。 */
function validateLargeSessionFile(sessionFile: string, expectedSessionId: string): void {
  const header = JSON.parse(readFirstLineSync(sessionFile)) as { type?: unknown; id?: unknown };
  if (header.type !== "session" || header.id !== expectedSessionId) {
    throw new Error("Forked session ID changed after persistence");
  }
  // 直接查最后一个字节是不是换行，避免只读固定窗口时把超长末行截成半条 JSON。
  const size = statSync(sessionFile).size;
  const fd = openSync(sessionFile, "r");
  try {
    const last = Buffer.allocUnsafe(1);
    const read = readSync(fd, last, 0, 1, size - 1);
    if (read !== 1 || last[0] !== 0x0a) throw new Error("Forked session file is truncated");
  } finally {
    closeSync(fd);
  }
  const lastLine = readLastLineSync(sessionFile);
  if (!lastLine.trim()) throw new Error("Forked session file is empty");
  const entry = JSON.parse(lastLine) as { id?: unknown };
  if (typeof entry.id !== "string") throw new Error("Forked session file is truncated");
}

function validateSessionFile(sessionFile: string, sessionDir: string, expectedSessionId: string): void {
  if (statSync(sessionFile).size > FULL_VALIDATE_MAX_BYTES) {
    validateLargeSessionFile(sessionFile, expectedSessionId);
    return;
  }
  const reopened = SessionManager.open(sessionFile, sessionDir);
  if (reopened.getSessionId() !== expectedSessionId) {
    throw new Error("Forked session ID changed after persistence");
  }
}

/**
 * 把暂存文件发布到最终路径：chmod 0600 之后用硬链接做 create-only 原子发布。
 * 不再把整份内容读成字符串再写一遍——那份字符串本身就是 400MB 会话的隐患。
 */
function publishStagedSession(
  stagedSessionFile: string,
  finalSessionFile: string,
  sessionDir: string,
  expectedSessionId: string,
): void {
  chmodSync(stagedSessionFile, 0o600);
  linkSync(stagedSessionFile, finalSessionFile);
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
 * 截断源：把「压缩摘要 + 保留段」写成临时文件，后续 SDK 投影只需要处理这几 MB。
 * 没有截断点或不值得截断时直接返回原文件（cleanup 是空操作）。
 */
function stagedForkSource(options: {
  sourceSessionFile: string;
  cut?: ForkCut | null;
  modelLines?: readonly string[];
}): { path: string; cleanup: () => void } {
  const { sourceSessionFile, cut, modelLines } = options;
  const noop = () => {};
  if (!cut) return { path: sourceSessionFile, cleanup: noop };
  const size = statSync(sourceSessionFile).size;
  if (size < FORK_TRUNCATE_MIN_BYTES) return { path: sourceSessionFile, cleanup: noop };
  const scan = scanForkSource(sourceSessionFile, cut);
  if (!scan) return { path: sourceSessionFile, cleanup: noop };
  if (!shouldTruncateFork(size, size - scan.firstKeptOffset)) {
    return { path: sourceSessionFile, cleanup: noop };
  }
  const tempDir = mkdtempSync(join(tmpdir(), "pi-web-fork-src-"));
  const tempFile = join(tempDir, "source.jsonl");
  try {
    writeForkTruncatedSource({
      sourceFile: sourceSessionFile,
      destinationFile: tempFile,
      headerLine: readFirstLineSync(sourceSessionFile),
      scan,
      modelLines,
    });
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  return { path: tempFile, cleanup: () => rmSync(tempDir, { recursive: true, force: true }) };
}

/** 截断只在「叶子和压缩条目位于同一条分支」时成立；不成立就退回整份复制。 */
class ForkTruncationMismatch extends Error {}

/** 在暂存目录里生成分支文件；先试截断源，命中不了压缩边界再退回完整历史。 */
function branchStagedSession(options: {
  sourceSessionFile: string;
  stagingDir: string;
  leafId: string;
  cut?: ForkCut | null;
  modelLines?: readonly string[];
}): { stagedSessionFile: string; sessionId: string } {
  const { sourceSessionFile, stagingDir, leafId, cut, modelLines } = options;
  const attempt = (useCut: boolean) => {
    const source = stagedForkSource({ sourceSessionFile, cut: useCut ? cut : null, modelLines });
    try {
      const manager = SessionManager.open(source.path, stagingDir);
      const stagedSessionFile = manager.createBranchedSession(leafId);
      if (!stagedSessionFile) throw new Error("Failed to create forked session");
      // 只有 shell 命令等没有对话的分支，SDK 推迟写盘；这里按同一份条目补写。
      if (!existsSync(stagedSessionFile)) writeSessionLines(manager, stagedSessionFile);
      if (source.path !== sourceSessionFile) {
        const branch = branchFor(manager.getEntries(), leafId);
        if (!cut || !branch.some((entry) => entry.id === cut.compactionEntryId)) {
          throw new ForkTruncationMismatch("Truncated fork lost its compaction boundary");
        }
        // 截断源是临时文件，`parentSession` 必须指回真正的源会话，否则侧栏归不到父会话下。
        const header = JSON.parse(readFirstLineSync(stagedSessionFile)) as Record<string, unknown>;
        header.parentSession = sourceSessionFile;
        rewriteFirstLineSync(stagedSessionFile, JSON.stringify(header));
      }
      return { stagedSessionFile, sessionId: manager.getSessionId() };
    } finally {
      source.cleanup();
    }
  };
  if (!cut) return attempt(false);
  try {
    return attempt(true);
  } catch (error) {
    if (!(error instanceof ForkTruncationMismatch)) throw error;
    console.warn("[pi-web] 截断 Fork 未命中压缩边界，退回完整复制", { sourceSessionFile });
    return attempt(false);
  }
}

/**
 * 创建独立会话文件。成功返回时文件一定已落盘且可用相同 ID 立即重新打开。
 * 此服务不修改运行中的 AgentSession，也不处理前端草稿。
 *
 * `context.entries` 由存活会话传入时不再解析源文件；`context.cut` 让超大会话只复制
 * 最后一次压缩之后的历史（模型上下文与整份复制完全一致）。
 */
export function createForkedSession(
  sourceSessionFile: string,
  entryId: string,
  context: ForkSourceContext = {},
): ForkedSession {
  const sourceManager = context.entries ? null : SessionManager.open(sourceSessionFile);
  const entries = context.entries ?? sourceManager!.getEntries();
  const { role, leafId } = forkLeafFor(entries, entryId);
  const entry = entries.find((candidate) => candidate.id === entryId) as SessionMessageEntry;
  const sessionDir = sourceManager ? sourceManager.getSessionDir() : dirname(sourceSessionFile);
  const stagingDir = mkdtempSync(join(sessionDir, ".pi-web-fork-"));
  try {
    let stagedSessionFile: string;
    let sessionId: string;
    let emptyManager: SessionManager | null = null;
    if (role === "user" && !entry.parentId) {
      // 首条用户消息分叉：只留 header，没有历史可复制。
      // 目录必须来自源会话 header：传了 context.entries 时没有 sourceManager，不能退回 process.cwd()。
      const sourceCwd = sourceManager?.getCwd() ?? readSourceCwd(sourceSessionFile);
      const forkedManager = SessionManager.create(sourceCwd, stagingDir);
      const path = forkedManager.newSession({ parentSession: sourceSessionFile });
      if (!path) throw new Error("Failed to create an empty forked session");
      stagedSessionFile = path;
      sessionId = forkedManager.getSessionId();
      emptyManager = forkedManager;
    } else {
      const staged = branchStagedSession({
        sourceSessionFile,
        stagingDir,
        leafId: leafId!,
        cut: context.cut ?? null,
        modelLines: context.modelLines,
      });
      stagedSessionFile = staged.stagedSessionFile;
      sessionId = staged.sessionId;
    }
    if (!existsSync(stagedSessionFile)) {
      // SDK 只有「路径已存在」时才写过盘，这里补齐空分支/未落盘的情况。
      if (!emptyManager) throw new Error("Forked session file was not written");
      writeSessionLines(emptyManager, stagedSessionFile);
    }
    validateSessionFile(stagedSessionFile, stagingDir, sessionId);
    const newSessionFile = join(sessionDir, basename(stagedSessionFile));
    publishStagedSession(stagedSessionFile, newSessionFile, sessionDir, sessionId);
    return { newSessionId: sessionId, newSessionFile };
  } finally {
    // 硬链接发布后暂存文件与目标共享 inode，删除暂存目录不影响已发布内容。
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** 将当前分支完整复制为独立会话，源会话及其运行实例保持不变。 */
export function createClonedSession(
  sourceSessionFile: string,
  leafId: string,
  options: ForkSourceContext & { allowWithoutAssistant?: boolean; allowUnfinishedToolCalls?: boolean } = {},
): ForkedSession {
  const sourceManager = options.entries ? null : SessionManager.open(sourceSessionFile);
  const entries = (options.entries ?? sourceManager!.getEntries()) as SessionEntry[];
  const branch = branchFor(entries, leafId);
  if (!options.allowWithoutAssistant && !branch.some((entry) => isMessageEntry(entry) && entry.message.role === "assistant")) {
    throw new Error("Cannot clone an empty or assistant-free session branch");
  }
  if (!options.allowUnfinishedToolCalls) assertCompleteToolCallHistory(getCloneValidationBranch(branch));

  const sessionDir = sourceManager ? sourceManager.getSessionDir() : dirname(sourceSessionFile);
  const stagingDir = mkdtempSync(join(sessionDir, ".pi-web-clone-"));
  try {
    const staged = branchStagedSession({
      sourceSessionFile,
      stagingDir,
      leafId,
      cut: options.cut ?? null,
      modelLines: options.modelLines,
    });
    validateSessionFile(staged.stagedSessionFile, stagingDir, staged.sessionId);
    const newSessionFile = join(sessionDir, basename(staged.stagedSessionFile));
    publishStagedSession(staged.stagedSessionFile, newSessionFile, sessionDir, staged.sessionId);
    return { newSessionId: staged.sessionId, newSessionFile };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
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
  context: ForkSourceContext = {},
): { sessionId: string; path: string } {
  const copy = copySessionBranch(sourcePath, liveLeafId, () => name, context);
  try {
    const [header, first] = readHeadLinesSync(copy.path, 2);
    const firstEntry = JSON.parse(first) as { parentId?: string | null };
    const metadata = createSideMetadataEntry(copy.sourceSessionId, `side-${randomUUID()}`, firstEntry.parentId ?? null);
    firstEntry.parentId = metadata.id;
    const leafId = (JSON.parse(readLastLineSync(copy.path)) as { id?: string }).id ?? "";
    // 顺序必须是：工具集 → 名字 → 边界，边界永远是新的叶。
    const pin = copy.toolSelection && createSessionToolSelectionEntry(copy.toolSelection, `side-tools-${randomUUID()}`, leafId);
    const named = copy.name ? {
      type: "session_info",
      id: `side-name-${randomUUID()}`,
      parentId: pin?.id ?? leafId,
      timestamp: new Date().toISOString(),
      name: copy.name,
    } : undefined;
    const boundary = createSideBoundaryEntry(`side-boundary-${randomUUID()}`, named?.id ?? pin?.id ?? leafId);
    // 只换头部两行（header + 首条记录），其余内容按原样搬过去，不整份读进内存。
    rewriteFileHeadSync(copy.path, 2, [header, JSON.stringify(metadata), JSON.stringify(firstEntry)]);
    const added = [pin, named, boundary]
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      .map((entry) => `${JSON.stringify(entry)}\n`)
      .join("");
    appendFileSync(copy.path, added, "utf8");
    return { sessionId: copy.sessionId, path: copy.path };
  } catch (error) {
    // 副本已经发布：后处理失败必须删掉它，否则会留下一个没有侧聊元数据的普通副本。
    try {
      unlinkSync(copy.path);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[pi-web] 侧聊副本清理失败", cleanupError);
    }
    throw error;
  }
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
  nameFor: () => string | undefined,
  context: ForkSourceContext = {},
): { sessionId: string; path: string; name: string | undefined; sourceSessionId: string; toolSelection: string[] | undefined } {
  const live = liveLeafId !== undefined;
  if (!existsSync(sourcePath)) {
    throw live
      ? new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.")
      : new SessionForkError("not_found", "Session not found");
  }
  // 存活会话把条目传进来时不必再解析源文件；没有活动叶（纯文件操作）仍需 manager。
  const useMemory = Boolean(context.entries) && live;
  const manager = useMemory ? null : SessionManager.open(sourcePath);
  const entries = (context.entries ?? manager!.getEntries()) as unknown as WebSessionEntry[];
  const leafId = live ? liveLeafId : manager!.getLeafId();
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  const leafExists = useMemory
    ? entries.some((entry) => entry.id === leafId)
    : Boolean(manager!.getEntry(leafId));
  if (!leafExists) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }
  const branch = useMemory
    ? branchFor(entries as unknown as SessionEntry[], leafId) as unknown as WebSessionEntry[]
    : manager!.getBranch(leafId) as unknown as WebSessionEntry[];
  if (branch.some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  // Forking a side chat would leak its parent's context into a visible session (ADR 0007).
  if (readSideRelation(branch)) {
    throw new SessionForkError("side", "A side chat cannot be forked");
  }
  // 只有 shell 命令的分支也能分出侧聊（pi-web 保留这类会话）。
  if (!branch.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }
  const sourceSessionId = manager
    ? manager.getSessionId()
    : (JSON.parse(readFirstLineSync(sourcePath)) as { id?: string }).id ?? "";
  const toolSelection = readSessionToolSelection(entries);
  const copyName = nameFor();
  // 来源运行中，工具结果尚未写入是常态。侧聊只把继承内容当背景，不会接着执行；
  // 缺结果的调用由 pi-ai 发送前补齐。
  const copy = createClonedSession(sourcePath, leafId, {
    ...context,
    allowWithoutAssistant: true,
    allowUnfinishedToolCalls: true,
  });
  return { sessionId: copy.newSessionId, path: copy.newSessionFile, name: copyName, sourceSessionId, toolSelection };
}
