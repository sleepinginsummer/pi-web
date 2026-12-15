import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./file-manage.ts");
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-manage-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref");
  fs.writeFileSync(path.join(root, "b.txt"), "b");
  return { root, roots: new Set([root]) };
}

test("拒绝以 .git 名称、NTFS 数据流写法和 8.3 短名创建或修改条目", async (t) => {
  const { createDirectory, deleteEntry, moveEntry } = await loadSubject();
  const { root, roots } = fixture(t);

  for (const name of [
    ".git",
    ".GIT",
    ".Git",
    ".git.",
    ".git::$INDEX_ALLOCATION",
    ".git:$I30:$INDEX_ALLOCATION",
    ".git::$DATA",
    "GIT~1",
    "git~1.",
  ]) {
    await assert.rejects(createDirectory(root, name, roots), (error) => error.status === 400, name);
    await assert.rejects(moveEntry(path.join(root, "b.txt"), root, name, roots), (error) => error.status === 400, name);
    await assert.rejects(deleteEntry(path.join(root, name), roots), (error) => error.status === 403, name);
  }
  assert.equal(fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8"), "ref");
  assert.ok(fs.existsSync(path.join(root, "b.txt")));

  // 合法名称仍可正常创建和删除。
  const created = await createDirectory(root, "正常目录", roots);
  assert.equal(fs.existsSync(created), true);
  await deleteEntry(created, roots);
});

test("Windows 上拒绝通过 NTFS 流选择器访问目录和非法冒号名称", { skip: process.platform !== "win32" }, async (t) => {
  const { createDirectory, resolveManagedDirectory } = await loadSubject();
  const { root, roots } = fixture(t);
  fs.mkdirSync(path.join(root, "sub"));

  for (const suffix of ["::$INDEX_ALLOCATION", ":$I30:$INDEX_ALLOCATION"]) {
    assert.throws(
      () => resolveManagedDirectory(path.join(root, `sub${suffix}`), roots),
      (error) => error.status === 403,
      suffix,
    );
  }
  await assert.rejects(createDirectory(root, "bad:stream", roots), (error) => error.status === 400);
  await assert.rejects(createDirectory(root, "sub::$INDEX_ALLOCATION", roots), (error) => error.status === 400);
});
