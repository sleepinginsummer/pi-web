import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Allowed roots come from the session catalogue, so keep the user's real agent
// directory out of this: the upload route only needs the roots it is given.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousHome = process.env.HOME;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);

test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, POST } = await jiti.import("./[...path]/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { NextRequest } = await jiti.import("next/server");

function fixture() {
  const directory = fs.mkdtempSync(path.join(base, "files-"));
  globalThis.__piAllowedRootsCache = { roots: new Set([directory]), expiresAt: Date.now() + 60_000 };
  const destination = path.join(directory, "important.txt");
  fs.writeFileSync(destination, "original contents");
  return { directory, destination };
}

function upload(directory, filesOrStrategy = "overwrite", conflictOrNames = ["important.txt"], contents = "replacement", paths = []) {
  const encoded = encodeFilePathForApi(directory);
  const body = new FormData();
  let conflict;
  if (filesOrStrategy && typeof filesOrStrategy === "object" && !Array.isArray(filesOrStrategy)) {
    conflict = conflictOrNames;
    for (const [name, content] of Object.entries(filesOrStrategy)) {
      body.append("files", new File([content], name, { type: "text/plain" }));
    }
  } else {
    conflict = filesOrStrategy;
    for (const name of conflictOrNames) body.append("files", new File([contents], name));
    for (const uploadPath of paths) body.append("paths", uploadPath);
  }
  const request = new NextRequest(`http://localhost/api/files/${encoded}?type=upload&conflict=${conflict}`, {
    method: "POST",
    headers: { host: "localhost" },
    body,
  });
  return POST(request, { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
}

function listDirectory(directory) {
  const encoded = encodeFilePathForApi(directory);
  return GET(
    new NextRequest(`http://localhost/api/files/${encoded}?type=list`, { headers: { host: "localhost" } }),
    { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) },
  );
}

test("rename never overwrites and reports the absolute path", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, "rename-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  allowFileRoot(root);
  fs.writeFileSync(path.join(root, "report.pdf"), "original");

  const response = await upload(root, { "report.pdf": "new", "notes.txt": "notes" }, "rename");
  assert.equal(response.status, 200);
  const data = await response.json();

  assert.deepEqual(data.uploaded, ["report (1).pdf", "notes.txt"]);
  assert.deepEqual(data.paths, [path.join(root, "report (1).pdf"), path.join(root, "notes.txt")]);
  assert.equal(fs.readFileSync(path.join(root, "report.pdf"), "utf8"), "original");
  assert.equal(fs.readFileSync(path.join(root, "report (1).pdf"), "utf8"), "new");

  const again = await upload(root, { "report.pdf": "third" }, "rename");
  assert.deepEqual((await again.json()).uploaded, ["report (2).pdf"]);
});

test("skip still reports the untouched file and writes nothing", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, "skip-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  allowFileRoot(root);
  fs.writeFileSync(path.join(root, "keep.txt"), "keep");

  const response = await upload(root, { "keep.txt": "replaced" }, "skip");
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(data.skipped, ["keep.txt"]);
  assert.deepEqual(data.paths, []);
  assert.equal(fs.readFileSync(path.join(root, "keep.txt"), "utf8"), "keep");
});

test("the downloads folder becomes uploadable and readable without an explicit root", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(base, "home-")));
  const downloads = path.join(home, "Downloads");
  fs.mkdirSync(downloads);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;

  // 没有任何会话 cwd 指向这里，上传前它不在允许根里。
  const denied = await listDirectory(downloads);
  assert.equal(denied.status, 403);

  const response = await upload(downloads, { "chat.txt": "hello" }, "rename");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.paths, [path.join(downloads, "chat.txt")]);
  assert.equal(fs.readFileSync(path.join(downloads, "chat.txt"), "utf8"), "hello");

  // 允许根补上之后，聊天里的路径能列出来（预览依赖这一步）。
  const listed = await listDirectory(downloads);
  assert.equal(listed.status, 200);
  const entries = (await listed.json()).entries ?? [];
  assert.ok(entries.some((entry) => (entry.name ?? entry.path) === "chat.txt"), "chat.txt should be listed");
});

test("a missing downloads folder is created by the first upload", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(base, "home-missing-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;
  const downloads = path.join(home, "Downloads");
  assert.equal(fs.existsSync(downloads), false, "the fixture must start without Downloads");

  const response = await upload(downloads, { "first.txt": "hello" }, "rename");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.paths, [path.join(downloads, "first.txt")]);
  assert.equal(fs.readFileSync(path.join(downloads, "first.txt"), "utf8"), "hello");
});

test("only a successful rename upload opens the downloads folder", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(base, "home-gate-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;
  const downloads = path.join(home, "Downloads");
  fs.mkdirSync(downloads);
  fs.writeFileSync(path.join(downloads, "keep.txt"), "keep");

  // 方向一：别的策略不给写，也不放开读取。
  assert.equal((await upload(downloads, { "keep.txt": "x" }, "skip")).status, 403);
  assert.equal((await upload(downloads, { "keep.txt": "x" }, "overwrite")).status, 403);
  assert.equal((await upload(downloads, { "keep.txt": "x" }, "error")).status, 403);
  assert.equal((await listDirectory(downloads)).status, 403);

  // 方向二：upload-check 也不能先把目录放开。
  const checked = await POST(
    new NextRequest(`http://localhost/api/files/${encodeFilePathForApi(downloads)}?type=upload-check`, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ fileNames: ["keep.txt"] }),
    }),
    { params: Promise.resolve({ path: encodeFilePathForApi(downloads).split("/").map(decodeURIComponent) }) },
  );
  assert.equal(checked.status, 403);
  assert.equal((await listDirectory(downloads)).status, 403);

  // 方向三：rename 上传本身失败（文件名非法）也不算写成功。
  const rejected = await upload(downloads, { "../escape.txt": "x" }, "rename");
  assert.equal(rejected.status, 400);
  assert.equal((await listDirectory(downloads)).status, 403);

  // 真的写进去之后才放开读取。
  const written = await upload(downloads, { "chat.txt": "hello" }, "rename");
  assert.equal(written.status, 200);
  assert.equal((await listDirectory(downloads)).status, 200);
});

test("rename writes beside a same-named directory instead of failing", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, "dir-conflict-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  allowFileRoot(root);
  fs.mkdirSync(path.join(root, "notes"));
  fs.symlinkSync(path.join(root, "notes"), path.join(root, "link"));

  const response = await upload(root, { notes: "dir name" }, "rename");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.errors, []);
  assert.deepEqual(data.uploaded, ["notes (1)"]);
  assert.equal(fs.readFileSync(path.join(root, "notes (1)"), "utf8"), "dir name");
  assert.equal(fs.statSync(path.join(root, "notes")).isDirectory(), true);

  const link = await upload(root, { link: "symlink name" }, "rename");
  assert.deepEqual((await link.json()).uploaded, ["link (1)"]);

  // 覆盖策略仍然拒绝替换目录与符号链接。
  const refused = await upload(root, { notes: "nope" }, "overwrite");
  assert.equal(refused.status, 207);
  assert.match((await refused.json()).errors[0].error, /directory or symbolic link/);
});

test("a granted downloads root still refuses every strategy but rename", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(base, "home-overwrite-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;
  const downloads = path.join(home, "Downloads");
  fs.mkdirSync(downloads);
  fs.writeFileSync(path.join(downloads, "original.txt"), "keep me");

  // 先正常传一个文件，读权限随之授予。
  assert.equal((await upload(downloads, { "chat.txt": "hello" }, "rename")).status, 200);
  assert.equal((await listDirectory(downloads)).status, 200);

  // 授权是为了预览，不是让人用别的策略替换目录里原有的文件。
  for (const strategy of ["overwrite", "skip", "error"]) {
    const response = await upload(downloads, { "original.txt": "replaced" }, strategy);
    assert.equal(response.status, 403, `${strategy} should stay refused`);
  }
  assert.equal(fs.readFileSync(path.join(downloads, "original.txt"), "utf8"), "keep me");
});

async function check(directory, paths) {
  const encoded = encodeFilePathForApi(directory);
  return POST(new NextRequest(`http://localhost/api/files/${encoded}?type=upload-check`, {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ paths }),
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
}

test("a folder upload writes each file at its path, creating the folders", async () => {
  const { directory } = fixture();
  const paths = ["data/a.csv", "data/sub/b.csv"];
  const response = await upload(directory, "error", ["a.csv", "b.csv"], "rows", paths);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual({ uploaded: body.uploaded, skipped: body.skipped, errors: body.errors }, { uploaded: paths, skipped: [], errors: [] });
  assert.equal(fs.readFileSync(path.join(directory, "data", "sub", "b.csv"), "utf8"), "rows");

  const checked = await check(directory, [...paths, "data/new.csv"]);
  assert.deepEqual(await checked.json(), { conflicts: paths, nonReplaceable: [] });
  const skipped = await upload(directory, "skip", ["a.csv", "new.csv"], "again", ["data/a.csv", "data/new.csv"]);
  const skippedBody = await skipped.json();
  assert.deepEqual({ uploaded: skippedBody.uploaded, skipped: skippedBody.skipped, errors: skippedBody.errors }, { uploaded: ["data/new.csv"], skipped: ["data/a.csv"], errors: [] });
  assert.equal(fs.readFileSync(path.join(directory, "data", "a.csv"), "utf8"), "rows");
});

test("a folder upload refuses unsafe paths before writing anything", async () => {
  const { directory } = fixture();
  for (const unsafe of ["../escape.txt", "/abs.txt", "data/../../escape.txt", ".git/hooks/pre-commit"]) {
    const response = await upload(directory, "error", ["ok.txt", "x.txt"], "x", ["ok.txt", unsafe]);
    assert.equal(response.status, 400, unsafe);
    const checked = await check(directory, [unsafe]);
    assert.equal(checked.status, 400, unsafe);
  }
  const mismatched = await upload(directory, "error", ["a.txt", "b.txt"], "x", ["a.txt"]);
  assert.equal(mismatched.status, 400);
  assert.deepEqual(fs.readdirSync(directory), ["important.txt"]);
  assert.equal(fs.existsSync(path.join(base, "escape.txt")), false);
});

test("a folder upload never writes through a link or into a file on its way", async () => {
  const { directory } = fixture();
  const outside = fs.mkdtempSync(path.join(base, "upload-link-outside-"));
  fs.symlinkSync(outside, path.join(directory, "linked"), process.platform === "win32" ? "junction" : "dir");
  const response = await upload(directory, "overwrite", ["x.txt", "y.txt", "z.txt"], "x", ["linked/x.txt", "important.txt/y.txt", "fine/z.txt"]);
  assert.equal(response.status, 207);
  const body = await response.json();
  assert.deepEqual(body.uploaded, ["fine/z.txt"]);
  assert.deepEqual(body.errors, [
    { name: "linked/x.txt", error: "linked is not a folder" },
    { name: "important.txt/y.txt", error: "important.txt is not a folder" },
  ]);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a name taken after the check fails as already existing, without the server's path", async (t) => {
  const { directory } = fixture();
  const write = fs.promises.writeFile;
  // Another writer (or, on a case-insensitive disk, `A/x` before `a/x`) takes the name first.
  t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
    if (String(target) === path.join(directory, "data", "late.txt")) fs.writeFileSync(target, "theirs");
    return write(target, ...args);
  });
  const response = await upload(directory, "error", ["late.txt"], "mine", ["data/late.txt"]);
  assert.equal(response.status, 207);
  const body = await response.json();
  assert.deepEqual(body.errors, [{ name: "data/late.txt", error: "Already exists" }]);
  assert.doesNotMatch(JSON.stringify(body), new RegExp(directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(fs.readFileSync(path.join(directory, "data", "late.txt"), "utf8"), "theirs");
});

test("on a case-insensitive disk, overwriting never lets one file of the upload replace another", async (t) => {
  const { directory } = fixture();
  if (!fs.existsSync(path.join(directory, "IMPORTANT.txt"))) {
    t.skip("case-sensitive disk: important.txt and IMPORTANT.txt are two files");
    return;
  }
  const encoded = encodeFilePathForApi(directory);
  const form = new FormData();
  form.append("files", new File(["first"], "important.txt"));
  form.append("files", new File(["second"], "IMPORTANT.txt"));
  const actual = await POST(new NextRequest(`http://localhost/api/files/${encoded}?type=upload&conflict=overwrite`, {
    method: "POST", headers: { host: "localhost" }, body: form,
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
  assert.equal(actual.status, 207);
  assert.deepEqual(await actual.json(), {
    uploaded: ["important.txt"],
    paths: [path.join(fs.realpathSync(directory), "important.txt")],
    skipped: [],
    errors: [{ name: "IMPORTANT.txt", error: "Already exists" }],
  });
  assert.equal(fs.readFileSync(path.join(directory, "important.txt"), "utf8"), "first");
});
