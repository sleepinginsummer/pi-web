import {
  getAdditionalAllowedRoots,
  getAdditionalGitMutationRoots,
  normalizeSlashes,
} from "./allowed-roots";
import { isExistingPathWithinRoots, isPathWithinRoots } from "./path-security";
import { readProjectDirectories } from "./project-directories";
import { listAllSessions } from "./session-reader";
import { hasTeamRebuildSessionCommit, persistTeamRebuildSessionCommit } from "./team-rebuild-session-commit";
import { readCommittedTeamRebuildSessions } from "./teams";
export { allowFileRoot, allowGitMutationRoot, normalizeSlashes } from "./allowed-roots";
export { isWindowsAbsolutePath } from "./paths";

// Short-TTL cache for the allowed-roots set. Without this, every file list/read
// request re-scans every pi session on disk just to check access. 5s is short
// enough that newly-created cwds appear promptly; stored on globalThis so it
// survives Next.js hot-reload.
declare global {
  var __piAllowedRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
  var __piGitMutationRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
}

const ALLOWED_ROOTS_TTL_MS = 5_000;

export async function getAllowedFileRoots(): Promise<Set<string>> {
  const now = Date.now();
  const cached = globalThis.__piAllowedRootsCache;
  if (cached && cached.expiresAt > now) return cached.roots;

  const sessions = await listAllSessions();
  const roots = new Set<string>();
  let committedRebuilds: Set<string> | undefined;
  for (const s of sessions) {
    if (s.requiresTeamRebuildCommit && !hasTeamRebuildSessionCommit(s.id)) {
      // 团队提交是授权的提交点，也能补写旧会话或提交后中断时缺失的凭据。
      committedRebuilds ??= readCommittedTeamRebuildSessions();
      if (!committedRebuilds.has(s.id)) continue;
      persistTeamRebuildSessionCommit(s.id);
    }
    if (s.cwd) roots.add(normalizeSlashes(s.cwd));
    // The project root (main repo shared by all worktrees) is browsable too —
    // the project dropdown lists it even when only worktrees have sessions.
    if (s.projectRoot) roots.add(normalizeSlashes(s.projectRoot));
  }

  for (const root of getAdditionalAllowedRoots()) roots.add(root);

  globalThis.__piAllowedRootsCache = { roots, expiresAt: now + ALLOWED_ROOTS_TTL_MS };
  return roots;
}


/**
 * 仅返回获准执行 Git 工作树写操作（如切分支）的根目录集合。
 * 与文件浏览白名单严格隔离：
 * - 不包含由会话子目录反推出来的 s.projectRoot；
 * - 不包含仅因浏览工作树列表（GET /api/worktrees）或文件审批加入的浏览根目录。
 */
export async function getAllowedGitMutationRoots(): Promise<Set<string>> {
  const now = Date.now();
  const cached = globalThis.__piGitMutationRootsCache;
  if (cached && cached.expiresAt > now) return cached.roots;

  const sessions = await listAllSessions();
  const roots = new Set<string>();
  let committedRebuilds: Set<string> | undefined;
  for (const s of sessions) {
    if (s.requiresTeamRebuildCommit && !hasTeamRebuildSessionCommit(s.id)) {
      committedRebuilds ??= readCommittedTeamRebuildSessions();
      if (!committedRebuilds.has(s.id)) continue;
      persistTeamRebuildSessionCommit(s.id);
    }
    if (s.cwd) roots.add(normalizeSlashes(s.cwd));
  }

  for (const projectDir of readProjectDirectories()) {
    roots.add(normalizeSlashes(projectDir));
  }

  for (const root of getAdditionalGitMutationRoots()) roots.add(root);

  globalThis.__piGitMutationRootsCache = { roots, expiresAt: now + ALLOWED_ROOTS_TTL_MS };
  return roots;
}

/** Authorize a path lexically, without touching the filesystem. */
export function isFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  return isPathWithinRoots(target, allowedRoots);
}

/** Authorize an existing path after resolving symbolic links. */
export function isExistingFilePathAllowed(target: string, allowedRoots: Set<string>): boolean {
  return isExistingPathWithinRoots(target, allowedRoots);
}

/**
 * The answer that refuses a request's project folder: 400 without one, 403
 * when it is outside the folders Pi Web may read. Undefined when allowed.
 */
export async function cwdAccessRefusal(cwd: string | null | undefined): Promise<Response | undefined> {
  if (!cwd) return Response.json({ error: "cwd required" }, { status: 400 });
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) return Response.json({ error: "Access denied" }, { status: 403 });
  return undefined;
}
