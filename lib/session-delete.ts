import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stopBackgroundCommandsForSession } from "./background-commands";
import {
  stopSubagentForDeletion, forgetDeletionQueue, getRpcSession, getRpcStartingSessionIds,
  getLiveSubagentLinks, resolveSessionShutdownDeadlineMs,
} from "./rpc-manager";
import { getLiveSubagentStatus } from "./subagent-runtime";
import { forgetSessionRun } from "./restart-recovery";
import { deleteScheduledTasksForSession } from "./scheduled-tasks";
import { deleteSessionContentIndex } from "./session-content-index";
import { queueTrashSessionTitle } from "./session-file-title";
import { listSessionsIncremental } from "./session-list-scanner";
import { sessionPathKey } from "./session-path";
import {
  getAgentDir,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  invalidateSessionPathCache,
  readSubagentLink,
  readSessionHeader,
  readSessionHeaderLocation,
  resolveSessionPath,
} from "./session-reader";
import { removeSidebarPreferenceIds } from "./sidebar-preferences";
import { SUBAGENT_META_TYPE } from "./subagents";
import { getTrashDir, trashSessionFile } from "./trash";

export type SessionDeleteMode = "archive" | "permanent";

export interface DeleteOrArchiveSessionResult {
  found: boolean;
  deletedSessionIds: string[];
  trashedName?: string;
}

export interface SessionArchiveOptions {
  /** 所有运行时关闭后，在调用方的事务内移走文件；回调抛错时恢复原路径。 */
  aroundArchive: (publishArchive: () => void) => Promise<void>;
}

type SubagentLink = NonNullable<ReturnType<typeof readSubagentLink>>;

function probeSubagentLink(path: string): SubagentLink | null {
  try {
    return readSubagentLink(path);
  } catch (error) {
    // 目录扫描与逐份检查之间，候选文件可能已经被移走。
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** 目录列表按 ID 合并会丢失同名副本。删除从已解析的文件出发，每一层都要同时匹配父路径和父 ID。 */
async function collectDeletionPaths(id: string, filePath: string) {
  const scanned = await listSessionsIncremental({ deferDetails: true });
  // 目录扫描已经给出父路径。先按路径分组，只有走到该父文件时才打开候选文件。
  const byParent = new Map<string, Array<string | SubagentLink>>();
  const addCandidate = (parent: string, candidate: string | SubagentLink) => {
    const key = sessionPathKey(parent);
    const entries = byParent.get(key) ?? [];
    entries.push(candidate);
    byParent.set(key, entries);
  };
  const seenFiles = new Set(scanned.map((row) => sessionPathKey(row.path)));
  const indexed = new Set<string>();
  for (const row of scanned) {
    if (!row.parentSessionPath) continue;
    addCandidate(row.parentSessionPath, row.path);
    indexed.add(sessionPathKey(row.path));
  }
  for (const link of getLiveSubagentLinks(seenFiles)) addCandidate(link.parentSessionPath, link);
  // 同目录的旧文件可能只有子代理条目，没有 header.parentSession，也可能位于标准目录外。
  const dir = dirname(filePath);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      const key = sessionPathKey(path);
      seenFiles.add(key);
      if (key === sessionPathKey(filePath) || indexed.has(key)) continue;
      const link = probeSubagentLink(path);
      if (link) addCandidate(link.parentSessionPath, link);
    }
  }

  const paths = new Map([[id, filePath]]);
  const descendants = new Map<string, SubagentLink>();
  // Map 迭代包含刚加入的后代，只有已确认的父路径才会触发下一层读取。
  for (const [parentId, parentPath] of paths) {
    const key = sessionPathKey(parentPath);
    for (const candidate of byParent.get(key) ?? []) {
      const link = typeof candidate === "string" ? probeSubagentLink(candidate) : candidate;
      if (!link || link.parentSessionId !== parentId || sessionPathKey(link.parentSessionPath) !== key) continue;
      const existing = paths.get(link.id);
      if (existing && sessionPathKey(existing) !== sessionPathKey(link.path)) {
        throw new Error("子代理存在重复会话 ID，无法安全确定要删除的文件");
      }
      if (existing) continue;
      paths.set(link.id, link.path);
      descendants.set(link.id, link);
    }
  }
  return { paths, descendants, seenFiles };
}

/** 提交事务可能等锁。此处到文件移动之间不能 await，只比较文件名，新增的文件才需要读关系。 */
function assertNoNewSubagents(paths: Map<string, string>, seenFiles: ReadonlySet<string>, targetDir: string): void {
  const check = (link: SubagentLink | null) => {
    if (!link) return;
    const parent = paths.get(link.parentSessionId);
    if (!parent || sessionPathKey(parent) !== sessionPathKey(link.parentSessionPath)) return;
    const planned = paths.get(link.id);
    if (!planned || sessionPathKey(planned) !== sessionPathKey(link.path)) {
      throw new Error("会话有新增子代理，请刷新列表后重试");
    }
  };
  for (const link of getLiveSubagentLinks(seenFiles)) check(link);

  // 收尾期间新建的子代理可能已经结束并释放实例。目录范围与会话列表一致，另含非标准目标目录。
  const root = join(getAgentDir(), "sessions");
  const dirs = new Set([targetDir]);
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) dirs.add(join(root, entry.name));
    }
  }
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      if (!seenFiles.has(sessionPathKey(path))) check(probeSubagentLink(path));
    }
  }
}

/** 停止任务和等待团队提交期间文件可能被替换，发布第一份文件之前重新核对整批。 */
function assertDeletionPaths(paths: Map<string, string>, descendants: Map<string, SubagentLink>): void {
  for (const [id, path] of paths) {
    if (!existsSync(path)) continue;
    const expected = descendants.get(id);
    if (expected) {
      const link = readSubagentLink(path);
      if (link?.id === id && link.parentSessionId === expected.parentSessionId
        && sessionPathKey(link.parentSessionPath) === sessionPathKey(expected.parentSessionPath)) continue;
    } else if (readSessionHeader(path)?.id === id) continue;
    throw new Error("会话文件已变化，请刷新列表后重试");
  }
}

function adoptSelfAuthoredRewrite(
  sessionId: string | undefined,
  filePath: string,
  header: unknown,
  entries: readonly unknown[],
): void {
  if (!sessionId) return;
  const wrapper = getRpcSession(sessionId);
  // 热更新前创建的 wrapper 可能没有这个方法。
  if (!wrapper?.isAlive() || typeof wrapper.adoptSelfAuthoredFileRewrite !== "function") return;
  if (sessionPathKey(wrapper.sessionFile) !== sessionPathKey(filePath)) return;
  wrapper.adoptSelfAuthoredFileRewrite({ header, entries });
  console.info("[pi-web] 级联改写会话文件后已同步存活 wrapper", { sessionId, filePath });
}

/** 停止并关闭单个存活会话（归档/删除前与普通会话 Stop 一致，先 abort 再 shutdown）。 */
async function stopAndShutdownSession(sessionId: string, expectedPath?: string): Promise<void> {
  const live = getRpcSession(sessionId);
  if (expectedPath && live?.sessionFile && sessionPathKey(live.sessionFile) !== sessionPathKey(expectedPath)) {
    throw new Error("运行中的会话与待删除文件路径不同，请刷新列表后重试");
  }
  // 子代理控制器还负责排队和 MCP 等待。普通会话必须先让 Stop 取消弹窗，
  // 否则直接等待 SDK abort 可能卡在那个正等用户回答的工具里。
  // 删除请求没有接收草稿的输入框。若停止失败，撤回的消息必须留在原会话可供移回。
  const stop = stopSubagentForDeletion(sessionId, expectedPath)
    ?? (live?.isAlive() && live.isRunning() ? live.send({ type: "abort", keepQueue: "recallOnly" }) : null);
  if (stop) {
    // 只给停止步骤设期限。超时后即使工具稍后返回，也不能继续关闭或移动文件。
    const timeoutMs = resolveSessionShutdownDeadlineMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stopped = Promise.all([stop, live?.stopBashForDeletion?.()]);
      await Promise.race([stopped, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("停止会话超时，请等任务停止后重试")), timeoutMs);
      })]);
      // 另一次 Stop 尚未结束时，重复的 abort 会直接返回。
      if ((live?.isAlive() && live.isRunning()) || getLiveSubagentStatus(sessionId) !== undefined) {
        throw new Error("会话仍在运行，请等任务停止后重试");
      }
    } catch (error) {
      console.warn("[pi-web] 归档/删除前未能停止会话", { sessionId, timeoutMs, error });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  if (live) {
    // 快照和开始关闭之间不能 await，否则「移回」可能已经把同一批消息交给了输入框。
    if (expectedPath && live.sessionFile) live.preserveQueueForDeletion();
    await live.shutdown();
  }
}

/** 发布文件操作前同时核对已注册实例与初始化任务；检查和文件操作之间不得 await。 */
function assertSessionStorageIdle(sessionIds: Iterable<string>, mode: SessionDeleteMode): void {
  const starting = new Set(getRpcStartingSessionIds());
  const action = mode === "archive" ? "归档" : "删除";
  for (const sessionId of sessionIds) {
    if (starting.has(sessionId)) throw new Error(`会话正在初始化，请稍后重试${action}`);
    if (getRpcSession(sessionId)?.isAlive() || getLiveSubagentStatus(sessionId) !== undefined) {
      throw new Error(`会话在${action}期间被重新打开，请重试${action}`);
    }
  }
}

/**
 * 归档（移入回收站）或永久删除一个会话及其子代理后代。
 * 归档/删除前统一先中止正在运行的轮次与子代理、关闭存活 wrapper，再处理文件与缓存。
 */
export async function deleteOrArchiveSession(
  id: string,
  mode: SessionDeleteMode = "archive",
  options?: SessionArchiveOptions,
): Promise<DeleteOrArchiveSessionResult> {
  const filePath = await resolveSessionPath(id);
  if (!filePath) {
    // 兜底：若文件已不存在但内存仍有残留 wrapper，也先停掉。
    await stopAndShutdownSession(id);
    // 文件不存在也不能移除尚在初始化的成员；在事务实际提交前再核对一次。
    if (options) await options.aroundArchive(() => assertSessionStorageIdle([id], mode));
    else assertSessionStorageIdle([id], mode);
    return { found: false, deletedSessionIds: [] };
  }

  let parentSessionPath: string | undefined;
  try {
    const header = readSessionHeader(filePath);
    if (header?.id !== id) {
      invalidateSessionPathCache(id);
      throw new Error("会话文件已变化，请刷新列表后重试");
    }
    parentSessionPath = header.parentSession;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let parentSessionId: string | undefined;
  if (parentSessionPath) {
    try {
      parentSessionId = readSessionHeader(parentSessionPath)?.id;
    } catch {
      parentSessionId = undefined;
    }
  }

  const targetPathKey = sessionPathKey(filePath);
  const dir = dirname(filePath);
  const { paths: deletedPaths, descendants, seenFiles } = await collectDeletionPaths(id, filePath);
  const deletedSessionIds = new Set(deletedPaths.keys());
  const deletedPathKeys = new Set([...deletedPaths.values()].map((path) => sessionPathKey(path)));

  for (const [deletedId, path] of [...deletedPaths].reverse()) {
    await stopAndShutdownSession(deletedId, path);
  }

  // 团队事务中的永久删除先同目录改名，提交成功后才 unlink，避免写入失败时无法恢复。
  let trashedName = "";
  const movedFiles: Array<{ path: string; destination: string }> = [];
  const publishArchive = () => {
    // 包括尚未注册 wrapper 的启动任务，防止归档/删除后沿旧内存重建残缺文件。
    assertSessionStorageIdle(deletedSessionIds, mode);
    assertNoNewSubagents(deletedPaths, seenFiles, dir);
    assertDeletionPaths(deletedPaths, descendants);
    for (const [deletedId, deletedPath] of deletedPaths) {
      try {
        if (mode === "permanent") {
          if (options) {
            const destination = join(dirname(deletedPath), `.pi-delete-${randomUUID()}`);
            renameSync(deletedPath, destination);
            movedFiles.push({ path: deletedPath, destination });
          } else {
            unlinkSync(deletedPath);
          }
        } else {
          const name = trashSessionFile(deletedPath);
          movedFiles.push({ path: deletedPath, destination: join(getTrashDir(), name) });
          if (deletedId === id) trashedName = name;
        }
      } catch (error) {
        // 只有源文件已经消失才算处理完。回收站路径丢失同样可能报 ENOENT，这时必须回滚并保留队列。
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existsSync(deletedPath)) throw error;
      }
    }
  };
  try {
    if (options) await options.aroundArchive(publishArchive);
    else publishArchive();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const file of movedFiles.reverse()) {
      try {
        if (existsSync(file.path)) throw new Error(`归档回滚目标已存在：${file.path}`);
        renameSync(file.destination, file.path);
      } catch (rollbackError) {
        console.error("恢复归档会话失败", { filePath: file.path, error: rollbackError });
        rollbackErrors.push(rollbackError);
      }
    }
    for (const [deletedId, deletedPath] of deletedPaths) {
      invalidateSessionPathCache(deletedId);
      invalidateSessionManagerCache(deletedPath);
      if (!existsSync(deletedPath)) deleteSessionContentIndex(deletedPath);
    }
    invalidateSessionListCache();
    if (rollbackErrors.length > 0) throw new AggregateError([error, ...rollbackErrors], "操作失败且部分会话未能恢复，请检查会话目录或回收站");
    throw error;
  }
  const unlinkErrors: unknown[] = [];
  if (mode === "permanent") {
    for (const file of movedFiles) {
      try {
        unlinkSync(file.destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unlinkErrors.push(error);
      }
    }
  }
  for (const [deletedId, path] of deletedPaths) forgetDeletionQueue(deletedId, path);
  // 归档事务成功后才重挂普通分叉，失败重试不能提前改变它们的父会话。
  try {
    const files = readdirSync(dir).filter(
      (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey,
    );
    for (const file of files) {
      const childPath = join(dir, file);
      if (deletedPathKeys.has(sessionPathKey(childPath))) continue;
      try {
        const location = readSessionHeaderLocation(childPath);
        if (!location) continue;
        const { header, lineIndex } = location;
        const rewrittenEntries: unknown[] = [];
        if (
          header.parentSession &&
          sessionPathKey(header.parentSession) === targetPathKey
        ) {
          const content = readFileSync(childPath, "utf8");
          const lines = content.split("\n");
          header.parentSession = parentSessionPath;
          lines[lineIndex] = JSON.stringify(header);
          if (parentSessionPath && parentSessionId) {
            for (let index = lineIndex + 1; index < lines.length; index += 1) {
              let entry: { type?: string; customType?: string; data?: unknown };
              try {
                entry = JSON.parse(lines[index]);
              } catch {
                continue;
              }
              if (
                entry.type !== "custom"
                || entry.customType !== SUBAGENT_META_TYPE
                || typeof entry.data !== "object"
                || entry.data === null
                || Array.isArray(entry.data)
              ) continue;
              entry.data = {
                ...entry.data,
                parentSessionId,
                parentSessionPath,
              };
              lines[index] = JSON.stringify(entry);
              rewrittenEntries.push(entry);
              break;
            }
          }
          writeFileSync(childPath, lines.join("\n"));
          adoptSelfAuthoredRewrite(header.id, childPath, header, rewrittenEntries);
        }
      } catch { /* skip malformed */ }
    }
  } catch { /* skip if dir unreadable */ }
  for (const [deletedId, deletedPath] of deletedPaths) {
    invalidateSessionPathCache(deletedId);
    invalidateSessionManagerCache(deletedPath);
    deleteSessionContentIndex(deletedPath);
  }
  invalidateSessionListCache();
  try {
    await removeSidebarPreferenceIds({ sessionIds: [...deletedSessionIds] });
  } catch (error) {
    console.error("清理已删除会话的侧边栏偏好失败", error);
  }
  if (mode === "permanent") {
    // 永久删除后没有会话可以唤醒：一并删除其定时任务、停止其后台命令。归档可恢复，保留不动。
    for (const deletedId of deletedSessionIds) {
      try {
        await deleteScheduledTasksForSession(deletedId);
        stopBackgroundCommandsForSession(deletedId);
        // 重启恢复也不能再唤起一个已经删掉的会话。
        forgetSessionRun(deletedId);
      } catch (error) {
        console.error("清理已删除会话的定时任务或后台命令失败", error);
      }
    }
  }
  if (unlinkErrors.length) throw new AggregateError(unlinkErrors, "团队已更新，但部分会话临时文件删除失败");
  if (trashedName) queueTrashSessionTitle(trashedName);
  return {
    found: true,
    deletedSessionIds: [...deletedSessionIds],
    ...(trashedName ? { trashedName } : {}),
  };
}
