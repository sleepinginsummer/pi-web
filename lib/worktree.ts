import { execFile } from "child_process";
import { existsSync, mkdirSync, readFileSync, realpath, realpathSync } from "fs";
import { access, lstat } from "fs/promises";
import { basename, dirname, join, normalize, resolve } from "path";
import { promisify } from "util";
import { getUpstreamDisplayBranch } from "./git-remote-display";
import { allowFileRoot } from "./allowed-roots";
import { projectGitEnvironment } from "./git-environment";
import { samePath, toNativePath } from "./paths";
import type { WorktreeInfo } from "./types";
import { errorMessage } from "./errors";

const execFileAsync = promisify(execFile);

// ============================================================================
// Project resolution: cwd → { projectRoot, branch }
//
// A worktree's `git rev-parse --git-common-dir` points at the *main* repo's
// .git directory, so its parent is the project root shared by all worktrees
// (a bare clone is its own root). Non-git directories resolve to themselves.
// Results are cached on globalThis (hot-reload safe) with a short TTL;
// add/remove worktree invalidates eagerly.
// ============================================================================

export interface ProjectInfo {
  projectRoot: string;
  /** Current branch of the cwd, null for non-git dirs or detached HEAD */
  branch: string | null;
  /** Short HEAD commit, used only when the checkout is detached */
  headCommit?: string;
  /** True when cwd is a linked worktree (not the main checkout) */
  isWorktree: boolean;
  /** True when cwd is the top-level directory of a checkout (main or linked).
   *  False for repo subdirectories and non-git dirs — the worktree switcher
   *  is only meaningful at the top level. */
  isTopLevel: boolean;
}

declare global {
  var __piProjectCache: Map<string, { info: ProjectInfo; expiresAt: number }> | undefined;
  var __piWorktreeListCache: Map<string, { promise: Promise<WorktreeInfo[]>; expiresAt: number }> | undefined;
  var __piProjectRefresh: Map<string, Promise<ProjectInfo>> | undefined;
  var __piProjectCacheGeneration: number | undefined;
}

const PROJECT_CACHE_TTL_MS = 60_000;
const WORKTREE_LIST_CACHE_TTL_MS = 5 * 60_000;
const MAX_WORKTREE_LIST_CACHE_ENTRIES = 32;

function getWorktreeListCache(): Map<string, { promise: Promise<WorktreeInfo[]>; expiresAt: number }> {
  if (!globalThis.__piWorktreeListCache) globalThis.__piWorktreeListCache = new Map();
  return globalThis.__piWorktreeListCache;
}

/** 创建/删除后主动失效；其它 Git 客户端修改最多在 TTL 后收敛。 */
export function invalidateWorktreeListCache(): void {
  globalThis.__piWorktreeListCache?.clear();
}
function getProjectCache(): Map<string, { info: ProjectInfo; expiresAt: number }> {
  if (!globalThis.__piProjectCache) globalThis.__piProjectCache = new Map();
  return globalThis.__piProjectCache;
}

export function invalidateProjectCache(cwd?: string): void {
  if (cwd) {
    globalThis.__piProjectCache?.delete(cwd);
    globalThis.__piProjectRefresh?.delete(cwd);
    return;
  }
  globalThis.__piProjectCache?.clear();
  globalThis.__piProjectCacheGeneration = (globalThis.__piProjectCacheGeneration ?? 0) + 1;
  globalThis.__piProjectRefresh?.clear();
}

async function git(cwd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    // Pin the message locale so error-text matching (e.g. the dirty-worktree
    // detection in the DELETE route) works regardless of system language.
    env: projectGitEnvironment(),
  });
  return stdout.trim();
}

/** Spawn failures that clear up on their own: out of fds, processes or memory. */
const TRANSIENT_SPAWN_CODES = new Set(["EMFILE", "ENFILE", "EAGAIN", "ENOMEM"]);

/**
 * A git run that never gave its answer: the spawn failed for want of
 * resources, or git was killed (the timeout). Anything git itself exits with
 * (outside a repository, at a mount point, dubious ownership, a broken .git)
 * and a missing git binary are the folder's answer for now, cached like a
 * resolved repo; caching them also keeps a permanently broken cwd from
 * spawning git and logging on every session list.
 */
function isTransientGitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, killed, signal } = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return killed === true || (typeof signal === "string" && signal !== "")
    || (typeof code === "string" && TRANSIENT_SPAWN_CODES.has(code));
}

function realPathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * The folder a repository's worktrees group under, from its common git dir.
 * A checkout's `.git` stands in that folder, and so does a bare repo that a
 * `.git` file beside it points at (`project/.bare`). Any other bare clone
 * (`parent/repo.git`) is its own root: its parent may hold other repositories,
 * whose worktrees would otherwise all land in one project.
 */
async function repoRootFromCommonDir(commonDir: string): Promise<string> {
  const parent = dirname(commonDir);
  if (basename(commonDir) === ".git") return parent;
  // A submodule's git dir (`.git/modules/<name>`) is kept apart from its checkout
  // and names it as `core.worktree`, relative to itself. Only a checkout whose
  // `.git` file points back counts: a git dir's config alone never moves the root.
  const candidates = [parent];
  try {
    const configured = await git(commonDir, ["config", "--file", join(commonDir, "config"), "--get", "core.worktree"]);
    if (configured) candidates.unshift(resolve(commonDir, configured));
  } catch {
    // Not set (a bare clone), or unreadable.
  }
  for (const candidate of candidates) {
    try {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(candidate, ".git"), "utf8"));
      if (match && samePath(realPathOrSelf(resolve(candidate, match[1])), realPathOrSelf(commonDir))) return candidate;
    } catch {
      // No `.git` file there (a `.git` directory belongs to another repo).
    }
  }
  return commonDir;
}

const projectFallback = (cwd: string): ProjectInfo => ({
  projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false,
});

function pathExists(filePath: string): Promise<boolean> {
  return access(filePath).then(() => true, () => false);
}

const realpathAsync = promisify(realpath);

// Node's JS realpath, as `realpathSync`: `fs/promises.realpath` is the OS one, which on macOS
// rewrites a cwd's letter case and on Windows resolves `subst` drives, so a project would
// group differently from the sync path.
function realPathOrSelfAsync(filePath: string): Promise<string> {
  return realpathAsync(filePath).catch(() => filePath);
}

const inferredRepoChecks = new Map<string, Promise<string | null>>();

function checkInferredRepo(repoRoot: string): Promise<string | null> {
  const current = inferredRepoChecks.get(repoRoot);
  if (current) return current;
  const task = (async () => {
    const isRepo = await pathExists(join(repoRoot, ".git"))
      || (await Promise.all(["HEAD", "objects", "refs"].map((name) => pathExists(join(repoRoot, name))))).every(Boolean);
    return isRepo ? realPathOrSelfAsync(repoRoot) : null;
  })().finally(() => inferredRepoChecks.delete(repoRoot));
  inferredRepoChecks.set(repoRoot, task);
  return task;
}

// 仓库的工作树目录为仓库路径拼接此后缀；removedWorktreeRepo() 会把它剥回去。
const DEFAULT_WORKTREE_BASE_SUFFIX = "-worktrees";

/** 读取 PI_WEB_WORKTREE_BASE_SUFFIX；空白值回退到默认后缀。 */
function worktreeBaseSuffix(): string {
  return process.env.PI_WEB_WORKTREE_BASE_SUFFIX?.trim() || DEFAULT_WORKTREE_BASE_SUFFIX;
}

async function inferRemovedWorktreeAsync(cwd: string): Promise<ProjectInfo | null> {
  const repoRoot = removedWorktreeRepo(cwd);
  const projectRoot = repoRoot && await checkInferredRepo(repoRoot);
  return projectRoot ? { projectRoot, branch: basename(cwd), isWorktree: true, isTopLevel: true } : null;
}

function removedWorktreeRepo(cwd: string): string | null {
  // 与 resolveWorktreeBaseDir() 拼出的目录一致：使用平台分隔符（Windows 上 `/wt` 是 `\wt`）且不带尾分隔符。
  const suffix = normalize(worktreeBaseSuffix()).replace(/[\\/]+$/, "");
  const parent = dirname(cwd);
  if (!suffix || !parent.endsWith(suffix)) return null;
  return parent.slice(0, -suffix.length) || null;
}

/**
 * addWorktree() 把工作树放在 `<repoRoot><后缀>/<dir>`（默认后缀 `-worktrees`）。
 * 该目录不存在（工作树已删除）时，把会话重新归到主仓库下，而不是悬空成幽灵项目。
 * 目录名是清理后的分支名——用于展示已经足够。
 *
 * 推断只依赖这个命名约定和一个同级仓库（`<repoRoot>/.git` 或裸仓库），
 * 从不依赖 `git worktree list`：`git worktree remove` 会同时删掉目录和管理项，
 * 没有东西留下来可查。它只认一个目录：cwd 的父目录去掉
 * `PI_WEB_WORKTREE_BASE_SUFFIX`（默认 `-worktrees`）后缀。
 * `/api/models` 为这种 cwd 回答时把仓库当作另一个 cwd，并自行重新核对允许根。
 * `resolveProject()` 以非阻塞方式询问同一问题（`inferRemovedWorktreeAsync()`）。
 */
export function inferRemovedWorktree(cwd: string): ProjectInfo | null {
  const repoRoot = removedWorktreeRepo(cwd);
  if (!repoRoot) return null;
  // A bare clone has no `.git`; git takes HEAD, objects/ and refs/ for a git dir.
  const isRepo = existsSync(join(repoRoot, ".git"))
    || ["HEAD", "objects", "refs"].every((name) => existsSync(join(repoRoot, name)));
  if (!isRepo) return null;
  return { projectRoot: realPathOrSelf(repoRoot), branch: basename(cwd), isWorktree: true, isTopLevel: true };
}

/**
 * Resolve a cwd's project identity with stale-while-revalidate caching.
 *
 * Within PROJECT_CACHE_TTL_MS the cached value is returned directly. After
 * that the stale value is still returned immediately while a background
 * refresh re-runs git; callers (chiefly the session list, which fans out over
 * every project cwd) therefore never wait on git subprocesses once a cwd has
 * been resolved once. Concurrent lookups for the same cwd, cold or stale, share one promise.
 * add/removeWorktree invalidate eagerly via invalidateProjectCache().
 *
 * Transient git failures are the exception: the caller gets a cwd-only
 * fallback for that request only, never cached, so a failing git cannot pin
 * a phantom project identity (and the error is logged).
 */
export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const cache = getProjectCache();
  const cached = cache.get(cwd);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.info;

  const task = refreshProject(cwd);
  if (cached) {
    void task.catch(() => undefined);
    return cached.info;
  }

  return projectOrFallback(cwd, task);
}

async function projectOrFallback(cwd: string, task: Promise<ProjectInfo>): Promise<ProjectInfo> {
  try {
    return await task;
  } catch (error) {
    // A transient failure must not pin a phantom project identity.
    console.error(`[pi-web] resolveProject: git failed for ${cwd}, not cached: ${errorMessage(error)}`);
    return projectFallback(cwd);
  }
}

/** 只用本次 Git 输出认定真实工作树，不能从分组目录或历史缓存推断。 */
export async function resolveFreshBranchProject(cwd: string): Promise<{ project: ProjectInfo; topLevel: string | null }> {
  invalidateProjectCache(cwd);
  let topLevel: string | null = null;
  const project = await projectOrFallback(cwd, refreshProject(cwd, (path) => { topLevel = path; }));
  return { project, topLevel };
}

function refreshProject(cwd: string, onTopLevel?: (path: string) => void): Promise<ProjectInfo> {
  const inflight = (globalThis.__piProjectRefresh ??= new Map<string, Promise<ProjectInfo>>());
  const current = inflight.get(cwd);
  if (current) return current;
  const generation = globalThis.__piProjectCacheGeneration ?? 0;
  const task = resolveProjectUncached(cwd, onTopLevel)
    .then((info) => {
      if (inflight.get(cwd) === task && (globalThis.__piProjectCacheGeneration ?? 0) === generation) {
        getProjectCache().set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
      }
      return info;
    })
    .finally(() => {
      if (inflight.get(cwd) === task) inflight.delete(cwd);
    });
  inflight.set(cwd, task);
  return task;
}

const REPOSITORY_PATH_ARGS = ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel"];

/** git's refusal of `HEAD` as a revision: a branch with no commit yet (a fresh `git init`). */
function isUnbornHeadError(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === "string" && stderr.includes("ambiguous argument 'HEAD': unknown revision");
}

/**
 * The common git dir, git dir, top level and current branch (`HEAD` when detached),
 * in one git run. Before the first commit `--abbrev-ref HEAD` has no revision to name
 * and fails the whole run, so the paths are asked again without it and the branch
 * is read from where HEAD points.
 */
async function readRepositoryAndBranch(cwd: string): Promise<string[]> {
  try {
    const out = await git(cwd, [...REPOSITORY_PATH_ARGS, "--abbrev-ref", "HEAD"]);
    return out.split("\n").map((l) => l.trim());
  } catch (error) {
    if (!isUnbornHeadError(error)) throw error;
    const [out, branch] = await Promise.all([
      git(cwd, REPOSITORY_PATH_ARGS),
      git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]),
    ]);
    return [...out.split("\n").map((l) => l.trim()), branch];
  }
}

// 仓库内的工作树丢失 .git 指针后，只能通过完整路径的 Git 登记与普通子目录区分。
async function registeredRemnant(cwd: string, realCwd: string, toplevel: string): Promise<ProjectInfo | null> {
  const repo = removedWorktreeRepo(cwd);
  if (!repo || !samePath(await realPathOrSelfAsync(repo), toplevel)) return null;
  const records = await git(cwd, ["worktree", "list", "--porcelain", "-z"]).catch((error) => {
    if (isTransientGitError(error)) throw error;
    // 无法确认登记时沿用普通子目录语义。
    return "";
  });
  for (const record of records.split("\0\0")) {
    const [path, ...fields] = record.split("\0");
    if (path.startsWith("worktree ") && samePath(toNativePath(path.slice("worktree ".length)), realCwd)) {
      // 分支可以含斜杠或与目录名完全不同，不能用目录名覆盖仍在的登记信息。
      const prefix = "branch refs/heads/";
      const branch = fields.find((field) => field.startsWith(prefix))?.slice(prefix.length) ?? null;
      return { projectRoot: toNativePath(toplevel), branch, isWorktree: true, isTopLevel: true };
    }
  }
  return null;
}

async function resolveProjectUncached(cwd: string, onTopLevel?: (path: string) => void): Promise<ProjectInfo> {
  let info: ProjectInfo;
  try {
    if (!await pathExists(cwd)) {
      return (await inferRemovedWorktreeAsync(cwd)) ?? projectFallback(cwd);
    }
    const [fields, realCwd] = await Promise.all([readRepositoryAndBranch(cwd), realPathOrSelfAsync(cwd)]);
    const [commonDir, gitDir, toplevel, ref] = fields;
    // 路径含换行时无法可靠分隔各字段，必须另查顶层，不能用路径片段授权。
    if (fields.length === 4 && toplevel) onTopLevel?.(toNativePath(toplevel));
    const headCommit = ref === "HEAD" ? await git(cwd, ["rev-parse", "--short", "HEAD"]) : undefined;
    // For a linked worktree, --git-dir differs from --git-common-dir.
    // Only collapse *worktree toplevels* into the main repo. A session whose
    // cwd is a subdirectory of a repo keeps its own project identity —
    // grouping subdirs under the repo root would change where new sessions
    // are created for existing users. samePath, never `===`: git prints POSIX
    // paths on Windows, where raw equality is always false and hides the
    // worktree switcher.
    const isTopLevel = samePath(toplevel, realCwd);
    if (!isTopLevel) {
      const remnant = await registeredRemnant(cwd, realCwd, toplevel);
      if (remnant) return remnant;
    }
    const isWorktreeTopLevel = !samePath(gitDir, commonDir) && isTopLevel;
    const topLevelProjectRoot = isWorktreeTopLevel ? await repoRootFromCommonDir(commonDir) : toplevel;
    info = {
      projectRoot: isTopLevel ? await realPathOrSelfAsync(topLevelProjectRoot) : cwd,
      branch: ref && ref !== "HEAD" ? ref : null,
      ...(headCommit ? { headCommit } : {}),
      isWorktree: isWorktreeTopLevel,
      isTopLevel,
    };
  } catch (error) {
    // A transient failure propagates so resolveProject keeps it out of the
    // cache; whatever git itself answered is this folder's identity for now.
    // A checkout still standing after an interrupted `git worktree remove`
    // (its `.git` file deleted, or pointing at the admin dir git already
    // removed) is the same worktree as one whose folder is gone, and groups
    // back the same way. A `.git` directory is a repository of its own, never
    // a linked worktree, however git refused it (dubious ownership, damage).
    if (isTransientGitError(error)) throw error;
    const ownRepository = await lstat(join(cwd, ".git")).then((s) => s.isDirectory(), () => false);
    info = (ownRepository ? null : await inferRemovedWorktreeAsync(cwd)) ?? projectFallback(cwd);
  }

  return info;
}

// ============================================================================
// Worktree operations
//
// These take any directory inside the repo (a worktree, the main checkout, or
// a subdirectory) and resolve the main repo root themselves via the git
// common dir, so callers can pass session cwds directly.
// ============================================================================

/** Main repo root (parent of the shared .git dir, or a bare clone), or throws for non-git dirs */
async function getRepoRoot(cwd: string): Promise<string> {
  const commonDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realPathOrSelf(await repoRootFromCommonDir(toNativePath(commonDir)));
}

/** Every worktree git has registered, `missing` when it is prunable or its folder is gone. */
async function listRegisteredWorktrees(cwd: string): Promise<{ path: string; branch: string | null; missing: boolean }[]> {
  const [out, refs, remoteConfig] = await Promise.all([
    git(cwd, ["worktree", "list", "--porcelain"]),
    git(cwd, ["for-each-ref", "--format=%(refname:short)\t%(upstream:short)", "refs/heads"]),
    git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]).catch(() => ""),
  ]);
  const worktrees: { path: string; branch: string | null; missing: boolean }[] = [];
  let current: { path: string; branch?: string; prunable?: boolean } | null = null;
  let mainIsBare = false;

  const flush = () => {
    if (current?.path) {
      worktrees.push({
        path: current.path,
        branch: current.branch ?? null,
        missing: current.prunable === true,
      });
    }
    current = null;
  };

  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: toNativePath(line.slice("worktree ".length).trim()) };
    } else if (line.trim() === "bare" && current && worktrees.length === 0) {
      mainIsBare = true;
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable") && current) {
      current.prunable = true;
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  // For a submodule, git names its git dir in .git/modules as the main worktree,
  // not the checkout that holds the files. A checkout holds a `.git`: no git run.
  const [main] = worktrees;
  const [checkMain] = await Promise.all([
    main && !mainIsBare ? pathExists(join(main.path, ".git")).then((exists) => !exists) : false,
    ...worktrees.map(async (entry) => {
      if (!entry.missing) entry.missing = !await pathExists(entry.path);
    }),
  ]);
  if (main && checkMain) {
    const commonDir = toNativePath(await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    if (samePath(main.path, commonDir)) {
      const checkout = await repoRootFromCommonDir(commonDir);
      if (!samePath(checkout, commonDir)) Object.assign(main, { path: checkout, missing: !await pathExists(checkout) });
    }
  }

  // 一次性读取本地分支的 upstream，避免为每个 worktree 单独启动 Git 进程。
  const upstreamByBranch = new Map<string, string>();
  const remoteUrlByName = new Map<string, string>();
  for (const line of remoteConfig.split("\n")) {
    const match = line.match(/^remote\.([^\s.]+)\.url\s+(.+)$/);
    if (match) remoteUrlByName.set(match[1], match[2]);
  }
  for (const line of refs.split("\n")) {
    const [branch, upstream] = line.split("\t");
    if (branch && upstream) upstreamByBranch.set(branch, upstream);
  }
  return worktrees.map((worktree) => ({
    ...worktree,
    ...(worktree.branch && upstreamByBranch.has(worktree.branch)
      ? (() => {
          const upstreamBranch = upstreamByBranch.get(worktree.branch)!;
          return {
            upstreamBranch,
            upstreamDisplayBranch: getUpstreamDisplayBranch(upstreamBranch, remoteUrlByName),
          };
        })()
      : {}),
  }));
}

async function loadWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  // Prunable worktrees point at missing/broken gitdirs and cannot be browsed
  // or selected usefully. Also skip vanished paths even if git has not marked
  // them prunable yet.
  return (await listRegisteredWorktrees(cwd))
    .filter((worktree) => !worktree.missing)
    // 只为把 missing 从返回值里去掉，`_missing` 本身不用。
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 解构取其余键
    .map(({ missing: _missing, ...worktree }, index) => ({ ...worktree, isMain: index === 0 }));
}

function findWorktreeByPath(worktrees: readonly WorktreeInfo[], candidate: string): WorktreeInfo | undefined {
  return worktrees.find((worktree) => samePath(worktree.path, candidate));
}

export function findCurrentWorktreePath(worktrees: readonly WorktreeInfo[], cwd: string): string | null {
  return findWorktreeByPath(worktrees, realPathOrSelf(cwd))?.path ?? null;
}

/**
 * 判断 `cwd` 是仓库根（主检出、裸仓库或 `.bare` 布局的项目根）还是链接工作树的
 * 顶层目录，而不是仓库内的子目录。`cwd` 不在 Git 仓库内（或被 Git 拒绝）时返回 `null`。
 */
export async function isWorktreeRoot(cwd: string): Promise<boolean | null> {
  let repoRoot: string;
  try {
    repoRoot = await getRepoRoot(cwd);
  } catch {
    return null;
  }
  const realCwd = await realPathOrSelfAsync(cwd);
  if (samePath(repoRoot, realCwd)) return true;
  try {
    return findCurrentWorktreePath(await listWorktrees(cwd), realCwd) !== null;
  } catch {
    return false;
  }
}

/** 仓库链接工作树的父目录。 */
export function resolveWorktreeBaseDir(repoRoot: string): string {
  return resolve(resolve(repoRoot).concat(worktreeBaseSuffix()));
}

export function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const cache = getWorktreeListCache();
  const cached = cache.get(cwd);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;
  const promise = loadWorktrees(cwd).catch((error) => {
    if (cache.get(cwd)?.promise === promise) cache.delete(cwd);
    throw error;
  });
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  while (cache.size >= MAX_WORKTREE_LIST_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(cwd, { promise, expiresAt: now + WORKTREE_LIST_CACHE_TTL_MS });
  return promise;
}
function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/[\/\\:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * A branch git will not check out twice: it is the branch of another worktree.
 * `missing`: that worktree's folder is gone, and git keeps the branch until
 * `git worktree prune` clears the entry (never run here).
 */
export class WorktreeBranchInUseError extends Error {
  constructor(readonly branch: string, readonly worktreePath: string, readonly missing: boolean) {
    super(missing
      ? `Branch '${branch}' belongs to a worktree whose folder is gone: ${worktreePath}; git worktree prune clears it`
      : `Branch '${branch}' is already checked out at ${worktreePath}`);
  }
}

export async function addWorktree(cwd: string, branch: string): Promise<{ path: string; branch: string }> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch name is required");

  const dirName = sanitizeBranchForDir(trimmed);
  if (!dirName) throw new Error(`Invalid branch name: ${branch}`);

  const repoRoot = await getRepoRoot(cwd);
  // Before the folder check: a branch pi-web already made a worktree for also
  // has its folder, and the answer is where that checkout is, not the folder.
  // Missing entries too: a deleted folder's entry still holds the branch.
  const holder = (await listRegisteredWorktrees(repoRoot)).find((worktree) => worktree.branch === trimmed);
  if (holder) throw new WorktreeBranchInUseError(trimmed, holder.path, holder.missing);
  const baseDir = resolveWorktreeBaseDir(repoRoot);
  const worktreePath = join(baseDir, dirName);
  if (existsSync(worktreePath)) {
    throw new Error(`Directory already exists: ${worktreePath}`);
  }
  mkdirSync(baseDir, { recursive: true });

  // Reuse the branch if it already exists, otherwise create it (from the
  // already-fetched remote tip when available, else local HEAD). We do not
  // fetch here: worktree creation must stay a local, offline-safe operation.
  let branchExists = false;
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${trimmed}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    // Large repos (30k+ files) can take minutes to checkout.
    const WORKTREE_TIMEOUT = 5 * 60_000;
    if (branchExists) {
      await git(repoRoot, ["worktree", "add", "--", worktreePath, trimmed], WORKTREE_TIMEOUT);
    } else {
      // New branch: prefer the remote-tracking tip (refs/remotes/origin/<branch>)
      // over local HEAD when the user already fetched it; fall back to HEAD.
      let startFrom: string | undefined;
      try {
        await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${trimmed}`]);
        startFrom = `refs/remotes/origin/${trimmed}`;
      } catch {
        startFrom = undefined;
      }
      const addArgs = ["worktree", "add", "-b", trimmed, "--", worktreePath];
      if (startFrom) addArgs.push(startFrom);
      await git(repoRoot, addArgs, WORKTREE_TIMEOUT);
    }
  } catch (error) {
    throw new Error(extractGitError(error));
  }

  allowFileRoot(worktreePath);
  invalidateProjectCache();
  invalidateWorktreeListCache();
  return { path: worktreePath, branch: trimmed };
}

export async function removeWorktree(cwd: string, worktreePath: string, force = false): Promise<void> {
  const worktrees = await listWorktrees(cwd);
  // Git reports worktrees by their real path; the caller's may run through a link
  // (macOS's /var and /tmp are links to /private/...).
  const target = findWorktreeByPath(worktrees, realPathOrSelf(worktreePath));
  if (!target) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
  if (target.isMain) throw new Error("Cannot remove the main worktree");

  try {
    await git(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath]);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  invalidateProjectCache();
  invalidateWorktreeListCache();
}

/**
 * Git refuses to remove a dirty worktree, or one containing initialized
 * submodules, without --force. A locked worktree needs a double force and is
 * deliberately not matched: offering a single force there would just fail.
 */
export function worktreeRemovalRequiresForce(message: string): boolean {
  return worktreeHasUncommittedFiles(message) || /containing submodules/i.test(message);
}

/** The refusal is about modified or untracked files, not initialized submodules. */
export function worktreeHasUncommittedFiles(message: string): boolean {
  return /contains modified or untracked files|is dirty/i.test(message);
}

function extractGitError(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return errorMessage(error);
}
