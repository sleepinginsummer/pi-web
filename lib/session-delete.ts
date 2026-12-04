import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stopBackgroundCommandsForSession } from "./background-commands";
import { abortSubagent, getRpcSession, getRpcSessionInfos, getRpcStartingSessionIds } from "./rpc-manager";
import { forgetSessionRun } from "./restart-recovery";
import { deleteScheduledTasksForSession } from "./scheduled-tasks";
import { deleteSessionContentIndex } from "./session-content-index";
import { queueTrashSessionTitle } from "./session-file-title";
import { sessionPathKey } from "./session-path";
import {
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  invalidateSessionPathCache,
  listAllSessions,
  mergeSessionLists,
  readSessionHeader,
  resolveSessionPath,
} from "./session-reader";
import { removeSidebarPreferenceIds } from "./sidebar-preferences";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents";
import { getTrashDir, trashSessionFile } from "./trash";
import type { SessionEntry } from "./types";

export type SessionDeleteMode = "archive" | "permanent";

export interface DeleteOrArchiveSessionResult {
  found: boolean;
  deletedSessionIds: string[];
  trashedName?: string;
}

export interface SessionArchiveOptions {
  /** 所有运行时关闭后，在调用方的事务内发布归档；回调抛错时恢复已移动的文件。 */
  aroundArchive: (publishArchive: () => void) => Promise<void>;
}

/** 仅读取文件开头若干字节的完整行，避免删除会话时把同目录几百 MB 的 JSONL 全量读入内存。 */
function readPrefixLines(filePath: string, maxBytes = 64 * 1024, maxLines = 16): string[] {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    if (bytesRead <= 0) return [];
    const text = buffer.toString("utf8", 0, bytesRead);
    const lines = text.split("\n");
    if (bytesRead === maxBytes) lines.pop();
    return lines.filter((line) => line.length > 0).slice(0, maxLines);
  } finally {
    closeSync(fd);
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
async function stopAndShutdownSession(sessionId: string): Promise<void> {
  try {
    await abortSubagent(sessionId);
  } catch {
    // 非子代理或已结束。
  }
  const live = getRpcSession(sessionId);
  if (!live) return;
  if (live.isAlive() && live.isRunning()) {
    try {
      await live.send({ type: "abort" });
    } catch (error) {
      console.warn("[pi-web] 归档/删除前中止会话失败，继续关闭:", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await live.shutdown();
}

/** 发布文件操作前同时核对已注册实例与初始化任务；检查和文件操作之间不得 await。 */
function assertSessionStorageIdle(sessionIds: Iterable<string>, mode: SessionDeleteMode): void {
  const starting = new Set(getRpcStartingSessionIds());
  const action = mode === "archive" ? "归档" : "删除";
  for (const sessionId of sessionIds) {
    if (starting.has(sessionId)) throw new Error(`会话正在初始化，请稍后重试${action}`);
    if (getRpcSession(sessionId)?.isAlive()) {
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
  if (options && mode !== "archive") throw new Error("归档事务不能用于永久删除");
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
    parentSessionPath = readSessionHeader(filePath)?.parentSession;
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
  // Deleting a session also deletes every persisted or live subagent below it.
  const sessions = mergeSessionLists(
    await listAllSessions({ force: true }),
    getRpcSessionInfos({ includeTransient: true }),
  );
  const childrenByParent = new Map<string, string[]>();
  for (const session of sessions) {
    if (session.relation?.kind !== "subagent") continue;
    const children = childrenByParent.get(session.relation.parentSessionId) ?? [];
    children.push(session.id);
    childrenByParent.set(session.relation.parentSessionId, children);
  }
  const sessionPaths = new Map(sessions.map((session) => [session.id, session.path]));
  try {
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".jsonl"))) {
      const childPath = join(dir, file);
      if (sessionPathKey(childPath) === targetPathKey) continue;
      try {
        const lines = readPrefixLines(childPath);
        if (lines.length < 2) continue;
        const header = JSON.parse(lines[0]) as { type?: string; id?: string };
        if (header.type !== "session" || typeof header.id !== "string") continue;
        const entries = lines.slice(1).flatMap((line) => {
          if (!line.includes(SUBAGENT_META_TYPE)) return [];
          try { return [JSON.parse(line) as SessionEntry]; } catch { return []; }
        });
        if (entries.length === 0) continue;
        const subagent = readSubagentRun(entries, header.id, childPath);
        if (!subagent) continue;
        const children = childrenByParent.get(subagent.parentSessionId) ?? [];
        children.push(header.id);
        childrenByParent.set(subagent.parentSessionId, children);
        sessionPaths.set(header.id, childPath);
      } catch { /* skip malformed or concurrently removed sessions */ }
    }
  } catch { /* skip if dir unreadable */ }

  const deletedSessionIds = new Set<string>([id]);
  const pending = [id];
  while (pending.length > 0) {
    const parentId = pending.pop()!;
    for (const childId of childrenByParent.get(parentId) ?? []) {
      if (deletedSessionIds.has(childId)) continue;
      deletedSessionIds.add(childId);
      pending.push(childId);
    }
  }
  const deletedPaths = new Map<string, string>([[id, filePath]]);
  for (const deletedId of deletedSessionIds) {
    const sessionPath = sessionPaths.get(deletedId);
    if (sessionPath) deletedPaths.set(deletedId, sessionPath);
  }
  for (const deletedId of deletedSessionIds) {
    if (deletedPaths.has(deletedId)) continue;
    const runtimePath = getRpcSession(deletedId)?.sessionFile;
    if (runtimePath) deletedPaths.set(deletedId, runtimePath);
    else {
      const resolvedPath = await resolveSessionPath(deletedId);
      if (resolvedPath) deletedPaths.set(deletedId, resolvedPath);
    }
  }
  const deletedPathKeys = new Set([...deletedPaths.values()].map((path) => sessionPathKey(path)));

  for (const deletedId of [...deletedSessionIds].reverse()) {
    if (deletedId === id) continue;
    await stopAndShutdownSession(deletedId);
  }
  await stopAndShutdownSession(id);

  // 先收集实际移动的文件。团队状态提交失败时，按原路径恢复整个归档批次。
  let trashedName = "";
  const archivedFiles: Array<{ path: string; name: string }> = [];
  const publishArchive = () => {
    // 包括尚未注册 wrapper 的启动任务，防止归档/删除后沿旧内存重建残缺文件。
    assertSessionStorageIdle(deletedSessionIds, mode);
    for (const [deletedId, deletedPath] of deletedPaths) {
      try {
        if (mode === "permanent") {
          unlinkSync(deletedPath);
        } else {
          const name = trashSessionFile(deletedPath);
          archivedFiles.push({ path: deletedPath, name });
          if (deletedId === id) trashedName = name;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  };
  try {
    if (options) await options.aroundArchive(publishArchive);
    else publishArchive();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const file of archivedFiles.reverse()) {
      try {
        if (existsSync(file.path)) throw new Error(`归档回滚目标已存在：${file.path}`);
        renameSync(join(getTrashDir(), file.name), file.path);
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
    if (rollbackErrors.length > 0) throw new AggregateError([error, ...rollbackErrors], "归档失败且部分会话未能恢复，请检查回收站");
    throw error;
  }
  // 归档事务成功后才重挂普通分叉，失败重试不能提前改变它们的父会话。
  try {
    const files = readdirSync(dir).filter(
      (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey,
    );
    for (const file of files) {
      const childPath = join(dir, file);
      if (deletedPathKeys.has(sessionPathKey(childPath))) continue;
      try {
        const header = readSessionHeader(childPath);
        const rewrittenEntries: unknown[] = [];
        if (
          header &&
          header.type === "session" &&
          header.parentSession &&
          sessionPathKey(header.parentSession) === targetPathKey
        ) {
          const content = readFileSync(childPath, "utf8");
          const lines = content.split("\n");
          header.parentSession = parentSessionPath;
          lines[0] = JSON.stringify(header);
          if (parentSessionPath && parentSessionId) {
            for (let index = 1; index < lines.length; index += 1) {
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
  invalidateSessionListCache();
  if (trashedName) queueTrashSessionTitle(trashedName);
  return {
    found: true,
    deletedSessionIds: [...deletedSessionIds],
    ...(trashedName ? { trashedName } : {}),
  };
}
