"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { WorktreeInfo, WorktreeState } from "@/lib/types";
import {
  createWorktreeRequest,
  directoryIssueFromListing,
  fetchWorktreeListing,
  removeWorktreeRequest,
  WorktreeMutationError,
  type WorktreeDirectoryIssue,
} from "../lib/worktree-client";

export { newSessionCwdIsGone, newSessionCwdOf, planNewSessionDirectory } from "../lib/worktree-client";

interface WorktreeResponse extends Partial<WorktreeState> {
  error?: string;
}
/** 校验并归一化服务端 worktree 快照，禁止把不完整响应提交到界面。 */
export function parseWorktreeState(cwd: string, data: WorktreeResponse): WorktreeState {
  if (!data.projectRoot) throw new Error(data.error ?? "worktree response is missing projectRoot");
  return {
    forCwd: cwd,
    projectRoot: data.projectRoot,
    isGit: data.isGit ?? false,
    isTopLevel: data.isTopLevel ?? false,
    currentWorktreePath: data.currentWorktreePath ?? null,
    worktrees: data.worktrees ?? [],
  };
}

/** 创建成功后先更新活动快照，避免切换 cwd 时短暂丢失项目归属。 */
export function appendCreatedWorktree(
  snapshot: WorktreeState | null,
  worktree: WorktreeInfo,
): WorktreeState | null {
  if (!snapshot) return null;
  if (snapshot.worktrees.some((item) => item.path === worktree.path)) return snapshot;
  return {
    ...snapshot,
    forCwd: worktree.path,
    currentWorktreePath: worktree.path,
    worktrees: [...snapshot.worktrees, worktree],
  };
}

/** 仅在快照的 forCwd 与当前目录严格匹配时返回快照，避免跨项目残留旧工作树。 */
export function selectMatchedWorktreeState(
  snapshot: WorktreeState | null,
  cwd: string | null,
): WorktreeState | null {
  return snapshot && cwd && snapshot.forCwd === cwd ? snapshot : null;
}

/**
 * 当前活动项目 worktree 数据的唯一客户端状态源。
 * cwd 变化或显式 refresh 时重新读取；会话列表刷新不会触发 Git 子进程。
 */
export function useWorktreeState(cwd: string | null) {
  const [snapshot, setSnapshot] = useState<WorktreeState | null>(null);
  const [removedDirectory, setRemovedDirectory] = useState<WorktreeDirectoryIssue | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  // 切换项目目录后在新快照返回前不暴露上一项目的旧 worktree 快照
  const matchedSnapshot = selectMatchedWorktreeState(snapshot, cwd);

  const create = useCallback(async (branch: string): Promise<WorktreeInfo> => {
    if (!matchedSnapshot || !cwd) throw new WorktreeMutationError("worktree state is unavailable");
    const requestCwd = cwd;
    const created = await createWorktreeRequest(matchedSnapshot.projectRoot, branch);
    if (cwdRef.current === requestCwd) {
      setSnapshot((previous) => appendCreatedWorktree(previous, created));
      setRefreshKey((key) => key + 1);
    }
    return created;
  }, [cwd, matchedSnapshot]);

  const remove = useCallback(async (path: string, force: boolean): Promise<void> => {
    if (!matchedSnapshot || !cwd) throw new WorktreeMutationError("worktree state is unavailable");
    const requestCwd = cwd;
    await removeWorktreeRequest(matchedSnapshot.projectRoot, path, force);
    if (cwdRef.current === requestCwd) {
      setRefreshKey((key) => key + 1);
    }
  }, [cwd, matchedSnapshot]);

  useEffect(() => {
    if (!cwd) {
      setSnapshot(null);
      setRemovedDirectory(null);
      return;
    }

    const controller = new AbortController();
    let active = true;
    void fetchWorktreeListing(cwd, fetch, controller.signal)
      .then((result) => {
        if (!active || controller.signal.aborted || cwdRef.current !== cwd) return;
        if (result.kind === "error") {
          console.error("加载 worktree 失败", { cwd, error: result.error });
          setSnapshot(null);
          setRemovedDirectory(null);
          return;
        }
        if (result.kind === "ok") setSnapshot(parseWorktreeState(cwd, result.body));
        else setSnapshot(null);
        // 目录不在了或工作树已移除：仍记录失效状态给新会话入口提示/回退；
        // 当前会话历史由 ChatWindow 独立加载，不因这里失败而清空。
        setRemovedDirectory(directoryIssueFromListing(result));
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        console.error("加载 worktree 失败", { cwd, error });
        if (cwdRef.current === cwd) {
          setSnapshot(null);
          setRemovedDirectory(null);
        }
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [cwd, refreshKey]);

  const matchedRemovedDirectory = removedDirectory && removedDirectory.cwd === cwd ? removedDirectory : null;
  return {
    snapshot: matchedSnapshot,
    removedCwd: matchedRemovedDirectory?.cwd ?? null,
    removedDirectory: matchedRemovedDirectory,
    create,
    remove,
  };
}
