import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { addWorktree, findCurrentWorktreePath, isWorktreeRoot, listWorktrees, removeWorktree, resolveProject, WorktreeBranchInUseError, worktreeRemovalRequiresForce } from "@/lib/worktree";
import { allowFileRoot, allowGitMutationRoot, getAllowedFileRoots, getAllowedGitMutationRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import { projectIdentityKey } from "@/lib/project-identity";
import { errorMessage } from "@/lib/errors";
import { cwdMissingBody } from "@/lib/missing-cwd";

/** Same gate as /api/files: only session cwds / project roots / explicitly
 *  allowed dirs may be inspected or mutated through this endpoint. */
async function checkCwdAllowed(cwd: string): Promise<NextResponse | null> {
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots) || !isExistingFilePathAllowed(cwd, allowedRoots)) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  return null;
}

/**
 * 工作树写操作只能从仓库或工作树的顶层目录发起，不能从仓库子目录发起；
 * 否则子目录工作区可以创建（并自动授权）或删除其所属仓库的工作树。
 */
async function checkWorktreeRootAllowed(cwd: string): Promise<NextResponse | null> {
  if (await isWorktreeRoot(cwd) === false) {
    return NextResponse.json(
      { error: "Worktrees can only be managed from a repository or worktree root" },
      { status: 403 },
    );
  }
  return null;
}

/** `repoRoot` 的工作树列表能正常返回且 `cwd` 不在其中时返回 true。 */
async function isRemovedFrom(repoRoot: string, cwd: string): Promise<boolean> {
  try {
    return findCurrentWorktreePath(await listWorktrees(repoRoot), cwd) === null;
  } catch {
    return false;
  }
}

// GET /api/worktrees?cwd=  →  { projectRoot, projectKey, isGit, isTopLevel, currentWorktreePath, worktrees, removedWorktree? }
export async function GET(req: Request) {
  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    // 已删除工作树的目录不存在，后面的存在性检查会把它当成根目录外而拒绝；
    // 对按名称仍在白名单内的路径返回带类型的缺失响应，避免新会话继续落在这里（#1875）。
    if (!existsSync(cwd) && isFilePathAllowed(cwd, await getAllowedFileRoots())) {
      return NextResponse.json(cwdMissingBody(cwd), { status: 400 });
    }
    const denied = await checkCwdAllowed(cwd);
    if (denied) return denied;

    const project = await resolveProject(cwd);
    let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
    let currentWorktreePath: string | null = null;
    let isGit = true;
    let removedWorktree = false;
    try {
      worktrees = await listWorktrees(cwd);
      currentWorktreePath = findCurrentWorktreePath(worktrees, cwd);
    } catch {
      isGit = false;
      // Git 拒绝了 resolveProject() 视为链接工作树的目录：可能是工作树已删除
      // 但目录仍留在磁盘上（删除中断或被重新创建），同样不能作为新会话位置
      // （#1875、#1925）。只有仓库能确认这一点：存活的工作树在超时或所有权
      // 校验失败时也会走到这里。
      removedWorktree = project.isWorktree && await isRemovedFrom(project.projectRoot, cwd);
    }
    if (project.isTopLevel && currentWorktreePath !== null) {
      // 列表里的每个路径都是 Git 确认属于本项目的工作树；即使用户还没有为其中
      // 任何一个建立会话，也允许文件浏览器访问（addWorktree 的内存白名单重启即失效）。
      for (const w of worktrees) allowFileRoot(w.path);
    } else {
      // 子目录保留自己的项目根和文件白名单边界：保留 isGit 供侧栏显示禁用的
      // “打开仓库根目录”提示，但不暴露、也不授权访问外层仓库及其工作树。
      worktrees = [];
      currentWorktreePath = null;
    }
    return NextResponse.json({
      projectRoot: project.projectRoot,
      projectKey: projectIdentityKey(project.projectRoot),
      isGit,
      isTopLevel: project.isTopLevel,
      currentWorktreePath,
      worktrees,
      ...(removedWorktree ? { removedWorktree: true } : {}),
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/worktrees  body: { cwd, branch }  →  { path, branch }
//   409 { code: "branch_in_use", branch, worktreePath } when another worktree has the branch,
//   code "branch_worktree_missing" when that worktree's folder is gone (git worktree prune clears it)
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; branch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!existsSync(body.cwd)) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    const result = await addWorktree(body.cwd, body.branch);
    // 保留本地 Git 写操作白名单语义：只有原本获准执行 Git 写操作的根目录，
    // 新建出的工作树才同步加入该白名单（与文件浏览白名单隔离）。
    if (isExistingFilePathAllowed(body.cwd, await getAllowedGitMutationRoots())) {
      allowGitMutationRoot(result.path);
    }
    return NextResponse.json(result);
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof WorktreeBranchInUseError) {
      return NextResponse.json(
        {
          error: message,
          code: error.missing ? "branch_worktree_missing" : "branch_in_use",
          branch: error.branch,
          worktreePath: error.worktreePath,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

// DELETE /api/worktrees  body: { cwd, path, force? }
export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; path?: string; force?: boolean };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.path || typeof body.path !== "string") {
      return NextResponse.json({ error: "path is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    await removeWorktree(body.cwd, body.path, body.force === true);
    return NextResponse.json({ success: true });
  } catch (error) {
    const message = errorMessage(error);
    // Git refuses some worktree removals without --force, including worktrees
    // with submodule state. Surface that so the UI can offer confirmation.
    const dirty = worktreeRemovalRequiresForce(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
