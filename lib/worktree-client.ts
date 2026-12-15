import type { WorktreeInfo, WorktreeState } from "./types";
import { missingCwdFromBody } from "./missing-cwd";

interface WorktreeMutationResponse {
  path?: string;
  error?: string;
  dirty?: boolean;
}

/** `/api/worktrees?cwd=` 的响应：正常快照、removedWorktree 标记或已删除目录的 cwd-missing。 */
export interface WorktreeListingBody extends Partial<WorktreeState> {
  error?: string;
  reason?: string;
  cwd?: string;
  removedWorktree?: boolean;
}

export type WorktreeListingResult =
  | { kind: "ok"; cwd: string; body: WorktreeListingBody; removedWorktree: boolean }
  | { kind: "missing"; cwd: string }
  | { kind: "error"; status: number; error: string };

/** 当前 cwd 被判定为已移除工作树或目录失效时的状态。 */
export interface WorktreeDirectoryIssue {
  cwd: string;
  /** cwd-missing：目录本身不存在；removed-worktree：目录还在但 Git 已不认这个工作树。 */
  reason: "cwd-missing" | "removed-worktree";
  /** 200 响应能直接给出可回退的仓库根；400 cwd-missing 由调用方从会话/项目信息里取。 */
  projectRoot: string | null;
}

export interface NewSessionDirectoryPlan {
  /** 新会话实际使用的目录：已移除工作树回退到仓库根，否则保持原 cwd。 */
  cwd: string | null;
  /** 当前 cwd 已被判定为已移除工作树或目录失效。 */
  removed: boolean;
  /** 需要打开目录选择器：已移除且没有可回退的仓库根。 */
  needsFolderPicker: boolean;
}

type Fetcher = typeof fetch;

export class WorktreeMutationError extends Error {
  constructor(message: string, readonly dirty = false) {
    super(message);
    this.name = "WorktreeMutationError";
  }
}

async function readMutationResponse(response: Response): Promise<WorktreeMutationResponse> {
  return response.json().catch(() => ({})) as Promise<WorktreeMutationResponse>;
}

/** 统一封装 worktree 创建协议与响应校验。 */
export async function createWorktreeRequest(
  projectRoot: string,
  branch: string,
  fetcher: Fetcher = fetch,
): Promise<WorktreeInfo> {
  const response = await fetcher("/api/worktrees", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, branch }),
  });
  const data = await readMutationResponse(response);
  if (!response.ok || data.error || !data.path) {
    throw new WorktreeMutationError(data.error ?? `HTTP ${response.status}`);
  }
  return { path: data.path, branch, isMain: false };
}

/** 统一封装 worktree 删除协议，并保留脏目录确认信号。 */
export async function removeWorktreeRequest(
  projectRoot: string,
  path: string,
  force: boolean,
  fetcher: Fetcher = fetch,
): Promise<void> {
  const response = await fetcher("/api/worktrees", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, path, force }),
  });
  const data = await readMutationResponse(response);
  if (!response.ok || data.error) {
    throw new WorktreeMutationError(data.error ?? `HTTP ${response.status}`, data.dirty === true);
  }
}

/**
 * 读取 worktree 列表。已删除目录的 cwd-missing 400 作为可判别结果返回，
 * 不当成普通错误；请求被中止时继续抛出，由调用方忽略。
 */
export async function fetchWorktreeListing(
  cwd: string,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<WorktreeListingResult> {
  let response: Response;
  try {
    response = await fetcher(`/api/worktrees?cwd=${encodeURIComponent(cwd)}`, { signal });
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === "AbortError" || signal?.aborted) throw error;
    return { kind: "error", status: 0, error: error instanceof Error ? error.message : String(error) };
  }
  const data = await response.json().catch(() => ({})) as WorktreeListingBody;
  const missing = missingCwdFromBody(data);
  if (!response.ok) {
    if (response.status === 400 && missing === cwd) return { kind: "missing", cwd };
    return { kind: "error", status: response.status, error: data.error ?? `HTTP ${response.status}` };
  }
  if (data.error) return { kind: "error", status: response.status, error: data.error };
  if (missing === cwd) return { kind: "missing", cwd };
  return { kind: "ok", cwd, body: data, removedWorktree: data.removedWorktree === true };
}

/** 把列表结果归一成可展示的目录失效状态；普通错误不算目录失效。 */
export function directoryIssueFromListing(result: WorktreeListingResult): WorktreeDirectoryIssue | null {
  if (result.kind === "missing") return { cwd: result.cwd, reason: "cwd-missing", projectRoot: null };
  if (result.kind === "ok" && result.removedWorktree) {
    return {
      cwd: result.cwd,
      reason: "removed-worktree",
      projectRoot: typeof result.body.projectRoot === "string" ? result.body.projectRoot : null,
    };
  }
  return null;
}

/**
 * 新会话实际使用的目录：cwd 已被判定为已移除工作树（目录不存在或残留目录 Git 已不认）时，
 * 回退到能追溯到的项目根；否则保持 cwd（对应上游 #1875 / #1925）。
 */
export function newSessionCwdOf(
  cwd: string | null,
  removedCwd: string | null,
  projectRoot: string | null | undefined,
): string | null {
  return cwd !== null && cwd === removedCwd && projectRoot ? projectRoot : cwd;
}

/**
 * newSessionCwdOf() 给出的目录是否仍然不可用：失效目录没有可追溯的仓库根时，
 * 新会话入口应先让用户选择目录，而不是在已不存在的目录里开新会话（对应上游 #1961）。
 */
export function newSessionCwdIsGone(
  cwd: string | null,
  removedCwd: string | null,
  projectRoot: string | null | undefined,
): boolean {
  return cwd !== null && newSessionCwdOf(cwd, removedCwd, projectRoot) === removedCwd;
}

/** 汇总新会话入口需要的目录决策：直接启动、回退仓库根，还是打开目录选择器。 */
export function planNewSessionDirectory(
  cwd: string | null,
  removedCwd: string | null,
  projectRoot: string | null | undefined,
): NewSessionDirectoryPlan {
  const removed = cwd !== null && cwd === removedCwd;
  return {
    cwd: newSessionCwdOf(cwd, removedCwd, projectRoot),
    removed,
    needsFolderPicker: newSessionCwdIsGone(cwd, removedCwd, projectRoot),
  };
}
