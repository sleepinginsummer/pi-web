import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { replaceFileContents, replaceFileContentsSync, replaceUploadFile } = await createJiti(import.meta.url).import("./file-upload.ts");

test("overwriting an upload preserves existing permissions despite the process umask", { skip: process.platform === "win32" }, async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-upload-mode-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "script.sh");
  writeFileSync(file, "echo old\n");
  chmodSync(file, 0o755);
  const previousMask = process.umask(0o077);
  try {
    await replaceUploadFile(file, Buffer.from("echo updated\n"));
  } finally {
    process.umask(previousMask);
  }
  assert.equal(readFileSync(file, "utf8"), "echo updated\n");
  assert.equal(statSync(file).mode & 0o777, 0o755);
});


test("流式替换完整提交，流中途失败时保留原文件", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-upload-stream-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "data.txt");
  writeFileSync(file, "old");
  async function* broken() { yield Buffer.from("partial"); throw new Error("fixture stream failure"); }
  await assert.rejects(() => replaceUploadFile(file, broken()), /fixture stream failure/);
  assert.equal(readFileSync(file, "utf8"), "old");
  async function* complete() { yield Buffer.from("new "); yield Buffer.from("content"); }
  await replaceUploadFile(file, complete());
  assert.equal(readFileSync(file, "utf8"), "new content");
});

test("the save's synchronous replace keeps the mode, and leaves nothing behind when refused", { skip: process.platform === "win32" }, async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-upload-mode-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "config.yaml");
  writeFileSync(file, "a: 1\n");
  chmodSync(file, 0o640);

  replaceFileContentsSync(file, Buffer.from("a: 2\n"));
  assert.equal(readFileSync(file, "utf8"), "a: 2\n");
  assert.equal(statSync(file).mode & 0o777, 0o640);

  assert.throws(() => replaceFileContentsSync(file, Buffer.from("a: 3\n"), () => {
    throw new Error("changed");
  }), /changed/);
  assert.equal(readFileSync(file, "utf8"), "a: 2\n");
  assert.deepEqual(readdirSync(directory), ["config.yaml"]);

  const symlinkDir = mkdtempSync(path.join(tmpdir(), "pi-upload-link-"));
  t.after(() => rmSync(symlinkDir, { recursive: true, force: true }));
  const link = path.join(symlinkDir, "link.yaml");
  writeFileSync(path.join(symlinkDir, "target.yaml"), "x\n");
  // 只在支持符号链接的平台创建；Windows 需要额外权限，测试已跳过。
  symlinkSync("target.yaml", link);
  assert.throws(() => replaceFileContentsSync(link, Buffer.from("y")), /symbolic link/);
  assert.equal(readFileSync(path.join(symlinkDir, "target.yaml"), "utf8"), "x\n");

  const asyncFile = path.join(directory, "async.txt");
  writeFileSync(asyncFile, "old\n");
  await replaceFileContents(asyncFile, Buffer.from("new\n"));
  assert.equal(readFileSync(asyncFile, "utf8"), "new\n");
});
