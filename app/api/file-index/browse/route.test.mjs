import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-at-path-")));
const project = path.join(base, "project");
const sibling = path.join(base, "sibling");

fs.mkdirSync(path.join(project, "src"), { recursive: true });
fs.writeFileSync(path.join(project, "src", "app.ts"), "");
fs.mkdirSync(path.join(sibling, "sub"), { recursive: true });
fs.writeFileSync(path.join(sibling, "sub", "inner.ts"), "");
fs.writeFileSync(path.join(sibling, "note.md"), "");
fs.writeFileSync(path.join(sibling, "with space.txt"), "");
fs.writeFileSync(path.join(sibling, ".hidden"), "");
fs.mkdirSync(path.join(sibling, ".git"));
fs.writeFileSync(path.join(sibling, ".git", "HEAD"), "");
fs.writeFileSync(path.join(sibling, ".DS_Store"), "");
const big = path.join(base, "big");
fs.mkdirSync(big);
for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(big, `file-${String(i).padStart(3, "0")}.txt`), "");

test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false,
});
const { GET } = await jiti.import("./route.ts");
const { NextRequest } = await jiti.import("next/server");

async function browse(cwd, rawPath) {
  const url = new URL("http://localhost/api/file-index/browse");
  url.searchParams.set("cwd", cwd);
  if (rawPath !== undefined) url.searchParams.set("path", rawPath);
  const response = await GET(new NextRequest(url));
  return { status: response.status, body: await response.json() };
}

test("给出输入段指向的目录，文件夹排在前面", async () => {
  assert.deepEqual((await browse(project, "../sib")).body.entries, [
    { path: "../sibling", isDir: true },
  ]);
  assert.deepEqual((await browse(project, "../sibling/no")).body.entries, [
    { path: "../sibling/note.md", isDir: false },
  ]);
});

test("按子串或字母按序匹配名称", async () => {
  assert.deepEqual((await browse(project, "../sibling/ote")).body.entries, [
    { path: "../sibling/note.md", isDir: false },
  ]);
  assert.deepEqual((await browse(project, "../sibling/sub/nner")).body.entries, [
    { path: "../sibling/sub/inner.ts", isDir: false },
  ]);
  // "nt" 按序出现在 "note.md" 里，其他条目没有。
  assert.deepEqual((await browse(project, "../sibling/nt")).body.entries, [
    { path: "../sibling/note.md", isDir: false },
  ]);
});

test("列出文件和文件夹，不套用允许根白名单，排除 .git 和 .DS_Store", async () => {
  const { status, body } = await browse(project, "../sibling/");
  assert.equal(status, 200);
  assert.equal(body.truncated, false);
  assert.deepEqual(body.entries, [
    { path: "../sibling/sub", isDir: true },
    { path: "../sibling/.hidden", isDir: false },
    { path: "../sibling/note.md", isDir: false },
    { path: "../sibling/with space.txt", isDir: false },
  ]);
  assert.deepEqual((await browse(project, "../sibling/sub/")).body.entries, [
    { path: "../sibling/sub/inner.ts", isDir: false },
  ]);
});

test("绝对路径按绝对路径形式列出", async () => {
  const { body } = await browse(project, `${sibling}${path.sep}`);
  assert.deepEqual(body.entries[0], { path: `${sibling}${path.sep}sub`, isDir: true });
  assert.equal(body.entries.length, 4);
});

test("尚未指向任何目录的前缀返回空列表而不是错误", async () => {
  const empty = { status: 200, body: { entries: [], truncated: false } };
  // 不存在的目录、穿过文件的路径、以及没有目录部分的 token。
  assert.deepEqual(await browse(project, "../missing"), empty);
  assert.deepEqual(await browse(project, "../sibling/note.md/"), empty);
  assert.deepEqual(await browse(project, "src"), empty);
});

test("大目录会被截断并标记", async () => {
  const { body } = await browse(project, "../big/");
  assert.equal(body.entries.length, 200);
  assert.equal(body.truncated, true);
  assert.deepEqual(body.entries[0], { path: "../big/file-000.txt", isDir: false });
});

test("缺少 cwd 或 path、以及过长路径都会被拒绝，而不是截断", async () => {
  assert.equal((await browse("", "../sibling")).status, 400);
  assert.equal((await browse("relative/cwd", "../sibling")).status, 400);
  assert.equal((await browse(project, undefined)).status, 400);
  assert.equal((await browse(project, "../sibling/" + "x".repeat(600))).status, 400);
});
