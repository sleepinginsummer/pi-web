import test from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import fs, { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  authorizeGitBranchMutation,
  resolveGitWorktreeTopLevel,
  switchGitBranchSafely,
} = await jiti.import("./git-branches.ts");
const {
  allowFileRoot,
  getAdditionalAllowedRoots,
  getAdditionalGitMutationRoots,
  normalizeSlashes,
} = await jiti.import("./allowed-roots.ts");

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      LC_ALL: "C",
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createTempGitRepoWithSubdir() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-git-branch-auth-")));
  const subDir = join(repo, "packages", "sub");
  mkdirSync(subDir, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "root.txt"), "root-main\n");
  writeFileSync(join(subDir, "sub.txt"), "sub-main\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init main"]);
  git(repo, ["checkout", "-b", "feat"]);
  writeFileSync(join(repo, "root.txt"), "root-feat\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat commit"]);
  git(repo, ["checkout", "main"]);
  return { repo, subDir };
}

const { GET, POST } = await jiti.import("../app/api/git/branches/route.ts");
const { listWorktrees, resolveProject, invalidateProjectCache } = await jiti.import("./worktree.ts");

function traceGit(t) {
  const calls = [];
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.file === "git") {
      const call = { args: options.args.slice(2), closed: false };
      calls.push(call);
      this.once("close", () => { call.closed = true; });
      call.overlapsFirst = !calls[0].closed;
    }
    return spawn.call(this, options);
  });
  return calls;
}

test("branches GET probes the checkout once, refreshes HEAD and never lends POST its authorization", async (t) => {
  const { repo, subDir } = createTempGitRepoWithSubdir();
  const previous = [globalThis.__piAllowedRootsCache, globalThis.__piGitMutationRootsCache];
  t.after(() => {
    [globalThis.__piAllowedRootsCache, globalThis.__piGitMutationRootsCache] = previous;
    rmSync(repo, { recursive: true, force: true });
  });
  const calls = traceGit(t);
  const nextUrl = new URL("http://localhost/api/git/branches");
  nextUrl.searchParams.set("cwd", subDir);
  const roots = (root) => ({ roots: new Set([root]), expiresAt: Infinity });
  globalThis.__piAllowedRootsCache = roots(repo);
  for (const [branch, allowed] of [["main", true], ["feat", false]]) {
    git(repo, ["switch", branch]);
    globalThis.__piGitMutationRootsCache = roots(allowed ? repo : subDir);
    calls.length = 0;
    const body = await (await GET({ nextUrl })).json();
    assert.equal(body.currentBranch, branch);
    assert.equal(body.projectRoot, subDir);
    assert.equal(body.canSwitch, allowed);
    assert.equal(calls.filter(({ args }) => args.includes("--show-toplevel")).length, 1);
    assert.deepEqual(calls.filter(({ args }) => args.includes("for-each-ref")).map(({ args }) => args[0]), allowed ? [repo] : []);
    if (!allowed) assert.deepEqual(body.branches, [branch]);
    if (allowed) {
      globalThis.__piGitMutationRootsCache = roots(subDir);
      calls.length = 0;
      const response = await POST(new Request(nextUrl, {
        method: "POST",
        headers: { host: nextUrl.host, origin: nextUrl.origin, "content-type": "application/json" },
        body: JSON.stringify({ cwd: subDir, branch: "feat" }),
      }));
      assert.equal(response.status, 403);
      assert.ok(calls.some(({ args }) => args.includes("--show-toplevel")));
      assert.equal(git(repo, ["branch", "--show-current"]), "main");
    }
  }
});

test("branches GET checks the linked checkout itself and rejects symlink escapes before spawning Git", async (t) => {
  const { repo } = createTempGitRepoWithSubdir();
  const linked = `${repo}-linked`;
  const previous = [globalThis.__piAllowedRootsCache, globalThis.__piGitMutationRootsCache];
  t.after(() => {
    [globalThis.__piAllowedRootsCache, globalThis.__piGitMutationRootsCache] = previous;
    rmSync(linked, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  git(repo, ["worktree", "add", linked, "feat"]);
  const link = join(repo, "alias");
  fs.symlinkSync(linked, link, "junction");
  const nextUrl = new URL("http://localhost/api/git/branches");
  nextUrl.searchParams.set("cwd", link);
  globalThis.__piAllowedRootsCache = { roots: new Set([repo]), expiresAt: Infinity };
  globalThis.__piGitMutationRootsCache = { roots: new Set([repo]), expiresAt: Infinity };
  const calls = traceGit(t);
  assert.equal((await GET({ nextUrl })).status, 403);
  assert.equal(calls.length, 0);
  globalThis.__piAllowedRootsCache.roots.add(linked);
  const denied = await (await GET({ nextUrl })).json();
  assert.equal(denied.projectRoot, repo);
  assert.equal(denied.canSwitch, false);
  assert.deepEqual(denied.branches, ["feat"]);
  globalThis.__piGitMutationRootsCache.roots.add(linked);
  const allowed = await (await GET({ nextUrl })).json();
  assert.equal(allowed.canSwitch, true);
  assert.deepEqual(calls.filter(({ args }) => args.includes("for-each-ref")).map(({ args }) => args[0]), [linked]);
});

test("worktree listing starts independent Git reads together", async (t) => {
  const { repo } = createTempGitRepoWithSubdir();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const calls = traceGit(t);
  const exists = t.mock.method(fs, "existsSync");
  syncBuiltinESMExports();
  t.after(() => {
    exists.mock.restore();
    syncBuiltinESMExports();
  });
  const rows = await listWorktrees(repo);
  assert.equal(rows[0].path, repo);
  assert.equal(exists.mock.calls.filter(({ arguments: [path] }) => path === repo || path === join(repo, ".git")).length, 0);
  for (const command of ["worktree", "for-each-ref", "config"]) {
    assert.ok(calls.some(({ args, overlapsFirst }) => args.includes(command) && overlapsFirst), command);
  }
});

test("cwd invalidation detaches a pending project lookup", async (t) => {
  const { repo } = createTempGitRepoWithSubdir();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const calls = traceGit(t);
  const pending = resolveProject(repo);
  invalidateProjectCache(repo);
  await Promise.all([pending, resolveProject(repo)]);
  assert.equal(calls.filter(({ args }) => args.includes("--show-toplevel")).length, 2);
});

test("allowFileRoot (browsing worktrees) never expands Git mutation roots", () => {
  const fakeRepo = `/tmp/pi-web-browse-only-${Date.now()}`;
  allowFileRoot(fakeRepo);
  const key = normalizeSlashes(fakeRepo);
  assert.equal(getAdditionalAllowedRoots().has(key), true);
  assert.equal(getAdditionalGitMutationRoots().has(key), false);
  getAdditionalAllowedRoots().delete(key);
});

test("authorizeGitBranchMutation and switchGitBranchSafely share mutation roots isolated from browse roots", async () => {
  const { repo, subDir } = createTempGitRepoWithSubdir();
  try {
    const topLevel = await resolveGitWorktreeTopLevel(subDir);
    assert.equal(topLevel, repo);

    // 模拟 GET /api/worktrees 把主仓库顶层加入文件浏览白名单（browseRoots 包含 repo），
    // 但 Git 写操作白名单（mutationRoots）仍然只授权了子目录 subDir：
    const browseExpandedOptions = {
      getBrowseRoots: async () => new Set([subDir, repo]),
      getMutationRoots: async () => new Set([subDir]),
    };

    // GET 的 canSwitch 与 POST 必须一致拒绝，主仓库分支保持 main
    const canSwitchDenied = await authorizeGitBranchMutation(subDir, browseExpandedOptions);
    assert.equal(canSwitchDenied.ok, false);
    assert.equal(canSwitchDenied.status, 403);

    const denied = await switchGitBranchSafely(subDir, "feat", browseExpandedOptions);
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);
    assert.equal(git(repo, ["branch", "--show-current"]), "main");

    // 仅当真实工作树顶层本身处于 Git 写操作白名单内时，才允许切分支
    const authorizedOptions = {
      getBrowseRoots: async () => new Set([repo]),
      getMutationRoots: async () => new Set([repo]),
    };
    const canSwitchAllowed = await authorizeGitBranchMutation(subDir, authorizedOptions);
    assert.equal(canSwitchAllowed.ok, true);
    assert.equal(canSwitchAllowed.worktreeTopLevel, repo);

    const allowed = await switchGitBranchSafely(subDir, "feat", authorizedOptions);
    assert.equal(allowed.ok, true);
    assert.equal(allowed.data.currentBranch, "feat");
    assert.equal(allowed.data.canSwitch, true);
    assert.equal(git(repo, ["branch", "--show-current"]), "feat");

    // 非法选项前缀与不存在分支分别返回 400 / 404
    const badName = await switchGitBranchSafely(subDir, "--force", authorizedOptions);
    assert.equal(badName.ok, false);
    assert.equal(badName.status, 400);

    const missing = await switchGitBranchSafely(subDir, "does-not-exist", authorizedOptions);
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
