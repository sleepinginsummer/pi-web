import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { appendCreatedWorktree, parseWorktreeState, selectMatchedWorktreeState } = await jiti.import("./useWorktreeState.ts");
const {
  WorktreeMutationError,
  createWorktreeRequest,
  directoryIssueFromListing,
  fetchWorktreeListing,
  newSessionCwdIsGone,
  newSessionCwdOf,
  planNewSessionDirectory,
  removeWorktreeRequest,
} = await jiti.import("../lib/worktree-client.ts");

test("parseWorktreeState 只提交完整的活动项目快照", () => {
  assert.deepEqual(parseWorktreeState("/repo", {
    projectRoot: "/repo",
    isGit: true,
    isTopLevel: true,
    currentWorktreePath: "/repo",
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
  }), {
    forCwd: "/repo",
    projectRoot: "/repo",
    isGit: true,
    isTopLevel: true,
    currentWorktreePath: "/repo",
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
  });
  assert.throws(() => parseWorktreeState("/repo", {}), /missing projectRoot/);
});

test("appendCreatedWorktree 乐观追加且不制造重复项", () => {
  const snapshot = {
    forCwd: "/repo",
    projectRoot: "/repo",
    isGit: true,
    isTopLevel: true,
    currentWorktreePath: "/repo",
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
  };
  const created = { path: "/repo-wt", branch: "feature", isMain: false };
  const next = appendCreatedWorktree(snapshot, created);

  assert.equal(next.forCwd, "/repo-wt");
  assert.deepEqual(next.worktrees, [...snapshot.worktrees, created]);
  assert.equal(appendCreatedWorktree(next, created), next);
  assert.equal(appendCreatedWorktree(null, created), null);
});

test("createWorktreeRequest 统一创建协议并返回领域对象", async () => {
  let request;
  const created = await createWorktreeRequest("/repo", "feature", async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({ path: "/repo-wt" }), { status: 200 });
  });

  assert.equal(request.url, "/api/worktrees");
  assert.equal(request.init.method, "POST");
  assert.deepEqual(JSON.parse(request.init.body), { cwd: "/repo", branch: "feature" });
  assert.deepEqual(created, { path: "/repo-wt", branch: "feature", isMain: false });
});

test("removeWorktreeRequest 保留脏目录确认信号", async () => {
  await assert.rejects(
    removeWorktreeRequest("/repo", "/repo-wt", false, async () => (
      new Response(JSON.stringify({ error: "dirty", dirty: true }), { status: 409 })
    )),
    (error) => error instanceof WorktreeMutationError && error.dirty === true,
  );
});


test("selectMatchedWorktreeState 切换项目后屏蔽上一项目的旧快照", () => {
  const snapshot = {
    forCwd: "/project-a",
    projectRoot: "/project-a",
    isGit: true,
    isTopLevel: true,
    currentWorktreePath: "/project-a",
    worktrees: [{ path: "/project-a", branch: "main", isMain: true }],
  };
  assert.equal(selectMatchedWorktreeState(snapshot, "/project-a"), snapshot);
  assert.equal(selectMatchedWorktreeState(snapshot, "/project-b"), null);
  assert.equal(selectMatchedWorktreeState(snapshot, null), null);
});

test("fetchWorktreeListing 将已删除目录的 cwd-missing 400 识别为 missing", async () => {
  let requestedUrl;
  const result = await fetchWorktreeListing("/gone", async (url) => {
    requestedUrl = url;
    return new Response(JSON.stringify({
      error: "Directory does not exist: /gone",
      reason: "cwd-missing",
      cwd: "/gone",
    }), { status: 400 });
  });

  assert.equal(requestedUrl, "/api/worktrees?cwd=%2Fgone");
  assert.deepEqual(result, { kind: "missing", cwd: "/gone" });
  assert.deepEqual(directoryIssueFromListing(result), {
    cwd: "/gone",
    reason: "cwd-missing",
    projectRoot: null,
  });
});

test("fetchWorktreeListing 区分已移除工作树、普通错误与中止", async () => {
  const removed = await fetchWorktreeListing("/repo-worktrees/old", async () => (
    new Response(JSON.stringify({
      projectRoot: "/repo",
      isGit: false,
      isTopLevel: true,
      currentWorktreePath: null,
      worktrees: [],
      removedWorktree: true,
    }), { status: 200 })
  ));
  assert.equal(removed.kind, "ok");
  assert.equal(removed.removedWorktree, true);
  assert.deepEqual(directoryIssueFromListing(removed), {
    cwd: "/repo-worktrees/old",
    reason: "removed-worktree",
    projectRoot: "/repo",
  });

  const forbidden = await fetchWorktreeListing("/repo/sub", async () => (
    new Response(JSON.stringify({ error: "Worktrees can only be managed from a repository or worktree root" }), { status: 403 })
  ));
  assert.deepEqual(forbidden, {
    kind: "error",
    status: 403,
    error: "Worktrees can only be managed from a repository or worktree root",
  });
  assert.equal(directoryIssueFromListing(forbidden), null);

  await assert.rejects(
    () => fetchWorktreeListing("/repo", async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }),
    /aborted/,
  );
});

test("newSessionCwdOf 仅让已移除工作树回退到仓库根，否则交给目录选择器", () => {
  assert.equal(newSessionCwdOf("/repo-worktrees/old", "/repo-worktrees/old", "/repo"), "/repo");
  assert.equal(newSessionCwdOf("/repo", "/repo-worktrees/old", "/repo"), "/repo");
  assert.equal(newSessionCwdOf("/repo-worktrees/old", null, "/repo"), "/repo-worktrees/old");
  assert.equal(newSessionCwdOf("/repo-worktrees/old", "/repo-worktrees/old", null), "/repo-worktrees/old");

  assert.equal(newSessionCwdIsGone("/repo-worktrees/old", "/repo-worktrees/old", "/repo"), false);
  assert.equal(newSessionCwdIsGone("/repo-worktrees/old", "/repo-worktrees/old", null), true);
  assert.equal(newSessionCwdIsGone("/repo", "/repo-worktrees/old", null), false);

  assert.deepEqual(planNewSessionDirectory("/repo-worktrees/old", "/repo-worktrees/old", "/repo"), {
    cwd: "/repo",
    removed: true,
    needsFolderPicker: false,
  });
  assert.deepEqual(planNewSessionDirectory("/repo-worktrees/old", "/repo-worktrees/old", null), {
    cwd: "/repo-worktrees/old",
    removed: true,
    needsFolderPicker: true,
  });
  assert.deepEqual(planNewSessionDirectory("/repo", "/repo-worktrees/old", "/repo"), {
    cwd: "/repo",
    removed: false,
    needsFolderPicker: false,
  });
  assert.deepEqual(planNewSessionDirectory(null, null, "/repo"), {
    cwd: null,
    removed: false,
    needsFolderPicker: false,
  });
});
