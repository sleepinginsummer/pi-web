import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { encodeFilePathForApi, getFileDirectory, getFileName, getRelativeFilePath, joinFilePath } =
  await jiti.import("./file-paths.ts");
const { filePathFromApiSegments, resolveExistingPath, samePath, toNativePath } = await jiti.import("./paths.ts");
const { portablePathIdentity, samePortablePath } = await jiti.import("./path-equality.ts");
const { inferRemovedWorktree, invalidateProjectCache, resolveProject, resolveWorktreeBaseDir } =
  await jiti.import("./worktree.ts");

function* words(alphabet, depth) {
  yield [];
  if (!depth) return;
  for (const first of alphabet) {
    for (const rest of words(alphabet, depth - 1)) yield [first, ...rest];
  }
}

function decodeRoute(encoded) {
  return filePathFromApiSegments(encoded ? encoded.split("/").map(decodeURIComponent) : []);
}

const roots = ["/", "C:/", "d:/", "//Host/Share/"];
const names = ["a", "two words", "项目", "#1%20.txt", "a+b"];

test("8f3de692 c2b2e86e c04bab75 | API segments preserve POSIX, drive and UNC roots", () => {
  for (const root of roots) {
    const alphabet = root === "/" ? [...names, "a\\b"] : names;
    for (const parts of words(alphabet, 3)) {
      const path = root + parts.join("/");
      const expected = path === "//Host/Share/" ? "//Host/Share" : path;
      for (const input of root === "/" ? [path] : [path, path.replaceAll("/", "\\")]) {
        const encoded = encodeFilePathForApi(input);
        assert.doesNotMatch(encoded, /(^\/|\/\/|[ #?\\])/);
        if (root.startsWith("//")) assert.equal(encoded.split("/")[0], "%2F%2FHost");
        assert.equal(decodeRoute(encoded), expected, input);
        assert.equal(encodeFilePathForApi(expected), encoded, input);
      }
    }
  }
});

test("c2b2e86e 8f3de692 | POSIX drive-shaped names round-trip separately from legacy Windows URLs", () => {
  for (const drive of ["C:", "d:"]) {
    for (const tail of ["/notes.txt", "", "/项目/#%20.txt"]) {
      const legacy = `${drive[0]}%3A${tail.split("/").map(encodeURIComponent).join("/")}`;
      const windows = drive + (tail || "/");
      assert.equal(encodeFilePathForApi(windows), legacy);
      assert.equal(decodeRoute(legacy), windows);
      const posix = `/${drive}${tail}`;
      const encoded = encodeFilePathForApi(posix);
      assert.equal(encoded, `%2F${legacy}`);
      assert.equal(decodeRoute(encoded), posix);
    }
    for (const posix of [`/${drive}\\notes.txt`, `/${drive}/a\\b`]) {
      assert.equal(decodeRoute(encodeFilePathForApi(posix)), posix);
    }
  }
});

test("4ce7eab3 8f3de692 | directory and basename reconstruct a file, relative names respect segment boundaries", () => {
  for (const root of roots) {
    const sibling = `${root}application/file`;
    assert.equal(getRelativeFilePath(sibling, `${root}app`), sibling);
    for (const dirs of words(names, 2)) {
      const parent = dirs.length ? root + dirs.join("/") : root;
      for (const name of names) {
        const path = root + [...dirs, name].join("/");
        const input = root === "/" ? path : path.replaceAll("/", "\\");
        assert.equal(getFileName(input), name);
        assert.equal(joinFilePath(getFileDirectory(input), getFileName(input)), path);
        assert.equal(getRelativeFilePath(input, parent), name);
      }
    }
  }
});

test("b3e1eed7 d93a4fd8 | Git and native spellings define the same project partition", () => {
  for (const root of roots) {
    const windows = root !== "/";
    for (const dirs of words(["Repo", "src", "项目"], 2)) {
      const path = root + [...dirs, "File"].join("/");
      const variants = [path, `${root}./${dirs.join("/")}/File/`];
      if (windows) variants.push(path.toLowerCase().replaceAll("/", "\\"));
      for (const a of variants) {
        assert.equal(samePath(a, toNativePath(a)), true);
        for (const b of variants) {
          assert.equal(samePortablePath(a, b, windows), true, `${a} vs ${b}`);
          assert.equal(portablePathIdentity(a), portablePathIdentity(b));
          assert.equal(samePortablePath(a, `${b}2`, windows), false);
        }
      }
      assert.equal(samePortablePath(path, path.toLowerCase(), windows), windows);
    }
  }
});

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi path-")));
  const suffix = process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
  delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
  t.after(() => {
    if (suffix === undefined) delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
    else process.env.PI_WEB_WORKTREE_BASE_SUFFIX = suffix;
    invalidateProjectCache();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function init(repo) {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "commit", "--allow-empty", "-m", "seed");
}

function info(projectRoot, branch = null, isTopLevel = false, isWorktree = false) {
  return { projectRoot, branch, isTopLevel, isWorktree };
}

async function check(cwd, expected) {
  invalidateProjectCache(cwd);
  const pair = await Promise.all([resolveProject(cwd), resolveProject(cwd)]);
  for (const actual of [...pair, await resolveProject(cwd)]) assert.deepEqual(actual, expected, cwd);
}

test("dd250baf 51fd0e76 | existing and missing descendants of a linked directory retain their suffix", async (t) => {
  const dir = fixture(t);
  const repo = join(dir, "repo");
  const alias = join(dir, "alias");
  init(repo);
  symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
  await check(alias, info(repo, "main", true));
  for (const parts of words(["src", "文档"], 3)) {
    const target = join(repo, ...parts);
    assert.equal(resolveExistingPath(join(alias, ...parts)), target);
    mkdirSync(target, { recursive: true });
    assert.equal(resolveExistingPath(join(alias, ...parts)), target);
  }
});

test("cc952008 68027935 8bea7899 | plain → unborn → committed → detached, top level and child", async (t) => {
  const repo = fixture(t);
  const child = join(repo, "src");
  mkdirSync(child);
  for (const state of ["plain", "unborn", "committed", "detached"]) {
    if (state === "unborn") git(repo, "init", "-b", "main");
    if (state === "committed") git(repo, "commit", "--allow-empty", "-m", "seed");
    if (state === "detached") git(repo, "checkout", "--detach");
    for (const cwd of [repo, child]) {
      const branch = ["unborn", "committed"].includes(state) ? "main" : null;
      const expected = info(cwd, branch, state !== "plain" && cwd === repo);
      if (state === "detached") expected.headCommit = git(repo, "rev-parse", "--short", "HEAD");
      await check(cwd, expected);
    }
  }
});

test("68027935 11c2aa2c a82b0423 4eb5fd29 f9a370e0 | live → pointer missing → removed → independent checkout", async (t) => {
  const dir = fixture(t);
  const repo = join(dir, "repo");
  const parent = join(dir, "parent");
  init(repo);
  init(parent);
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", repo, "sm");
  const clones = ["one.git", "two.git"].map(name => join(dir, name));
  for (const clone of clones) git(dir, "clone", "--bare", repo, clone);
  for (const root of [repo, ...clones, join(parent, "sm")]) {
    // Keep submodule checkouts outside the enclosing repository during this trace.
    const nested = root === join(parent, "sm");
    const cwd = nested ? join(dir, "linked-sm") : join(`${root}-worktrees`, "feature-x");
    git(root, "worktree", "add", "-b", "feature/x", cwd);
    await check(cwd, info(root, "feature/x", true, true));
    const child = join(cwd, "src");
    mkdirSync(child);
    await check(child, info(child, "feature/x"));
    rmSync(join(cwd, ".git"));
    const fallback = nested ? info(cwd) : info(root, "feature-x", true, true);
    await check(cwd, fallback);
    rmSync(cwd, { recursive: true });
    await check(cwd, fallback);
    assert.deepEqual(inferRemovedWorktree(cwd), nested ? null : fallback);
    init(cwd);
    await check(cwd, info(cwd, "main", true));
  }
});

test("0893328f 51fd0e76 f9a370e0 | suffix × repository presence × depth, synchronous and async grouping agree", async (t) => {
  const dir = fixture(t);
  const repo = join(dir, "repo");
  init(repo);
  for (const root of [repo, join(dir, "absent")]) {
    for (const [suffix, base] of [["  ", `${root}-worktrees`], [" _wt ", `${root}_wt`], ["/wt/", join(root, "wt")]]) {
      process.env.PI_WEB_WORKTREE_BASE_SUFFIX = suffix;
      assert.equal(resolveWorktreeBaseDir(root), base);
      for (const name of ["topic", "修复"]) {
        for (const cwd of [join(base, name), join(base, name, "src")]) {
          const expected = root === repo && cwd === join(base, name) ? info(repo, name, true, true) : null;
          assert.deepEqual(inferRemovedWorktree(cwd), expected);
          await check(cwd, expected ?? info(cwd));
        }
      }
    }
  }
});

test("0893328f 51fd0e76 f9a370e0 | every transition of repository presence × suffix match re-evaluates a removed checkout", async (t) => {
  const dir = fixture(t);
  const repo = join(dir, "repo");
  const moved = join(dir, "moved");
  const cwd = join(`${repo}_wt`, "topic");
  init(repo);
  let present = true;
  const states = [...words([false, true], 2)].filter(bits => bits.length === 2);
  async function visit([exists, matches]) {
    if (present !== exists) renameSync(present ? repo : moved, exists ? repo : moved);
    present = exists;
    process.env.PI_WEB_WORKTREE_BASE_SUFFIX = matches ? "_wt" : "-worktrees";
    const expected = exists && matches ? info(repo, "topic", true, true) : null;
    assert.deepEqual(inferRemovedWorktree(cwd), expected);
    await check(cwd, expected ?? info(cwd));
  }
  for (const from of states) {
    for (const to of states) {
      await visit(from);
      await visit(to);
    }
  }
});

test("0893328f 4eb5fd29 | only registered remnants override ordinary in-repo subdirectories", async (t) => {
  const repo = fixture(t);
  init(repo);
  process.env.PI_WEB_WORKTREE_BASE_SUFFIX = "/wt/";
  const cwd = join(repo, "wt", "topic");
  const elsewhere = join(repo, "other", "topic");
  git(repo, "worktree", "add", "-b", "other", elsewhere);
  rmSync(join(elsewhere, ".git"));
  mkdirSync(cwd, { recursive: true });
  await check(cwd, info(cwd, "main"));
  git(repo, "worktree", "add", "-b", "feature/topic", cwd);
  const linked = info(repo, "feature/topic", true, true);
  await check(cwd, linked);
  rmSync(join(cwd, ".git"));
  await check(cwd, linked);
  const child = join(cwd, "src");
  mkdirSync(child);
  await check(child, info(child, "main"));
  git(repo, "worktree", "prune", "--expire=now");
  await check(cwd, info(cwd, "main"));
  rmSync(cwd, { recursive: true });
  // 路径和登记同时消失时，只能沿用目录名推断。
  await check(cwd, info(repo, "topic", true, true));
});
