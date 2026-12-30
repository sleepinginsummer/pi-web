import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-index-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
const previousAdditionalRoots = globalThis.__piAdditionalAllowedRoots;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  globalThis.__piAdditionalAllowedRoots = previousAdditionalRoots;
  delete globalThis.__piFileIndexCache;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false,
});
const { GET } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { NextRequest } = await jiti.import("next/server");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: "pipe" });
}

async function list(cwd) {
  const url = new URL("http://localhost/api/file-index");
  url.searchParams.set("cwd", cwd);
  return (await (await GET(new NextRequest(url))).json()).files;
}

test("the @ index lists a file in a merge conflict once", async () => {
  const root = fs.mkdtempSync(path.join(base, "repo-"));
  git(root, "init", "--quiet", "-b", "main");
  allowFileRoot(root);
  fs.writeFileSync(path.join(root, "keep.txt"), "base\n");
  fs.writeFileSync(path.join(root, "other.txt"), "x\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "other");
  fs.writeFileSync(path.join(root, "keep.txt"), "other\n");
  git(root, "commit", "-qam", "other");
  git(root, "checkout", "-q", "main");
  fs.writeFileSync(path.join(root, "keep.txt"), "main\n");
  git(root, "commit", "-qam", "main");
  assert.throws(() => git(root, "merge", "other"));
  fs.writeFileSync(path.join(root, "new file.txt"), "n\n");

  assert.deepEqual((await list(root)).sort(), ["keep.txt", "new file.txt", "other.txt"]);
});

test("缓存按 LRU 淘汰最久未用的目录，而不是整体清空", async () => {
  const dirs = [];
  for (let index = 0; index < 21; index += 1) {
    const dir = path.join(base, `lru-${index}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "a.txt"), "x");
    allowFileRoot(dir);
    dirs.push(dir);
  }
  for (const dir of dirs) await list(dir);

  const cache = globalThis.__piFileIndexCache;
  assert.equal(cache.size, 20, "超过上限只淘汰，不清空");
  assert.equal(cache.has(dirs[0]), false, "最久未用的目录被淘汰");
  assert.equal(cache.has(dirs[1]), true, "其余条目仍然可用");

  await list(dirs[0]);
  assert.equal(cache.has(dirs[1]), false, "再次命中会把目录移到最新一端");
  assert.equal(cache.has(dirs[2]), true);
});

test("同一目录的并发冷查询只扫描一次", async () => {
  const dir = path.join(base, "inflight");
  fs.mkdirSync(dir);
  for (let index = 0; index < 20; index += 1) fs.mkdirSync(path.join(dir, `d${index}`));
  allowFileRoot(dir);

  const original = fs.promises.readdir;
  let reads = 0;
  fs.promises.readdir = async (...args) => {
    reads += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return original.apply(fs.promises, args);
  };
  try {
    const [first, second] = await Promise.all([list(dir), list(dir)]);
    assert.deepEqual(first, second);
    assert.equal(reads, 21, "根目录 + 20 个子目录各读一次");
  } finally {
    fs.promises.readdir = original;
  }
});

test("非 Git 目录的遍历不会阻塞事件循环", async () => {
  const dir = path.join(base, "async-walk");
  for (let index = 0; index < 60; index += 1) {
    fs.mkdirSync(path.join(dir, `sub${index}`, "nested"), { recursive: true });
    for (let file = 0; file < 5; file += 1) {
      fs.writeFileSync(path.join(dir, `sub${index}`, `f${file}.txt`), "x");
    }
  }
  allowFileRoot(dir);

  let completed = false;
  const pending = list(dir).then((files) => {
    completed = true;
    return files;
  });
  // 同步 readdir 遍历会在任何一个定时器跑起来之前读完并返回。
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(completed, false, "遍历必须在 await 之间让出事件循环");
  assert.equal((await pending).length, 60 * 5);
});

const LAST_FILE = "d1/d2/d3/d4/d5/d6/d7/d8/last.txt";

/** A folder outside git: five levels of three folders with two files each, and what the walk leaves out. */
function createPlainFolder() {
  const root = fs.mkdtempSync(path.join(base, "plain-"));
  const fill = (dir, depth) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const file of ["a.txt", "z.txt"]) fs.writeFileSync(path.join(dir, file), "");
    if (depth < 4) for (const child of ["m", "n", "o"]) fill(path.join(dir, child), depth + 1);
  };
  fill(root, 0);
  fs.mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "dep", "index.js"), "");
  // The walk reads eight levels below the root: d8, not d9.
  const tooDeep = path.join(root, path.dirname(LAST_FILE), "d9");
  fs.mkdirSync(tooDeep, { recursive: true });
  fs.writeFileSync(path.join(root, LAST_FILE), "");
  fs.writeFileSync(path.join(tooDeep, "too-deep.txt"), "");
  allowFileRoot(root);
  return root;
}

/** The listing's definition: one folder after the other, breadth first, entries in readdir order. */
function breadthFirst(root) {
  const files = [];
  const queue = [{ rel: "", depth: 0 }];
  for (const { rel, depth } of queue) {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile()) files.push(child);
      else if (depth < 8) queue.push({ rel: child, depth: depth + 1 });
    }
  }
  return files;
}

const readsIn = (mock, root) => mock.mock.calls.map((call) => String(call.arguments[0])).filter((dir) => dir.startsWith(root));

test("a folder outside git is listed breadth first, without synchronous reads", async (t) => {
  const root = createPlainFolder();
  const expected = breadthFirst(root);
  const readdirSync = t.mock.method(fs, "readdirSync");
  const files = await list(root);

  assert.deepEqual(readsIn(readdirSync, root), []);
  assert.deepEqual(files, expected);
  assert.ok(files.includes(LAST_FILE));
  assert.ok(!files.some((file) => file.includes("too-deep") || file.includes("node_modules")));
});

test("requests made while a folder is being walked share that walk", async (t) => {
  const root = createPlainFolder();
  const readdir = t.mock.method(fs.promises, "readdir");
  const [first, second] = await Promise.all([list(root), list(root)]);
  await list(root);

  const reads = readsIn(readdir, root);
  assert.ok(reads.length > 0);
  assert.equal(new Set(reads).size, reads.length, "no folder is read twice");
  assert.ok(first.includes(LAST_FILE));
  assert.deepEqual(second, first);
});
