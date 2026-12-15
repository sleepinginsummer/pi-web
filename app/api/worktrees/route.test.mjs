import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// 工作树目录后缀可配置，继承来的环境变量会移动测试断言的检出位置，加载前清掉。
delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-worktrees-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
const previousAdditionalRoots = globalThis.__piAdditionalAllowedRoots;
const previousGitMutationRootsCache = globalThis.__piGitMutationRootsCache;
const previousAdditionalGitMutationRoots = globalThis.__piAdditionalGitMutationRoots;
const previousProjectCache = globalThis.__piProjectCache;
const previousWorktreeListCache = globalThis.__piWorktreeListCache;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;
delete globalThis.__piGitMutationRootsCache;
delete globalThis.__piAdditionalGitMutationRoots;
delete globalThis.__piProjectCache;
delete globalThis.__piWorktreeListCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  globalThis.__piAdditionalAllowedRoots = previousAdditionalRoots;
  globalThis.__piGitMutationRootsCache = previousGitMutationRootsCache;
  globalThis.__piAdditionalGitMutationRoots = previousAdditionalGitMutationRoots;
  globalThis.__piProjectCache = previousProjectCache;
  globalThis.__piWorktreeListCache = previousWorktreeListCache;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false,
});
const { DELETE, GET, POST } = await jiti.import("./route.ts");
const {
  allowFileRoot,
  allowGitMutationRoot,
  getAllowedFileRoots,
  getAllowedGitMutationRoots,
  isExistingFilePathAllowed,
} = await jiti.import("../../../lib/file-access.ts");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: "pipe" });
}

async function listing(cwd) {
  const url = new URL("http://localhost/api/worktrees");
  url.searchParams.set("cwd", cwd);
  const response = await GET(new Request(url));
  return { status: response.status, body: await response.json() };
}

async function mutate(handler, method, body) {
  const response = await handler(new Request("http://localhost/api/worktrees", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

function resetAllowedRoots() {
  delete globalThis.__piAllowedRootsCache;
  delete globalThis.__piAdditionalAllowedRoots;
  delete globalThis.__piGitMutationRootsCache;
  delete globalThis.__piAdditionalGitMutationRoots;
  delete globalThis.__piProjectCache;
  delete globalThis.__piWorktreeListCache;
}

test("a removed worktree's folder is answered as missing, not as outside the roots (#1875)", async () => {
  const repo = path.join(base, "app");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "base");
  const removed = path.join(base, "app-worktrees", "feature");
  git(repo, "worktree", "add", "--quiet", "-b", "feature", removed);
  // 会话的 cwd 在白名单里，即使目录已删除仍按名称保留。
  allowFileRoot(repo);
  allowFileRoot(removed);
  git(repo, "worktree", "remove", "--force", removed);

  assert.deepEqual(await listing(removed), {
    status: 400,
    body: { error: `Directory does not exist: ${removed}`, reason: "cwd-missing", cwd: removed },
  });
  assert.equal((await listing(repo)).status, 200);
  // 不在白名单里的缺失目录仍直接拒绝，不泄露它是否缺失。
  assert.deepEqual(await listing(path.join(os.tmpdir(), "pi-web-not-allowed", "gone")), {
    status: 403,
    body: { error: "Access denied" },
  });
});

test("a removed worktree's folder still on disk is answered as removed, not as a plain folder (#1925)", async () => {
  const repo = path.join(base, "kept");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "base");
  const good = path.join(base, "kept-worktrees", "good");
  const leftover = path.join(base, "kept-worktrees", "leftover");
  git(repo, "worktree", "add", "--quiet", "-b", "good", good);
  git(repo, "worktree", "add", "--quiet", "-b", "leftover", leftover);
  allowFileRoot(repo);
  allowFileRoot(good);
  allowFileRoot(leftover);
  git(repo, "worktree", "remove", "--force", leftover);
  fs.mkdirSync(leftover);

  const removed = await listing(leftover);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.projectRoot, repo);
  assert.equal(removed.body.isGit, false);
  assert.equal(removed.body.removedWorktree, true);
  // Git 仍认识的工作树，以及不属于任何仓库的普通目录，都不会被标记为已删除工作树。
  const kept = await listing(good);
  assert.equal(kept.body.isGit, true);
  assert.equal(kept.body.currentWorktreePath, good);
  assert.equal("removedWorktree" in kept.body, false);
  // 存活但被 Git 拒绝（这里模拟另一个所有者）的工作树不能当作已删除工作树。
  // 隔离全局和系统配置，避免 CI 的 `safe.directory = *` 让 Git 直接放行。
  const emptyConfig = path.join(base, "empty-gitconfig");
  fs.writeFileSync(emptyConfig, "");
  const refusing = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const saved = Object.fromEntries(Object.keys(refusing).map((key) => [key, process.env[key]]));
  Object.assign(process.env, refusing);
  try {
    // 本地工作树列表有缓存，换环境后先清掉，确保按新的 Git 结果判断。
    delete globalThis.__piWorktreeListCache;
    delete globalThis.__piProjectCache;
    const refused = await listing(good);
    assert.equal(refused.body.isGit, false);
    assert.equal("removedWorktree" in refused.body, false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  allowFileRoot(plain);
  const outside = await listing(plain);
  assert.equal(outside.body.isGit, false);
  assert.equal("removedWorktree" in outside.body, false);
});

test("a repository subdirectory does not expose or allow the enclosing repo and its worktrees", async () => {
  resetAllowedRoots();
  const repo = path.join(base, "monorepo");
  const subdir = path.join(repo, "packages", "public");
  const siblingSecret = path.join(repo, "packages", "secret");
  fs.mkdirSync(subdir, { recursive: true });
  fs.mkdirSync(siblingSecret, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "base");
  const linked = path.join(base, "monorepo-worktrees", "other");
  git(repo, "worktree", "add", "--quiet", "-b", "other", linked);
  const linkedSubdir = path.join(linked, "packages", "public");
  fs.mkdirSync(linkedSubdir, { recursive: true });

  // 只把子目录作为工作区打开，外层仓库及其工作树都不在白名单里。
  allowFileRoot(subdir);

  const subListing = await listing(subdir);
  assert.equal(subListing.status, 200);
  assert.equal(subListing.body.isGit, true);
  assert.equal(subListing.body.isTopLevel, false);
  assert.equal(subListing.body.projectRoot, subdir);
  assert.equal(subListing.body.currentWorktreePath, null);
  assert.deepEqual(subListing.body.worktrees, []);

  // 外层仓库、兄弟目录和链接工作树都没有被授权。
  let roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(subdir, roots), true);
  assert.equal(isExistingFilePathAllowed(repo, roots), false);
  assert.equal(isExistingFilePathAllowed(siblingSecret, roots), false);
  assert.equal(isExistingFilePathAllowed(linked, roots), false);

  // POST / DELETE 也必须拒绝子目录，不能创建/授权或删除外层仓库的工作树。
  const created = await mutate(POST, "POST", { cwd: subdir, branch: "escape" });
  assert.equal(created.status, 403);
  const escapedPath = path.join(base, "monorepo-worktrees", "escape");
  assert.equal(fs.existsSync(escapedPath), false);
  roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(repo, roots), false);

  const deleted = await mutate(DELETE, "DELETE", { cwd: subdir, path: linked, force: true });
  assert.equal(deleted.status, 403);
  assert.equal(fs.existsSync(linked), true);

  // 链接工作树内部的子目录同样遵守这条边界。
  resetAllowedRoots();
  allowFileRoot(linkedSubdir);
  const linkedSubListing = await listing(linkedSubdir);
  assert.equal(linkedSubListing.status, 200);
  assert.equal(linkedSubListing.body.isGit, true);
  assert.equal(linkedSubListing.body.isTopLevel, false);
  assert.equal(linkedSubListing.body.currentWorktreePath, null);
  assert.deepEqual(linkedSubListing.body.worktrees, []);
  roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(repo, roots), false);
  assert.equal(isExistingFilePathAllowed(linked, roots), false);
  assert.equal((await mutate(POST, "POST", { cwd: linkedSubdir, branch: "escape2" })).status, 403);

  // 直接打开仓库根目录仍会列出并授权它的工作树。
  resetAllowedRoots();
  allowFileRoot(repo);
  const rootListing = await listing(repo);
  assert.equal(rootListing.status, 200);
  assert.equal(rootListing.body.isGit, true);
  assert.equal(rootListing.body.isTopLevel, true);
  assert.equal(rootListing.body.currentWorktreePath, repo);
  assert.equal(rootListing.body.worktrees.length, 2);
  roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(linked, roots), true);
});

test("POST and DELETE still manage worktrees from bare and .bare roots and keep 400 on non-git folders", async () => {
  resetAllowedRoots();
  const source = path.join(base, "bare-source");
  fs.mkdirSync(source);
  git(source, "init", "--quiet", "-b", "main");
  git(source, "commit", "--quiet", "--allow-empty", "-m", "base");

  // 裸仓库根（SessionSidebar 对裸仓库发送 project.root 作为工作树写操作目录）。
  const bare = path.join(base, "bare.git");
  git(base, "clone", "--quiet", "--bare", source, bare);
  allowFileRoot(bare);
  const bareCreated = await mutate(POST, "POST", { cwd: bare, branch: "bare-feat" });
  assert.equal(bareCreated.status, 200);
  assert.equal(fs.existsSync(bareCreated.body.path), true);
  const bareRemoved = await mutate(DELETE, "DELETE", { cwd: bare, path: bareCreated.body.path });
  assert.equal(bareRemoved.status, 200);
  assert.equal(fs.existsSync(bareCreated.body.path), false);

  // `.bare` 布局的项目根（`project/.git` 指向 `project/.bare`）。
  const dotBareProject = path.join(base, "dotbare-project");
  fs.mkdirSync(dotBareProject);
  git(base, "clone", "--quiet", "--bare", source, path.join(dotBareProject, ".bare"));
  fs.writeFileSync(path.join(dotBareProject, ".git"), "gitdir: ./.bare\n");
  allowFileRoot(dotBareProject);
  const dotBareCreated = await mutate(POST, "POST", { cwd: dotBareProject, branch: "dotbare-feat" });
  assert.equal(dotBareCreated.status, 200);
  assert.equal(fs.existsSync(dotBareCreated.body.path), true);
  const dotBareRemoved = await mutate(DELETE, "DELETE", { cwd: dotBareProject, path: dotBareCreated.body.path });
  assert.equal(dotBareRemoved.status, 200);
  assert.equal(fs.existsSync(dotBareCreated.body.path), false);

  // 非 Git 目录仍返回 400（Git 报错），而不是 403。
  const plainDir = path.join(base, "plain-post");
  fs.mkdirSync(plainDir);
  allowFileRoot(plainDir);
  const nonGit = await mutate(POST, "POST", { cwd: plainDir, branch: "feat" });
  assert.equal(nonGit.status, 400);
});

test("从已获 Git 写操作授权的仓库根创建的工作树同步获得写操作授权", async () => {
  resetAllowedRoots();
  const repo = path.join(base, "mutation-repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "base");
  allowFileRoot(repo);
  allowGitMutationRoot(repo);

  const created = await mutate(POST, "POST", { cwd: repo, branch: "mutation-feat" });
  assert.equal(created.status, 200);
  const mutationRoots = await getAllowedGitMutationRoots();
  assert.equal(isExistingFilePathAllowed(created.body.path, mutationRoots), true);
  resetAllowedRoots();
});
